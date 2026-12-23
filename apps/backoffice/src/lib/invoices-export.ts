import type { ApiClient } from "./api";
import { fetchInvoices, type Failure, type InvoiceSummary } from "./invoices";
import type { InvoiceQuery } from "./invoices-filters";
import { EXPORT_MAX_PAGES, EXPORT_PAGE_SIZE } from "./orders-export";

// FIN-07 DR25 (RA17): the export walks every page of GET /v1/invoices for the current filter, from the first page, with the same page size and
// cap as the orders export.

export type InvoiceExportAnswer =
  { status: "ok"; items: InvoiceSummary[]; truncated: boolean } | { status: "rejected" } | Failure;

/** All the invoices matching `query`. Any failed page gives the failure and no rows. */
export async function collectInvoices(
  client: ApiClient,
  query: InvoiceQuery,
): Promise<InvoiceExportAnswer> {
  const items: InvoiceSummary[] = [];
  let cursor: string | undefined;
  for (let page = 1; page <= EXPORT_MAX_PAGES; page++) {
    const answer = await fetchInvoices(client, { ...query, limit: EXPORT_PAGE_SIZE }, cursor);
    if (answer.status !== "ok") return { status: answer.status };
    items.push(...answer.items);
    if (answer.nextCursor === null) return { status: "ok", items, truncated: false };
    cursor = answer.nextCursor;
  }
  return { status: "ok", items, truncated: true };
}
