import type { components, paths } from "@fastgo/contract";
import { millimesInputText, normalizePhone, rightOf, type BackofficeRole } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n";
import {
  failureOf,
  listAnswer,
  readOne,
  sendStep,
  type ListAnswer,
  type OneAnswer,
  type StepAnswerOf,
} from "./answers";
import type { ApiClient } from "./api";
import { parseContractForm } from "./merchants";
import {
  formFromGrid,
  parsePrices,
  type FeesForm,
  type LineForm,
  type PriceErrors,
} from "./price-grids";

// GES-10 (YB3): the merchant quotes. Operations and admin prepare one, management approves it (never its own), the merchant's answer is
// recorded, and an accepted quote gives a draft contract with its draft price grid.

export type Quote = components["schemas"]["MerchantQuote"];
export type QuoteStatus = components["schemas"]["MerchantQuoteStatus"];
export type QuoteCreate = components["schemas"]["MerchantQuoteCreate"];
export type QuoteOutcome = components["schemas"]["MerchantQuoteClose"]["outcome"];
export type QuoteContract = components["schemas"]["MerchantQuoteContract"];
export type QuoteQuery = NonNullable<paths["/v1/merchant-quotes"]["get"]["parameters"]["query"]>;
export type QuoteLang = "fr" | "ar" | "en";
export const QUOTE_LANGS: readonly QuoteLang[] = ["fr", "ar", "en"];

export const canReadQuotes = (role: BackofficeRole): boolean => rightOf(role, "DR14") !== "–";
/** Prepare, record the answer, withdraw and make the contract. */
export const canPrepareQuote = (role: BackofficeRole): boolean => rightOf(role, "DR15") !== "–";
export const canApproveQuote = (role: BackofficeRole): boolean => rightOf(role, "DR17") === "D";

/** What can be done with a quote, whoever asks. An expired one can only be withdrawn or refused. */
export function quoteSteps(q: Pick<Quote, "status" | "expired">) {
  return {
    approve: q.status === "draft" && !q.expired,
    accept: q.status === "approved" && !q.expired,
    refuse: q.status === "approved",
    withdraw: q.status === "draft" || q.status === "approved" || q.status === "accepted",
    contract: q.status === "accepted",
    pdf: q.status !== "draft" && q.status !== "withdrawn",
  };
}

// ---- The address ----------------------------------------------------------------------------------------------------------------

export const QUOTE_VIEWS = [
  "all",
  "draft",
  "approved",
  "accepted",
  "refused",
  "withdrawn",
  "contracted",
] as const;
export type QuoteView = (typeof QUOTE_VIEWS)[number];
export type QuotesFilters = { view: QuoteView };

const VIEW_SLUGS: Record<QuoteStatus, string> = {
  draft: "brouillons",
  approved: "valides",
  accepted: "acceptes",
  refused: "refuses",
  withdrawn: "retires",
  contracted: "contrats-faits",
};

export function parseQuotesFilters(params: URLSearchParams): QuotesFilters {
  const etat = params.get("etat");
  const found = QUOTE_VIEWS.find((v) => v !== "all" && VIEW_SLUGS[v] === etat);
  return { view: found ?? "all" };
}
export function quotesSearch(f: QuotesFilters): string {
  const search = new URLSearchParams({ onglet: "devis" });
  if (f.view !== "all") search.set("etat", VIEW_SLUGS[f.view]);
  return search.toString();
}
export const quoteListQuery = (f: QuotesFilters): QuoteQuery =>
  f.view === "all" ? {} : { status: [f.view] };

// ---- The form -------------------------------------------------------------------------------------------------------------------

/** The texts are what the person typed. */
export type QuoteForm = {
  shop: string;
  phone: string;
  email: string;
  validUntil: string;
  limit: string;
  terms: string;
  offsets: boolean;
  lines: LineForm[];
  fees: FeesForm;
};

/** A new quote starts from the general grid in force. No term and no validity is proposed. */
export function blankQuoteForm(
  grid: Parameters<typeof formFromGrid>[0],
  locale: Locale,
  who: { shop?: string; phone?: string; email?: string } = {},
): QuoteForm {
  const { lines, fees } = formFromGrid(grid, locale);
  return {
    shop: who.shop ?? "",
    phone: who.phone ?? "",
    email: who.email ?? "",
    validUntil: "",
    limit: "",
    terms: "",
    offsets: false,
    lines,
    fees,
  };
}

/** A correction is a new quote: everything of the old one but its validity, which is chosen again. */
export function formFromQuote(quote: Quote, locale: Locale): QuoteForm {
  return {
    ...blankQuoteForm(quote, locale, {
      shop: quote.shop,
      phone: quote.phone,
      email: quote.email ?? "",
    }),
    limit: millimesInputText(quote.terms.credit_limit_millimes, locale),
    terms: String(quote.terms.payment_terms_days),
    offsets: quote.terms.cod_offsets_overdue,
  };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export type QuoteErrors = PriceErrors & {
  shop?: "required" | "tooLong";
  phone?: "invalid";
  email?: "invalid";
  validUntil?: "required" | "past";
  limit?: true;
  terms?: true;
};

/** The checks of the contract, before anything is sent. The server decides again. `today` is the day in Africa/Tunis. */
export function parseQuoteForm(
  form: QuoteForm,
  link: { companyId: string | null; ticketRef: string | null },
  locale: Locale,
  today: string,
): { ok: true; body: QuoteCreate } | { ok: false; errors: QuoteErrors } {
  const { prices, fees, errors: priced, bad } = parsePrices(form, locale);
  const errors: QuoteErrors = { ...priced };
  const shop = form.shop.trim();
  if (!shop) errors.shop = "required";
  else if ([...shop].length > 120) errors.shop = "tooLong";
  const phone = normalizePhone(form.phone);
  if (!phone) errors.phone = "invalid";
  const email = form.email.trim();
  if (email && (email.length > 254 || !EMAIL.test(email))) errors.email = "invalid";
  if (!form.validUntil) errors.validUntil = "required";
  else if (form.validUntil < today) errors.validUntil = "past";
  const terms = parseContractForm(form.limit, form.terms, locale);
  if (!terms.ok) {
    if (terms.limit) errors.limit = true;
    if (terms.terms) errors.terms = true;
  }
  const wrong = [errors.shop, errors.phone, errors.email, errors.validUntil].some(Boolean);
  if (bad || wrong || !phone || !terms.ok) return { ok: false, errors };
  return {
    ok: true,
    body: {
      ticket_ref: link.ticketRef,
      company_id: link.companyId,
      shop,
      phone,
      email: email || null,
      valid_until: form.validUntil,
      terms: {
        credit_limit_millimes: terms.creditLimit,
        payment_terms_days: terms.terms,
        cod_cycle: "weekly",
        cod_offsets_overdue: form.offsets,
      },
      prices,
      fees,
    },
  };
}

// ---- Refusals -------------------------------------------------------------------------------------------------------------------

const REASONS = [
  "notDraft",
  "expired",
  "notApproved",
  "alreadyClosed",
  "notAccepted",
  "alreadyContracted",
  "otherCompany",
  "unknownZone",
  "duplicate",
  "notQuoteRequest",
  "unknownCompany",
] as const;
/** A key of `backoffice.quotes.errors`. */
export type QuoteRefusal =
  | (typeof REASONS)[number]
  | "pastValidity"
  | "pastStart"
  | "sameActor"
  | "forbidden"
  | "notFound"
  | "keyReused"
  | "busy"
  | "invalid";

export function quoteRefusalOf(status: number, body: unknown): QuoteRefusal | null {
  const error = (
    body as { error?: { code?: string; fields?: { name?: string; reason?: string }[] } } | undefined
  )?.error;
  const fields = error?.fields ?? [];
  const reasons = fields.map((f) => f.reason);
  if (status >= 500) return null;
  // CC4: "another person must do it" is not "you may not".
  if (status === 403)
    return error?.code === "SAME_ACTOR" || reasons.includes("preparedBySelf")
      ? "sameActor"
      : "forbidden";
  if (status === 404) return "notFound";
  if (status === 409 && error?.code === "KEY_REUSED") return "keyReused";
  const past = fields.find((f) => f.reason === "pastDate");
  if (past) return past.name === "effective_on" ? "pastStart" : "pastValidity";
  const named = REASONS.find((r) => reasons.includes(r));
  if (named) return named;
  if (status === 409) return "busy";
  return status === 400 || status === 422 ? "invalid" : null;
}

// ---- Reads and steps ------------------------------------------------------------------------------------------------------------

export async function fetchQuotes(
  client: ApiClient,
  query: QuoteQuery,
  cursor?: string,
): Promise<ListAnswer<Quote>> {
  try {
    const { data, response } = await client.GET("/v1/merchant-quotes", {
      params: { query: cursor ? { ...query, cursor } : query },
      querySerializer: { array: { style: "form", explode: true } },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

export const fetchQuote = (client: ApiClient, id: string): Promise<OneAnswer<Quote>> =>
  readOne(() => client.GET("/v1/merchant-quotes/{id}", { params: { path: { id } } }));

const keyed = (key: string) => ({ "Idempotency-Key": key });

export const createQuote = (
  client: ApiClient,
  body: QuoteCreate,
  key: string,
): Promise<StepAnswerOf<Quote, QuoteRefusal>> =>
  sendStep(
    () => client.POST("/v1/merchant-quotes", { params: { header: keyed(key) }, body }),
    quoteRefusalOf,
  );

export const approveQuote = (
  client: ApiClient,
  id: string,
  key: string,
): Promise<StepAnswerOf<Quote, QuoteRefusal>> =>
  sendStep(
    () =>
      client.POST("/v1/merchant-quotes/{id}/approve", {
        params: { path: { id }, header: keyed(key) },
      }),
    quoteRefusalOf,
  );

export const closeQuote = (
  client: ApiClient,
  id: string,
  outcome: QuoteOutcome,
  key: string,
): Promise<StepAnswerOf<Quote, QuoteRefusal>> =>
  sendStep(
    () =>
      client.POST("/v1/merchant-quotes/{id}/close", {
        params: { path: { id }, header: keyed(key) },
        body: { outcome },
      }),
    quoteRefusalOf,
  );

export const contractQuote = (
  client: ApiClient,
  id: string,
  body: QuoteContract,
  key: string,
): Promise<StepAnswerOf<Quote, QuoteRefusal>> =>
  sendStep(
    () =>
      client.POST("/v1/merchant-quotes/{id}/contract", {
        params: { path: { id }, header: keyed(key) },
        body,
      }),
    quoteRefusalOf,
  );

export type QuotePdfAnswer =
  | { status: "ok"; blob: Blob; fileName: string }
  | { status: "refused"; refusal: QuoteRefusal }
  | { status: "unauthorized" | "unavailable" };

export async function downloadQuotePdf(
  client: ApiClient,
  quote: Pick<Quote, "id" | "number">,
  lang: QuoteLang,
): Promise<QuotePdfAnswer> {
  try {
    const { data, error, response } = await client.GET("/v1/merchant-quotes/{id}/pdf", {
      params: { path: { id: quote.id }, query: { lang } },
      parseAs: "blob",
    });
    if (response.ok && data !== undefined) {
      const named = /filename="([^"]+)"/.exec(
        response.headers.get("content-disposition") ?? "",
      )?.[1];
      return {
        status: "ok",
        blob: data as unknown as Blob,
        fileName: named ?? `${quote.number}.pdf`,
      };
    }
    const code = failureOf(response.status);
    if (code === "unauthorized") return { status: "unauthorized" };
    const refusal = quoteRefusalOf(response.status, error);
    return refusal ? { status: "refused", refusal } : { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}
