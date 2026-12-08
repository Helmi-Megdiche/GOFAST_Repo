import type { components } from "@fastgo/contract";
import type { HomePort } from "../data/ports";
import { FINAL_ORDER_STATES } from "../data/states";
import type { createApiClient } from "./client";
import { fail, listAll, rowOf } from "./orders-read";

type Client = ReturnType<typeof createApiClient>;
type ApiOrder = components["schemas"]["Order"];

/** Every order that is not over, a failed pickup included (as the mock). */
const OPEN: ApiOrder["status"][] = [
  "received",
  "confirmed",
  "assigned",
  "pickup_failed",
  "picked_up",
  "in_transit",
];
const ENDED: ApiOrder["status"][] = FINAL_ORDER_STATES.filter((status) => status !== "canceled");
const LAST = 3;

async function readFirstName(client: Client): Promise<string> {
  const { data, error, response } = await client.GET("/v1/me");
  if (!response.ok || !data) fail(response.status, error);
  return (data.name ?? "").trim().split(/\s+/)[0] ?? "";
}

/** One page: the list is newest first, so these are the last ones. */
async function readLast(client: Client): Promise<ApiOrder[]> {
  const { data, error, response } = await client.GET("/v1/orders", {
    params: { query: { status: ENDED, limit: LAST } },
  });
  if (!response.ok || !data) fail(response.status, error);
  return data.items;
}

/**
 * C01 on the API (GH-149): the account and two filtered order lists, never the whole history.
 * No route gives the amount to settle, and an ETA that is null has no line (RV-28).
 */
export function createApiHome(client: Client): HomePort {
  return {
    kind: "api",
    async getDashboard() {
      const [firstName, open, last] = await Promise.all([
        readFirstName(client),
        listAll(client, OPEN),
        readLast(client),
      ]);
      return {
        firstName,
        // The rows are checked against what was asked: a lost filter must not mix the lists (RV-32).
        inProgress: open
          .filter((order) => OPEN.includes(order.status))
          .map((order) => ({
            ...rowOf(order),
            parcelCount: order.parcels.filter((p) => p.status !== "canceled").length,
            ...(order.eta_at ? { etaUtc: order.eta_at } : {}),
          })),
        lastDeliveries: last.filter((order) => ENDED.includes(order.status)).map(rowOf),
        amountDueMillimes: null,
      };
    },
  };
}
