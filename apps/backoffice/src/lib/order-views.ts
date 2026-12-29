import { FINAL_ORDER_STATES } from "@fastgo/domain";
import { ORDER_STATUSES, withFilters, type OrderFilters, type OrderStatus } from "./order-filters";

/**
 * BO4 (A02): the views of the order list, each a set of states written to the `status` of the address. "En cours" is every order that is
 * not over (the website's home and Android list), so it holds the failed pickups. "Livrées" and "Échecs" are the groups of the website's
 * order list (C02). A canceled order is in no view: it stays reachable state by state (RV-14).
 */
export const ORDER_VIEWS = {
  inProgress: ORDER_STATUSES.filter((s) => !FINAL_ORDER_STATES.includes(s)),
  toConfirm: ["received"],
  delivered: ["delivered"],
  failed: ORDER_STATUSES.filter((s) =>
    (["pickup_failed", "partially_delivered", "returned", "lost"] as OrderStatus[]).includes(s),
  ),
} as const satisfies Record<string, readonly OrderStatus[]>;

export type OrderView = keyof typeof ORDER_VIEWS;

/** The address holds exactly the states of this view. `status` comes parsed, in the order of `ORDER_STATUSES`. */
export function isView(f: OrderFilters, view: OrderView): boolean {
  const states: readonly OrderStatus[] = ORDER_VIEWS[view];
  return (
    !f.unassigned && f.status.length === states.length && states.every((s, i) => f.status[i] === s)
  );
}

/** A press on a view chip: its states, or none when it was already the view. */
export function toggleView(f: OrderFilters, view: OrderView): OrderFilters {
  return withFilters(f, {
    status: isView(f, view) ? [] : [...ORDER_VIEWS[view]],
    unassigned: false,
  });
}

/** "Sans livreur" is a view of its own (only confirmed orders answer it): turning it on drops the states. */
export function toggleNoDriver(f: OrderFilters): OrderFilters {
  return withFilters(f, f.unassigned ? { unassigned: false } : { unassigned: true, status: [] });
}

/** A filter is on: the reset button has something to do. */
export const hasFilters = (f: OrderFilters): boolean =>
  f.status.length > 0 ||
  f.late ||
  f.unassigned ||
  f.from !== null ||
  f.to !== null ||
  f.tracking !== null ||
  f.trackingRaw !== null ||
  f.service !== null ||
  f.zone !== null;
