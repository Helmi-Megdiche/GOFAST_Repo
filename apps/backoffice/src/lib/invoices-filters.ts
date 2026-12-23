import type { components, paths } from "@fastgo/contract";

// INV5 FIN-03 FIN-04 FIN-07: the filters of A19 live in the address (`vue` the chip, `numero` the invoice number, `avoir` the credit-note step).
// This file is pure: it reads the address, writes it back and builds the queries of GET /v1/invoices and GET /v1/credit-notes.

export type CreditNoteStatus = components["schemas"]["CreditNoteStatus"];
export type InvoiceStatus = components["schemas"]["InvoiceStatus"];

/**
 * The chips of A19. `draft` is the monthly drafts (FIN-02), `ttn` and `ttnRefused` the invoices waiting for TTN or refused by it (FIN-03),
 * `unpaid` the FIN-07 list (unpaid and partial), `late` the overdue ones; `credit` is the credit-note list.
 */
export const INVOICE_VIEWS = [
  "all",
  "draft",
  "ttn",
  "ttnRefused",
  "unpaid",
  "late",
  "paid",
  "credit",
] as const;
export type InvoiceView = (typeof INVOICE_VIEWS)[number];

const CREDIT_RECORD: Record<CreditNoteStatus, true> = {
  proposed: true,
  approved: true,
  issued: true,
};
/** Every state of the contract, in the order of the life of a credit note (R803). A new state in the contract fails the typecheck. */
export const CREDIT_STATUSES = Object.keys(CREDIT_RECORD) as CreditNoteStatus[];

export type InvoiceFilters = {
  view: InvoiceView;
  /** What is in the address, trimmed and upper-cased; sent to the API only when it is a whole invoice number. */
  number: string;
  /** The sub-filter of the credit-note chip; null is every state. */
  credit: CreditNoteStatus | null;
};

export type InvoiceQuery = NonNullable<paths["/v1/invoices"]["get"]["parameters"]["query"]>;
export type CreditNoteQuery = NonNullable<paths["/v1/credit-notes"]["get"]["parameters"]["query"]>;

export const INVOICE_NUMBER = /^FAC-[0-9]{4}-[0-9]{7}$/;
export const isInvoiceNumber = (text: string): boolean => INVOICE_NUMBER.test(text);

export function parseInvoiceFilters(params: URLSearchParams): InvoiceFilters {
  const view = params.get("vue");
  const credit = params.get("avoir");
  return {
    view: INVOICE_VIEWS.find((v) => v === view) ?? "all",
    number: (params.get("numero") ?? "").trim().toUpperCase(),
    credit: CREDIT_STATUSES.find((s) => s === credit) ?? null,
  };
}

/** The query of GET /v1/invoices. The number filter is exact (FAC-AAAA-NNNNNNN); a half-typed number is not sent. */
export function invoiceQuery(f: InvoiceFilters): InvoiceQuery {
  const query: InvoiceQuery = {};
  if (f.view === "unpaid") query.status = ["unpaid", "partial"];
  if (f.view === "paid") query.status = ["paid"];
  if (f.view === "ttn") query.el_fatoora_status = ["queued"];
  if (f.view === "ttnRefused") query.el_fatoora_status = ["rejected"];
  if (f.view === "late") query.overdue = true;
  if (isInvoiceNumber(f.number)) query.number = f.number;
  return query;
}

/** The query of GET /v1/credit-notes for the credit chip. */
export const creditNoteQuery = (f: InvoiceFilters): CreditNoteQuery =>
  f.credit ? { status: [f.credit] } : {};

/** Drafts have no number yet and credit notes are not searched by invoice number. */
const hasNumberField = (view: InvoiceView): boolean => view !== "credit" && view !== "draft";

/** The address, without the "?". Defaults are left out. */
export function filtersToSearch(f: InvoiceFilters): string {
  const params = new URLSearchParams();
  if (f.view !== "all") params.set("vue", f.view);
  if (hasNumberField(f.view) && f.number) params.set("numero", f.number);
  if (f.view === "credit" && f.credit) params.set("avoir", f.credit);
  return params.toString();
}

/** A chip: the other view, with its own sub-filters cleared. */
export const withView = (f: InvoiceFilters, view: InvoiceView): InvoiceFilters => ({
  view,
  number: hasNumberField(view) ? f.number : "",
  credit: null,
});
export const withNumber = (f: InvoiceFilters, number: string): InvoiceFilters => ({
  ...f,
  number: number.trim().toUpperCase(),
});
export const withCredit = (f: InvoiceFilters, credit: CreditNoteStatus | null): InvoiceFilters => ({
  ...f,
  credit,
});

/** The state a read is keyed on: a change of filter reads again from the first page. */
export const readKey = (f: InvoiceFilters): string => filtersToSearch(f);
