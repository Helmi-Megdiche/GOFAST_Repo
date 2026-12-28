import type { components, paths } from "@fastgo/contract";
import {
  DOCUMENTS,
  readableKinds,
  rightOf,
  type DocumentKind,
  type DocumentUploadKind,
} from "@fastgo/domain";
import type { IconName } from "@fastgo/ui";
import { failureOf, listAnswer, type Failure, type ListAnswer, type StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";
import { dayNumber } from "./dates";
import { wireName } from "./file-name";
import { canReadClaims, canReadOrderFile } from "./claims";
import { readsExpenses } from "./fleet-view";
import { canReadCompany } from "./merchants";
import { readsPurchases } from "./purchases";
import { canOpen, type ShellRole } from "./nav";
import { UNAVAILABLE_REFUSALS, unavailableRefusalOf, type UnavailableRefusal } from "./unavailable";

// GES-02 (DR31, screen A28): the documents library. Who reads, adds and removes each kind is data of packages/domain; the API checks again.

export type Document = components["schemas"]["Document"];
export type DocumentLinkOption = components["schemas"]["DocumentLinkOption"];
export type DocumentQuery = NonNullable<paths["/v1/documents"]["get"]["parameters"]["query"]>;

// ---- Chips, search, address -----------------------------------------------------------------------------------------------------

const CHIP_KINDS = {
  factures: ["invoice", "credit_note"],
  preuves: ["delivery_proof"],
  contrats: ["contract"],
  vehicules: ["vehicle_document"],
  justificatifs: ["expense_receipt", "purchase_document", "payment_proof"],
  reclamations: ["claim_file"],
  reversements: ["cod_statement"],
  rh: ["staff_document"],
  autres: ["order_document", "customer_document", "driver_document"],
} as const satisfies Record<string, readonly DocumentKind[]>;
export type DocumentChip = "all" | keyof typeof CHIP_KINDS;
/** `vehicle`, `staff`: the documents of one vehicle (GES-03) or of one HR file (GES-06) only, from its page. */
export type DocumentFilters = { view: DocumentChip; q: string; vehicle?: string; staff?: string };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DOCUMENT_SEARCH_MAX = 100;

const kindsOfChip = (view: keyof typeof CHIP_KINDS, role: ShellRole): DocumentKind[] => {
  const readable = readableKinds(role);
  return CHIP_KINDS[view].filter((kind) => readable.includes(kind));
};

export const chipsFor = (role: ShellRole): DocumentChip[] => [
  "all",
  ...(Object.keys(CHIP_KINDS) as (keyof typeof CHIP_KINDS)[]).filter(
    (view) => kindsOfChip(view, role).length > 0,
  ),
];

export function parseDocumentFilters(params: URLSearchParams, role: ShellRole): DocumentFilters {
  const view = params.get("vue");
  const vehicle = params.get("vehicule");
  const staff = params.get("personne");
  return {
    ...(vehicle && UUID.test(vehicle) && readableKinds(role).includes("vehicle_document")
      ? { vehicle }
      : {}),
    ...(staff && UUID.test(staff) && readableKinds(role).includes("staff_document")
      ? { staff }
      : {}),
    view: chipsFor(role).find((v) => v === view) ?? "all",
    q: (params.get("q") ?? "").trim().slice(0, DOCUMENT_SEARCH_MAX),
  };
}

export function documentFiltersToSearch(f: DocumentFilters): string {
  const search = new URLSearchParams();
  if (f.view !== "all") search.set("vue", f.view);
  if (f.q) search.set("q", f.q);
  if (f.vehicle) search.set("vehicule", f.vehicle);
  if (f.staff) search.set("personne", f.staff);
  return search.toString();
}

/** Accents, Arabic vowel marks and hamza seats, and letter case, ignored. */
const fold = (text: string): string =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("fr");

/** The kinds whose label, in the reader's language, holds the typed text. */
export function matchKinds(
  q: string,
  role: ShellRole,
  label: (kind: DocumentKind) => string,
): DocumentKind[] {
  const typed = fold(q.trim());
  return typed ? readableKinds(role).filter((kind) => fold(label(kind)).includes(typed)) : [];
}

export function documentQuery(
  f: DocumentFilters,
  role: ShellRole,
  label: (kind: DocumentKind) => string,
): DocumentQuery {
  const query: DocumentQuery = {};
  if (f.view !== "all") query.kind = kindsOfChip(f.view, role);
  if (f.vehicle) {
    query.link_type = "vehicle";
    query.link_id = f.vehicle;
  }
  if (f.staff) {
    query.link_type = "staff";
    query.link_id = f.staff;
  }
  if (f.q) {
    query.q = f.q;
    const kinds = matchKinds(f.q, role, label);
    if (kinds.length) query.match_kind = kinds;
  }
  return query;
}

// ---- Rows -----------------------------------------------------------------------------------------------------------------------

const ICON_OF: Partial<Record<DocumentKind, IconName>> = {
  delivery_proof: "cam",
  contract: "doc",
  vehicle_document: "shield",
  staff_document: "users",
  expense_receipt: "rcpt",
  purchase_document: "box",
  claim_file: "msg",
  payment_proof: "cash",
  cod_statement: "ref",
};
export const iconOfDocument = (kind: DocumentKind): IconName => ICON_OF[kind] ?? "file";

/**
 * The warning starts this many days before the expiry date. Provisional, unsourced (RV-07): the cahier gives no value for a library
 * document. GES-03 (L2) names 30 and 7 days for vehicle insurance and technical visit only; 30 is borrowed from it.
 */
export const EXPIRY_WARNING_DAYS = 30;

export type Retention =
  | { kind: "expired"; date: string }
  | { kind: "today" }
  | { kind: "expiresIn"; days: number; soon: boolean }
  | { kind: "years" | "months"; count: number }
  | { kind: "contract" | "claim" | "unset" };

/** The "Conservation" cell. `today` is the calendar date in Africa/Tunis. */
export function retentionOf(
  doc: Pick<Document, "kind" | "expires_on" | "keep_months">,
  today: string,
): Retention {
  const end = doc.expires_on === null ? null : dayNumber(doc.expires_on);
  const now = dayNumber(today);
  if (doc.expires_on !== null && end !== null && now !== null) {
    const days = end - now;
    if (days < 0) return { kind: "expired", date: doc.expires_on };
    if (days === 0) return { kind: "today" };
    return { kind: "expiresIn", days, soon: days <= EXPIRY_WARNING_DAYS };
  }
  const months = doc.keep_months;
  if (months !== null)
    return months % 12 === 0
      ? { kind: "years", count: months / 12 }
      : { kind: "months", count: months };
  if (doc.kind === "contract") return { kind: "contract" };
  return { kind: doc.kind === "claim_file" ? "claim" : "unset" };
}

/**
 * "Lié à": the page of the order, the customer, the driver, the vehicle, the expenses, the purchases, the claim or the HR file, or null when
 * the role may not open it. The label of a claim is its reference, which its page takes.
 */
export function linkPath(
  role: ShellRole,
  link: Pick<Document["link"], "type" | "id"> & Partial<Pick<Document["link"], "label">>,
): string | null {
  // GES-06: an HR file, for those who read HR (DR36).
  if (link.type === "staff") return canOpen(role, "rh") ? `/rh/${link.id}` : null;
  if (role === "hr") return null;
  // GES-07: an expense has no page of its own: the Dépenses tab, for those who read the expenses.
  if (link.type === "expense")
    return readsExpenses(role) && canOpen(role, "flotte") ? "/flotte?vue=depenses" : null;
  // GES-10: a purchase has no page of its own either.
  if (link.type === "purchase")
    return readsPurchases(role) && canOpen(role, "achats") ? "/achats" : null;
  if (link.type === "claim")
    return link.label && canReadClaims(role) && canOpen(role, "reclamations")
      ? `/reclamations/${encodeURIComponent(link.label)}`
      : null;
  const [slug, may] =
    link.type === "order"
      ? (["commandes", canReadOrderFile(role)] as const)
      : link.type === "customer"
        ? (["clients", canReadCompany(role)] as const)
        : ([
            link.type === "vehicle" ? "flotte" : "livreurs",
            rightOf(role, "DR19") !== "–",
          ] as const);
  return may && canOpen(role, slug) ? `/${slug}/${link.id}` : null;
}

// ---- Adding and removing --------------------------------------------------------------------------------------------------------

/** What a chosen link belongs to: a new kind keeps it only when this stays the same (a contract takes companies only). */
export const linkSetOf = (kind: DocumentUploadKind): string =>
  kind === "contract" ? "company" : DOCUMENTS[kind].link;

export type DocumentRefusal =
  | "tooLarge"
  | "badType"
  | "invalid"
  | "infected"
  | "linkNotFound"
  | "badDate"
  | "forbidden"
  | "rateLimited"
  | UnavailableRefusal
  | "busy"
  | "keyReused";

export function uploadDocumentRefusalOf(status: number, body: unknown): DocumentRefusal | null {
  const error = (
    body as { error?: { code?: string; fields?: { name?: string; reason?: string }[] } }
  )?.error;
  const fields = error?.fields ?? [];
  if (status === 403) return "forbidden";
  if (status === 409) return error?.code === "KEY_REUSED" ? "keyReused" : "busy";
  if (status === 429) return "rateLimited";
  if (status === 503) return unavailableRefusalOf(body);
  if (status !== 400 && status !== 422) return null;
  if (fields.some((f) => f.name === "link_id")) return "linkNotFound";
  if (fields.some((f) => f.name === "expires_on")) return "badDate";
  const reasons = fields.map((f) => f.reason);
  return (
    (["tooLarge", "badType", "infected"] as const).find((r) => reasons.includes(r)) ?? "invalid"
  );
}

/**
 * The text of `backoffice.documents.form` for a problem that has one; null when the text is the file's own (`claims.files.problem`).
 * `unavailable` is no answer, or one that decides nothing: the file may be stored, so it is never said to have failed.
 */
export function uploadTextKeyOf(problem: DocumentRefusal | "unavailable") {
  if (problem === "badDate") return "expiryInvalid" as const;
  if (problem === "unavailable") return "errors.unsure" as const;
  return problem === "linkNotFound" ||
    problem === "forbidden" ||
    problem === "scanDown" ||
    problem === "storeDown" ||
    problem === "serviceDown"
    ? (`errors.${problem}` as const)
    : null;
}

/** A problem with no text of the form. */
export type FileTextProblem = Exclude<
  DocumentRefusal,
  "badDate" | "linkNotFound" | "forbidden" | "scanDown" | "storeDown" | "serviceDown"
>;

/** Where the form shows a refusal; null is the whole form. */
export function uploadFieldOf(refusal: DocumentRefusal | "unavailable") {
  if (refusal === "linkNotFound") return "link" as const;
  if (refusal === "badDate") return "expiry" as const;
  return refusal === "tooLarge" ||
    refusal === "badType" ||
    refusal === "invalid" ||
    refusal === "infected"
    ? ("file" as const)
    : null;
}

/** R202: while nothing is decided the retry keeps its key, so the server replays a stored answer. */
export const keepsDocumentKey = (refusal: DocumentRefusal | "unavailable"): boolean =>
  ["unavailable", "busy", "rateLimited", ...UNAVAILABLE_REFUSALS].includes(refusal);

/** An expiry date the form does not send: typed in part (the value then reads ""), or with a year of more than four digits. */
export const badExpiry = (value: string, badInput: boolean): boolean =>
  badInput || (value !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(value));

/**
 * The Idempotency-Key of every content tried and not yet decided (R202): a lost answer on A, then B, then A again sends A's first key.
 */
export function createDocumentKeys(make: () => string = () => crypto.randomUUID()) {
  const keys = new Map<string, string>();
  return {
    forAttempt(fingerprint: string): string {
      const key = keys.get(fingerprint) ?? make();
      keys.set(fingerprint, key);
      return key;
    },
    /** After an answer that ends this content's attempt (success or a refusal). */
    done(fingerprint: string): void {
      keys.delete(fingerprint);
    },
  };
}

export type RemoveRefusal = "forbidden" | "gone" | "monthClosed" | "unavailable";
/** Null: nothing says whether the document was removed (a 5xx other than 503). "unavailable" is a removal that did not happen. */
export const removeRefusalOf = (status: number): RemoveRefusal | null => {
  if (status === 403) return "forbidden";
  if (status === 404) return "gone";
  // The only conflict of `removeDocument`: the accounting month of the expense or purchase was closed meanwhile (XA10).
  if (status === 409) return "monthClosed";
  return status === 503 || (status >= 400 && status < 500) ? "unavailable" : null;
};

// ---- Reads and steps ------------------------------------------------------------------------------------------------------------

export async function fetchDocuments(
  client: ApiClient,
  query: DocumentQuery,
  cursor?: string,
): Promise<ListAnswer<Document>> {
  try {
    const { data, response } = await client.GET("/v1/documents", {
      params: { query: cursor ? { ...query, cursor } : query },
      querySerializer: { array: { style: "form", explode: true } },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

export type LinksAnswer = { status: "ok"; items: DocumentLinkOption[] } | Failure;

export async function fetchDocumentLinks(
  client: ApiClient,
  kind: DocumentUploadKind,
  q: string,
): Promise<LinksAnswer> {
  try {
    const { data, response } = await client.GET("/v1/document-links", {
      params: { query: { kind, q } },
    });
    if (response.ok && data) return { status: "ok", items: data.items };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export type DocumentInput = {
  file: File;
  kind: DocumentUploadKind;
  linkId: string;
  expiresOn: string;
};

/** POST /v1/documents: the fields, then the one file part, under the name the proxy accepts. */
export async function createDocument(
  client: ApiClient,
  input: DocumentInput,
  key: string,
): Promise<StepAnswerOf<Document, DocumentRefusal>> {
  try {
    const { data, error, response } = await client.POST("/v1/documents", {
      params: { header: { "Idempotency-Key": key } },
      // The contract types a binary part as a string; the serializer sends the File itself.
      body: { kind: input.kind, link_id: input.linkId, file: input.file as unknown as string },
      bodySerializer: () => {
        const form = new FormData();
        form.append("kind", input.kind);
        form.append("link_id", input.linkId);
        if (input.expiresOn) form.append("expires_on", input.expiresOn);
        form.append("file", input.file, wireName(input.file.name));
        return form;
      },
    });
    if (response.ok && data) return { status: "ok", item: data };
    if (response.status === 401) return { status: "unauthorized" };
    const refusal = uploadDocumentRefusalOf(response.status, error);
    return refusal ? { status: "refused", refusal } : { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

export async function removeDocument(
  client: ApiClient,
  id: string,
): Promise<StepAnswerOf<null, RemoveRefusal>> {
  try {
    const { response } = await client.DELETE("/v1/documents/{id}", { params: { path: { id } } });
    if (response.ok) return { status: "ok", item: null };
    if (response.status === 401) return { status: "unauthorized" };
    const refusal = removeRefusalOf(response.status);
    return refusal ? { status: "refused", refusal } : { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

export type OpenDocumentAnswer =
  | { status: "ok"; blob: Blob }
  | { status: "refused"; refusal: "gone" | "forbidden" }
  | { status: "unauthorized" | "unavailable" };

/** The sources whose PDF is written in the reader's language. */
const LANG_SOURCES: readonly Document["source"][] = ["invoice", "credit_note", "cod_statement"];

/** GET /v1/documents/{source}/{id}/file: the bytes. Each call is written in the audit log. `lang` is for the PDF of an invoice or a statement. */
export async function openLibraryDocument(
  client: ApiClient,
  doc: Pick<Document, "source" | "id">,
  lang: "fr" | "ar" | "en",
): Promise<OpenDocumentAnswer> {
  try {
    const { data, response } = await client.GET("/v1/documents/{source}/{id}/file", {
      params: {
        path: { source: doc.source, id: doc.id },
        query: LANG_SOURCES.includes(doc.source) ? { lang } : {},
      },
      parseAs: "blob",
    });
    if (response.ok && data !== undefined) return { status: "ok", blob: data as unknown as Blob };
    if (response.status === 401) return { status: "unauthorized" };
    if (response.status === 403) return { status: "refused", refusal: "forbidden" };
    if (response.status === 404) return { status: "refused", refusal: "gone" };
    return { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}
