import type { OrdersListUrl } from "@/components/account/orders-list";
import { ordersQueryToParams, parseOrdersQuery } from "@/lib/account/orders-query";
import { sessionOwner } from "@/lib/data/session";

type Entry = { by?: string } | null;
const entry = () => (globalThis.history?.state ?? null) as Entry;

/** Notes on the page in the phone's history who opened it: Back may bring it to the next person. */
export function signEntry(): void {
  const by = sessionOwner();
  if (by !== null && !entry()?.by) window.history.replaceState({ ...entry(), by }, "");
}

/** Another person's page: what they typed in the search is not shown. */
function leftByAnother(): boolean {
  const by = entry()?.by;
  return by !== undefined && by !== sessionOwner();
}

/**
 * AC12: the website's query, with "En cours" when no chip is named, so "Toutes" has its own name. A
 * search with no chip looks everywhere. No month field in the app.
 */
export const APP_ORDERS_URL: OrdersListUrl = {
  parse(params) {
    const read = parseOrdersQuery(params);
    const query = leftByAnother() ? { ...read, q: "" } : read;
    const filter = params.get("statut") ? query.filter : query.q ? "all" : "inProgress";
    return { ...query, filter, month: null };
  },
  toParams(query) {
    const params = ordersQueryToParams(query);
    if (query.filter === "all") params.statut = "toutes";
    return params;
  },
};
