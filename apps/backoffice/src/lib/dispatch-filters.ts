import type { components, paths } from "@fastgo/contract";

// 26c-4 BO-06: the filters of A06 live in the address (zone, service, the cursors of the pages already seen, and the order whose drivers are
// shown). This file is pure: it reads the address and writes it back, and builds the query of GET /v1/dispatch/queue.

export type ServiceCode = components["schemas"]["ServiceCode"];

const SERVICE_RECORD: Record<ServiceCode, true> = {
  express: true,
  standard: true,
  scheduled: true,
};
/** Every service of the contract. A new one in the contract fails the typecheck above. */
export const SERVICES = Object.keys(SERVICE_RECORD) as ServiceCode[];

export type DispatchFilters = {
  /** A zone_id (the pickup délégation), or null. */
  zone: string | null;
  service: ServiceCode | null;
  /** The cursors of the pages already walked; the last one is the page shown. Empty is the first page. */
  cursors: string[];
  /** The order whose drivers are shown. */
  order: string | null;
};

export type QueueQuery = NonNullable<paths["/v1/dispatch/queue"]["get"]["parameters"]["query"]>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidOrNull = (value: string | null): string | null =>
  value && UUID.test(value) ? value.toLowerCase() : null;

export function parseDispatchFilters(params: URLSearchParams): DispatchFilters {
  const service = params.get("service");
  return {
    zone: uuidOrNull(params.get("zone")),
    service: SERVICES.find((s) => s === service) ?? null,
    cursors: params.getAll("cursor").filter((c) => c !== ""),
    order: uuidOrNull(params.get("order")),
  };
}

/** The query of GET /v1/dispatch/queue: the order shown is not a filter of the queue. */
export function filtersToQueueQuery(f: DispatchFilters): QueueQuery {
  const query: QueueQuery = {};
  if (f.zone) query.zone = f.zone;
  if (f.service) query.service = f.service;
  const cursor = f.cursors.at(-1);
  if (cursor) query.cursor = cursor;
  return query;
}

/** The address, without the "?". */
export function filtersToSearch(f: DispatchFilters): string {
  const params = new URLSearchParams();
  if (f.zone) params.set("zone", f.zone);
  if (f.service) params.set("service", f.service);
  for (const c of f.cursors) params.append("cursor", c);
  if (f.order) params.set("order", f.order);
  return params.toString();
}

/** A change of filter goes back to the first page and drops the order shown (it may not be in the new queue). */
export function withFilters(
  f: DispatchFilters,
  change: Partial<Pick<DispatchFilters, "zone" | "service">>,
): DispatchFilters {
  return { ...f, ...change, cursors: [], order: null };
}

export const select = (f: DispatchFilters, order: string | null): DispatchFilters => ({
  ...f,
  order,
});
export const goNext = (f: DispatchFilters, nextCursor: string): DispatchFilters => ({
  ...f,
  cursors: [...f.cursors, nextCursor],
  order: null,
});
export const goPrevious = (f: DispatchFilters): DispatchFilters => ({
  ...f,
  cursors: f.cursors.slice(0, -1),
  order: null,
});
