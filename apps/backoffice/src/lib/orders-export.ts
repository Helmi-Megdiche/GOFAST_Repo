import type { ApiClient } from "./api";
import type { OrdersQuery } from "./order-filters";
import { fetchOrders, type Failure, type Order } from "./orders";

// BO-03: the export walks every page of GET /v1/orders for the current filters, from the first page (the cursor of the screen is not reused).

/** The API's page maximum (parameters.yaml `Limit`), to make as few calls as possible. */
export const EXPORT_PAGE_SIZE = 100;
/** Technical cap, not a business rule: 50 pages of 100 = 5,000 rows, so one export cannot run away. */
export const EXPORT_MAX_PAGES = 50;
export const EXPORT_MAX_ROWS = EXPORT_PAGE_SIZE * EXPORT_MAX_PAGES;

export type ExportAnswer =
  { status: "ok"; items: Order[]; truncated: boolean } | { status: "rejected" } | Failure;

/** All the orders matching `query` (its `cursor` and `limit` are ignored). Any failed page gives the failure and no rows. */
export async function collectOrders(client: ApiClient, query: OrdersQuery): Promise<ExportAnswer> {
  const filters = { ...query };
  delete filters.cursor;
  delete filters.limit;
  const items: Order[] = [];
  let cursor: string | null = null;
  for (let page = 1; page <= EXPORT_MAX_PAGES; page++) {
    const answer = await fetchOrders(client, {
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
