import type { components, paths } from "@fastgo/contract";
import { FINAL_ORDER_STATES, isValidTrackingCode, normalizeTrackingCode } from "@fastgo/domain";
import { SERVICES, type ServiceCode } from "./dispatch-filters";

// 26c-1 BO-03: the filters of A02 live in the address (status repeated, from, to, tracking, late, service, zone, unassigned, and the cursors
// of the pages already seen, in order). This file is pure: it reads the address and writes it back, and builds the query of GET /v1/orders.

export type OrderStatus = components["schemas"]["OrderStatus"];

const STATUS_RECORD: Record<OrderStatus, true> = {
  received: true,
  confirmed: true,
  assigned: true,
  pickup_failed: true,
  picked_up: true,
  in_transit: true,
  delivered: true,
  partially_delivered: true,
  returned: true,
  lost: true,
  canceled: true,
};
/** Every state of the contract, in the order of the life of an order. A new state in the contract fails the typecheck above. */
export const ORDER_STATUSES = Object.keys(STATUS_RECORD) as OrderStatus[];

export type OrderFilters = {
  status: OrderStatus[];
  /** A UTC calendar date, YYYY-MM-DD. */
  from: string | null;
  to: string | null;
  /** Normalized FG-XXXX-XXXX. */
  tracking: string | null;
  /** The value of the address when it is not a tracking number, kept to show in the field (never sent). */
  trackingRaw: string | null;
  /** Only the open orders whose promised time (`eta_at`) is past (`late=1` in the address, `late=true` to the API; SUI-01 GH-272). */
  late: boolean;
  service: ServiceCode | null;
  /** A délégation id: the orders that leave from it or arrive in it. */
  zone: string | null;
  /** Only the confirmed orders with no active pickup mission ("Sans livreur"). */
  unassigned: boolean;
  /** The cursors of the pages already walked; the last one is the page shown. Empty is the first page. */
  cursors: string[];
  errors: { tracking: boolean; range: boolean };
};

export type OrdersQuery = NonNullable<paths["/v1/orders"]["get"]["parameters"]["query"]>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
function realDate(value: string | null): string | null {
  const m = value ? DATE.exec(value) : null;
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d
    ? value
    : null;
}

export function parseOrderFilters(params: URLSearchParams): OrderFilters {
  const wanted = new Set(params.getAll("status"));
  const status = ORDER_STATUSES.filter((s) => wanted.has(s));
  const from = realDate(params.get("from"));
  const to = realDate(params.get("to"));
  const rawTracking = params.get("tracking");
  const trackingGiven = rawTracking !== null && rawTracking.trim() !== "";
  const trackingOk = trackingGiven && isValidTrackingCode(rawTracking);
  const zone = params.get("zone");
  return {
    status,
    from,
    to,
    tracking: trackingOk ? normalizeTrackingCode(rawTracking) : null,
    trackingRaw: trackingGiven && !trackingOk ? rawTracking : null,
    late: params.get("late") === "1",
    service: SERVICES.find((code) => code === params.get("service")) ?? null,
    zone: zone && UUID.test(zone) ? zone.toLowerCase() : null,
    unassigned: params.get("unassigned") === "1",
    cursors: params.getAll("cursor").filter((c) => c !== ""),
    errors: {
      tracking: trackingGiven && !trackingOk,
      range: from !== null && to !== null && from > to,
    },
  };
}

/** The query of GET /v1/orders. A reversed range is not sent (the form says why). */
export function filtersToApiQuery(f: OrderFilters): OrdersQuery {
  const query: OrdersQuery = {};
  if (f.status.length > 0) query.status = f.status;
  if (!f.errors.range) {
    if (f.from) query.from = f.from;
    if (f.to) query.to = f.to;
  }
  if (f.tracking) query.tracking = f.tracking;
  if (f.late) query.late = true;
  if (f.service) query.service = [f.service];
  if (f.zone) query.zone = f.zone;
  if (f.unassigned) query.unassigned = true;
  const cursor = f.cursors.at(-1);
  if (cursor) query.cursor = cursor;
  return query;
}

/** The address, without the "?". */
export function filtersToSearch(f: OrderFilters): string {
  const params = new URLSearchParams();
  for (const s of f.status) params.append("status", s);
  if (f.from) params.set("from", f.from);
  if (f.to) params.set("to", f.to);
  if (f.tracking) params.set("tracking", f.tracking);
  if (f.late) params.set("late", "1");
  if (f.service) params.set("service", f.service);
  if (f.zone) params.set("zone", f.zone);
  if (f.unassigned) params.set("unassigned", "1");
  for (const c of f.cursors) params.append("cursor", c);
  return params.toString();
}

/** A change of filter goes back to the first page. */
export function withFilters(
  f: OrderFilters,
  change: Partial<
    Pick<
      OrderFilters,
      "status" | "from" | "to" | "tracking" | "late" | "service" | "zone" | "unassigned"
    >
  >,
): OrderFilters {
  const next = { ...f, ...change, trackingRaw: null, cursors: [] };
  return {
    ...next,
    errors: {
      tracking: false,
      range: next.from !== null && next.to !== null && next.from > next.to,
    },
  };
}

export function toggleStatus(f: OrderFilters, status: OrderStatus): OrderFilters {
  const set = new Set(f.status);
  if (set.has(status)) set.delete(status);
  else set.add(status);
  return withFilters(f, { status: ORDER_STATUSES.filter((s) => set.has(s)) });
}

export const toggleLate = (f: OrderFilters): OrderFilters => withFilters(f, { late: !f.late });
export const toggleUnassigned = (f: OrderFilters): OrderFilters =>
  withFilters(f, { unassigned: !f.unassigned });

/**
 * SUI-01 GH-272: the minutes an open order is past its promised time at `now` (at least 1), or null when it is not late: no promise
 * (`eta_at` null), the promise is ahead, or the state is final (the same test as the `late` filter of the API).
 */
export function lateMinutes(
  order: { eta_at: string | null; status: OrderStatus },
  now: Date,
): number | null {
  if (order.eta_at === null || FINAL_ORDER_STATES.includes(order.status)) return null;
  const late = now.getTime() - new Date(order.eta_at).getTime();
  return late > 0 ? Math.max(1, Math.floor(late / 60_000)) : null;
}

/** BO-03: the minutes to the promised time (negative once late); null when there is none to hold to (no time, or a finished order). */
export function minutesToPromise(
  order: { eta_at: string | null; status: OrderStatus },
  now: Date,
): number | null {
  const late = lateMinutes(order, now);
  if (late !== null) return -late;
  // A failed pickup waits for a new window: its promised time says nothing.
  if (order.eta_at === null || FINAL_ORDER_STATES.includes(order.status)) return null;
  if (order.status === "pickup_failed") return null;
  return Math.floor((new Date(order.eta_at).getTime() - now.getTime()) / 60_000);
}

export const goNext = (f: OrderFilters, nextCursor: string): OrderFilters => ({
  ...f,
  cursors: [...f.cursors, nextCursor],
});
export const goPrevious = (f: OrderFilters): OrderFilters => ({
  ...f,
  cursors: f.cursors.slice(0, -1),
});
