import type { ApiClient } from "./api";
import { fetchCashSessions, type CashSession, type Failure } from "./cash";
import type { CashQuery } from "./cash-filters";
import { EXPORT_MAX_PAGES, EXPORT_PAGE_SIZE } from "./orders-export";

// ZB5 FIN-06 DR27: the export walks every page of GET /v1/cash-sessions for the filters on screen, from the first page (never the screen's
// cursor), with the same page size and cap as the orders export.

export type CashExportAnswer =
  { status: "ok"; items: CashSession[]; truncated: boolean } | { status: "rejected" } | Failure;

/** All the sessions matching `query`. Any failed page gives the failure and no rows. */
export async function collectCashSessions(
  client: ApiClient,
  query: CashQuery,
): Promise<CashExportAnswer> {
  const filters = { ...query };
  delete filters.cursor;
  const items: CashSession[] = [];
  let cursor: string | undefined;
  for (let page = 1; page <= EXPORT_MAX_PAGES; page++) {
    const answer = await fetchCashSessions(client, {
      ...filters,
      limit: EXPORT_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    if (answer.status !== "ok") return { status: answer.status };
    items.push(...answer.items);
    if (answer.nextCursor === null) return { status: "ok", items, truncated: false };
    cursor = answer.nextCursor;
  }
  return { status: "ok", items, truncated: true };
}
