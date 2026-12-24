import type { OrdersListUrl } from "@/components/account/orders-list";
import { ordersQueryToParams, parseOrdersQuery } from "@/lib/account/orders-query";

/**
 * AC12: the website's query, with "En cours" when no chip is named, so "Toutes" has its own name. A
 * search with no chip looks everywhere. No month field in the app.
 */
export const APP_ORDERS_URL: OrdersListUrl = {
  parse(params) {
    const query = parseOrdersQuery(params);
    const filter = params.get("statut") ? query.filter : query.q ? "all" : "inProgress";
    return { ...query, filter, month: null };
  },
  toParams(query) {
    const params = ordersQueryToParams(query);
    if (query.filter === "all") params.statut = "toutes";
    return params;
  },
};
