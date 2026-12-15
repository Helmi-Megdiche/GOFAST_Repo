import type { components } from "@fastgo/contract";
import type { ApiClient } from "./api";
import type { OrdersQuery } from "./order-filters";

// 26c-1 BO-03: the two reads of the orders screens, mapped to what a screen does with them. A cut or a timeout is `unavailable`
// (the screen says the service does not answer and offers a retry); a 401 asks the session to read again; a 403 is the no-access page.

export type Order = components["schemas"]["Order"];
export type OrderDetail = components["schemas"]["OrderDetail"];

export type Failure = { status: "unauthorized" | "forbidden" | "unavailable" };
/** `rejected` is a 400: the query was refused (a stale or bad cursor), so a retry must not send the same cursor. */
export type OrdersAnswer =
  { status: "ok"; items: Order[]; nextCursor: string | null } | { status: "rejected" } | Failure;
export type OrderAnswer = { status: "ok"; order: OrderDetail } | { status: "notFound" } | Failure;

const failure = (code: number): Failure["status"] =>
  code === 401 ? "unauthorized" : code === 403 ? "forbidden" : "unavailable";

/** GET /v1/orders. */
export async function fetchOrders(client: ApiClient, query: OrdersQuery): Promise<OrdersAnswer> {
  try {
    const { data, response } = await client.GET("/v1/orders", {
      params: { query },
      querySerializer: { array: { style: "form", explode: true } },
    });
    if (response.ok && data)
      return { status: "ok", items: data.items, nextCursor: data.next_cursor };
    if (response.status === 400) return { status: "rejected" };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** GET /v1/orders/{id}. An id that is not a uuid cannot exist: not found, with no call. */
export async function fetchOrder(client: ApiClient, id: string): Promise<OrderAnswer> {
  if (!UUID.test(id)) return { status: "notFound" };
  try {
    const { data, response } = await client.GET("/v1/orders/{id}", { params: { path: { id } } });
    if (response.ok && data) return { status: "ok", order: data };
    if (response.status === 404) return { status: "notFound" };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}
