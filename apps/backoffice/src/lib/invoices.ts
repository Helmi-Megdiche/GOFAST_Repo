import type { components } from "@fastgo/contract";
import { MAX_ATTACHMENT_BYTES, parseMillimes, rightOf, type BackofficeRole } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import {
  failureOf,
  listAnswer,
  readOne,
  type Failure,
  type ListAnswer,
  type OneAnswer,
  type StepAnswerOf,
} from "./answers";
import type { ApiClient } from "./api";
import { wireName } from "./file-name";
import type { CreditNoteQuery, InvoiceQuery } from "./invoices-filters";
import type { PaymentQuery } from "./payments-filters";
import { unavailableRefusalOf, type UnavailableRefusal } from "./unavailable";

// INV5 FIN-04 FIN-05 FIN-07: the reads and the steps of A19, A20 and A21, mapped to what the screens do with them. A cut or a timeout is
// `unavailable` (the screen says the service does not answer and offers a retry); a 401 asks the session to read again; a 403 on a list is the
// no-access page. On a step, a refusal is named (`Refusal`) so the screen shows its own translated message, never the server's text.

export type InvoiceSummary = components["schemas"]["InvoiceSummary"];
export type InvoiceDetail = components["schemas"]["InvoiceDetail"];
export type InvoiceLine = components["schemas"]["InvoiceLine"];
export type CreditNote = components["schemas"]["CreditNote"];
export type InvoiceTotals = components["schemas"]["InvoiceTotals"];
export type ElFatooraStatus = components["schemas"]["ElFatooraStatus"];
export type Payment = components["schemas"]["Payment"];
export type PaymentCreate = components["schemas"]["PaymentCreateRequest"];
export type Refund = components["schemas"]["Refund"];

/** The transport of a line as its own row shows it: before the discount (CMD-10), without the surcharges named apart (R207). */
export const transportMillimes = (line: InvoiceLine) =>
  (line.surcharges ?? []).reduce(
    (rest, part) => rest - part.millimes,
    line.net_millimes + (line.discount_millimes ?? 0),
  );
export type InvoiceRefunds = components["schemas"]["InvoiceRefunds"];
export type RefundCreate = components["schemas"]["RefundCreateRequest"];

export type { Failure, ListAnswer, OneAnswer };

/** Why a step was refused: a key of `backoffice.invoices.errors`. */
export type Refusal =
  | "sameActor"
  | "forbidden"
  | "notFound"
  | "keyReused"
  | "busy"
  | "stale"
  | "reasonRequired"
  | "required"
  | "exceedsInvoice"
  | "exceedsDue"
  | "futureDate"
  | "monthClosed"
  | "invoiceNotFound"
  | "proofExists"
  | "cashSessionPayment"
  | "creditNoteNotFound"
  | "exceedsRefundable"
  | "infected"
  | "invalidType"
  | "tooLarge"
  | UnavailableRefusal
  | "invalid";
export type StepAnswer<T> = StepAnswerOf<T, Refusal>;

type ErrorBody = { error?: { code?: string; fields?: { name?: string; reason?: string }[] } };

/** The refusal of a failed step, from the status, the code and the reasons of the answer (never from its text). `null`: not a refusal (a 5xx). */
export function refusalOf(status: number, body: unknown): Refusal | null {
  const error = (body as ErrorBody | undefined)?.error;
  const reasons = (error?.fields ?? []).map((f) => f.reason);
  const has = (reason: Refusal) => reasons.includes(reason);
  if (status === 403) return error?.code === "SAME_ACTOR" ? "sameActor" : "forbidden";
  if (status === 404) return "notFound";
  if (status === 409) {
    if (error?.code === "KEY_REUSED") return "keyReused";
    if (has("busy")) return "busy";
    if (has("proofExists")) return "proofExists";
    return "stale"; // notProposed, notApproved, alreadyCanceled: the state moved, read again
  }
  if (status === 503) return unavailableRefusalOf(body);
  if (status === 400 || status === 422) {
    for (const reason of [
      "reasonRequired",
      "exceedsInvoice",
      "exceedsDue",
      "futureDate",
      "monthClosed",
      "invoiceNotFound",
      "cashSessionPayment",
      "creditNoteNotFound",
      "exceedsRefundable",
      "infected",
      "invalidType",
      "tooLarge",
      "required",
    ] as const)
      if (has(reason)) return reason;
    return "invalid";
  }
  return null;
}

function step<T>(response: Response, data: T | undefined, error: unknown): StepAnswer<T> {
  if (response.ok && data !== undefined) return { status: "ok", item: data };
  if (response.status === 401) return { status: "unauthorized" };
  const refusal = refusalOf(response.status, error);
  return refusal ? { status: "refused", refusal } : { status: "unavailable" };
}

const ARRAYS = { array: { style: "form", explode: true } } as const;

/** GET /v1/invoices. */
export async function fetchInvoices(
  client: ApiClient,
  query: InvoiceQuery,
  cursor?: string,
): Promise<ListAnswer<InvoiceSummary>> {
  try {
    const { data, response } = await client.GET("/v1/invoices", {
      params: { query: cursor ? { ...query, cursor } : query },
      querySerializer: ARRAYS,
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

/** GET /v1/invoice-totals: the four figures above the list (RA17). */
export async function fetchInvoiceTotals(client: ApiClient): Promise<OneAnswer<InvoiceTotals>> {
  return readOne(() => client.GET("/v1/invoice-totals"));
}

/** GET /v1/invoices/{id}. */
export async function fetchInvoice(
  client: ApiClient,
  id: string,
): Promise<OneAnswer<InvoiceDetail>> {
  try {
    const { data, response } = await client.GET("/v1/invoices/{id}", { params: { path: { id } } });
    if (response.ok && data) return { status: "ok", item: data };
    if (response.status === 404 || response.status === 400) return { status: "notFound" };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/** GET /v1/credit-notes. */
export async function fetchCreditNotes(
  client: ApiClient,
  query: CreditNoteQuery,
  cursor?: string,
): Promise<ListAnswer<CreditNote>> {
  try {
    const { data, response } = await client.GET("/v1/credit-notes", {
      params: { query: cursor ? { ...query, cursor } : query },
      querySerializer: ARRAYS,
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

/** GET /v1/payments. */
export async function fetchPayments(
  client: ApiClient,
  query: PaymentQuery,
  cursor?: string,
): Promise<ListAnswer<Payment>> {
  try {
    const { data, response } = await client.GET("/v1/payments", {
      params: { query: cursor ? { ...query, cursor } : query },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

/** GET /v1/invoices?number=: the invoice a typed number names (A21 side form), `null` when there is none. */
export async function lookupInvoice(
  client: ApiClient,
  number: string,
): Promise<OneAnswer<InvoiceSummary>> {
  const answer = await fetchInvoices(client, { number, limit: 1 });
  if (answer.status !== "ok") return answer.status === "rejected" ? { status: "notFound" } : answer;
  const item = answer.items[0];
  return item ? { status: "ok", item } : { status: "notFound" };
}

/** POST /v1/credit-notes (R803, first step). */
export async function proposeCreditNote(
  client: ApiClient,
  body: { invoice_id: string; total_millimes: number; reason: string },
  key: string,
): Promise<StepAnswer<CreditNote>> {
  try {
    const { data, error, response } = await client.POST("/v1/credit-notes", {
      params: { header: { "Idempotency-Key": key } },
      body,
    });
    return step(response, data, error);
  } catch {
    return { status: "unavailable" };
  }
}

/** POST /v1/credit-notes/{id}/approve (R803, second step), /issue (third step) and /resend (FIN-03, R604: refused by TTN). */
export async function stepCreditNote(
  client: ApiClient,
  kind: NoteStep,
  id: string,
  key: string,
): Promise<StepAnswer<CreditNote>> {
  try {
    const params = { path: { id }, header: { "Idempotency-Key": key } };
    const { data, error, response } =
      kind === "approve"
        ? await client.POST("/v1/credit-notes/{id}/approve", { params })
        : kind === "issue"
          ? await client.POST("/v1/credit-notes/{id}/issue", { params })
          : await client.POST("/v1/credit-notes/{id}/resend", { params });
    return step(response, data, error);
  } catch {
    return { status: "unavailable" };
  }
}

/** POST /v1/payments (R608). */
export async function createPayment(
  client: ApiClient,
  body: PaymentCreate,
  key: string,
): Promise<StepAnswer<Payment>> {
  try {
    const { data, error, response } = await client.POST("/v1/payments", {
      params: { header: { "Idempotency-Key": key } },
      body,
    });
    return step(response, data, error);
  } catch {
    return { status: "unavailable" };
  }
}

/** POST /v1/payments/{id}/cancel (R608): the payment stays, with its reason. */
export async function cancelPayment(
  client: ApiClient,
  id: string,
  reason: string,
  key: string,
): Promise<StepAnswer<Payment>> {
  try {
    const { data, error, response } = await client.POST("/v1/payments/{id}/cancel", {
      params: { path: { id }, header: { "Idempotency-Key": key } },
      body: { reason },
    });
    return step(response, data, error);
  } catch {
    return { status: "unavailable" };
  }
}

/** GET /v1/invoices/{id}/refunds (R606, DR26): the refunds made, and what each issued credit note can still give back. */
export async function fetchInvoiceRefunds(
  client: ApiClient,
  id: string,
): Promise<OneAnswer<InvoiceRefunds>> {
  return readOne(() => client.GET("/v1/invoices/{id}/refunds", { params: { path: { id } } }));
}

/** POST /v1/refunds (R606, R608): money paid back against an issued credit note. It is never changed nor canceled. */
export async function createRefund(
  client: ApiClient,
  body: RefundCreate,
  key: string,
): Promise<StepAnswer<Refund>> {
  try {
    const { data, error, response } = await client.POST("/v1/refunds", {
      params: { header: { "Idempotency-Key": key } },
      body,
    });
    // This route takes no file: a 503 (a lost Redis, a proxy) says nothing about an earlier try, so it is no refusal (the key is kept).
    if (response.status === 503) return { status: "unavailable" };
    return step(response, data, error);
  } catch {
    return { status: "unavailable" };
  }
}

/** POST /v1/payments/{id}/proof (FIN-05): one file, sent as multipart; the answer comes after the scan. */
export async function uploadPaymentProof(
  client: ApiClient,
  id: string,
  file: File,
  key: string,
): Promise<StepAnswer<Payment>> {
  try {
    const { data, error, response } = await client.POST("/v1/payments/{id}/proof", {
      params: { path: { id }, header: { "Idempotency-Key": key } },
      // The contract types a binary part as a string; the serializer sends the File itself.
      body: { file: file as unknown as string },
      bodySerializer: () => {
        const form = new FormData();
        form.append("file", file, wireName(file.name));
        return form;
      },
    });
    return step(response, data, error);
  } catch {
    return { status: "unavailable" };
  }
}

/** The address a proof is read from (same origin, the session cookie goes with it). */
export const proofHref = (paymentId: string): string => `/v1/payments/${paymentId}/proof`;

// ESP-05 (INV7): the PDFs, plain same-origin addresses like the proof, with the labels in the reader's language (R902).
export const invoicePdfHref = (invoiceId: string, lang: Locale): string =>
  `/v1/invoices/${invoiceId}/pdf?lang=${lang}`;
/** An issued credit note only: the API refuses one without a number. */
export const creditNotePdfHref = (noteId: string, lang: Locale): string =>
  `/v1/credit-notes/${noteId}/pdf?lang=${lang}`;
/** The receipt of the valid payments of one invoice (409 `noPayment` when there is none). */
export const receiptHref = (invoiceId: string, lang: Locale): string =>
  `/v1/invoices/${invoiceId}/receipt?lang=${lang}`;

// ---- Who sees what ----------------------------------------------------------------------------------------------------------------

/** RA17: the totals above the list are company figures (DR02), narrower than the list itself (DR25). */
export const canSeeInvoiceTotals = (role: BackofficeRole): boolean => rightOf(role, "DR02") !== "–";
/** DR25: Dir V, Ops V, SC V, Cpt G, Adm V. */
export const canSeeInvoices = (role: BackofficeRole): boolean => rightOf(role, "DR25") !== "–";
/** DR25 G: the accountant exports the list (the V roles read it only). */
export const canExportInvoices = (role: BackofficeRole): boolean => rightOf(role, "DR25") === "G";
/** DR26: the accountant only. */
export const canSeePayments = (role: BackofficeRole): boolean => rightOf(role, "DR26") !== "–";
/** DR22: customer service proposes. */
export const canPropose = (role: BackofficeRole): boolean => rightOf(role, "DR22") === "A";

export type CreditStep = "approve" | "issue";
/** Everything posted on one credit note: a step of R803, or sending it to TTN again. */
export type NoteStep = CreditStep | "resend";

/** FIN-03 R604: any accountant sends a credit note TTN refused again (no second person is needed). */
export function canResend(role: BackofficeRole, note: Pick<CreditNote, "el_fatoora">): boolean {
  return role === "accountant" && note.el_fatoora?.status === "rejected";
}

/**
 * The step a person is offered on a credit note (R803, CC1): operations approves a `proposed` one (DR23) unless they proposed it; the
 * accountant issues an `approved` one (DR24) unless they proposed or approved it. The API answers 403 SAME_ACTOR anyway; this only avoids offering it.
 */
export function creditStep(
  role: BackofficeRole,
  note: Pick<CreditNote, "status" | "proposed_by" | "approved_by">,
  personId: string,
): CreditStep | null {
  if (note.status === "proposed")
    return rightOf(role, "DR23") === "D" && note.proposed_by !== personId ? "approve" : null;
  if (note.status === "approved")
    return rightOf(role, "DR24") === "A" &&
      note.proposed_by !== personId &&
      note.approved_by !== personId
      ? "issue"
      : null;
  return null;
}

// ---- Forms ------------------------------------------------------------------------------------------------------------------------

export type AmountResult = { ok: true; millimes: number } | { ok: false };

/** A TND amount typed by a person, to millimes with the shared parser; empty, zero and unreadable are refused (the API wants at least 1). */
export function parseAmount(text: string, locale: Locale): AmountResult {
  const parsed = parseMillimes(text, locale);
  return parsed.ok && parsed.millimes !== null && parsed.millimes >= 1
    ? { ok: true, millimes: parsed.millimes }
    : { ok: false };
}

export const PROOF_TYPES = ["application/pdf", "image/jpeg", "image/png"] as const;
export const PROOF_ACCEPT = PROOF_TYPES.join(",");

/** FIN-05: a proof is a pdf, a jpeg or a png of at most 5 MB, checked before the upload (the API checks again and scans it). */
export function proofProblem(file: Pick<File, "size" | "type">): "invalidType" | "tooLarge" | null {
  if (!(PROOF_TYPES as readonly string[]).includes(file.type)) return "invalidType";
  return file.size > MAX_ATTACHMENT_BYTES ? "tooLarge" : null;
}

/** R608: a payment date is a real calendar date and never after today (Africa/Tunis). Both are YYYY-MM-DD, so the text compares. */
export function isPayableDate(date: string, today: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date && date <= today
  );
}

/** A payment a person can still attach a proof to: entered by hand, with no proof yet (a canceled one still takes a proof). */
export const needsProof = (p: Pick<Payment, "source" | "proof">): boolean =>
  p.source === "manual" && !p.proof;

/** Who entered a payment: the person, or "Système" (null `entered_by`, the cash a driver collected). */
export const enteredByName = (p: Pick<Payment, "entered_by">): string | null =>
  p.entered_by ? p.entered_by.name : null;

/** The date a credit note is listed under: its last step (issue, else approval, else proposal). */
export const creditNoteDate = (
  n: Pick<CreditNote, "issued_at" | "approved_at" | "proposed_at">,
): string => n.issued_at ?? n.approved_at ?? n.proposed_at;

/**
 * FIN-03 R604: what A20 says about the sending to TTN, for an invoice or a credit note. Nothing when it is not sent or the API gives no
 * sending. Times are the server's, never compared with the clock.
 */
export function elFatooraSending(
  status: ElFatooraStatus,
  sending: CreditNote["el_fatoora_sending"],
) {
  const sent = status === "notSent" ? null : (sending ?? null);
  return {
    attempts: sent && sent.attempts > 0 ? sent.attempts : null,
    none: status === "queued" && sent?.attempts === 0,
    nextAttemptAt: sent?.next_attempt_at ?? null,
    rejectCode: status === "rejected" ? (sent?.reject_code ?? null) : null,
  };
}
