import { assignableLeg, hasAccess, type BackofficeRole } from "@fastgo/domain";
import { filtersToSearch } from "./dispatch-filters";
import { canReschedule } from "./incidents";
import { canConfirm } from "./order-actions";
import type { OrderDetail } from "./orders";
import type { ParcelDetail } from "./parcels";

// BO10 (A03): the one filled button of the order page, chosen by the state of the order. It is offered only to a role the API lets do the
// action; every other button of the page is outlined.

type Leg = NonNullable<ReturnType<typeof assignableLeg>>;

export type PrimaryAction =
  | { kind: "confirm" }
  /** A new pickup window for a failed pickup (POST /reschedule, DR10). */
  | { kind: "reschedule" }
  /** A failed delivery: the parcel page holds "retry" and "return" (DR10). */
  | { kind: "decide"; parcelId: string }
  /** The dispatch screen with this order selected (DR08). */
  | { kind: "assign"; leg: Leg };

/** What the confirm, reschedule and failed delivery cases give, before anything to assign. */
function decision(order: OrderDetail, role: BackofficeRole): PrimaryAction | null {
  if (canConfirm(role, order.status)) return { kind: "confirm" };
  if (canReschedule(role, order.status)) return { kind: "reschedule" };
  const failed = order.parcels.find((p) => p.status === "delivery_failed");
  if (failed && hasAccess(role, ["DR10"])) return { kind: "decide", parcelId: failed.id };
  return null;
}

/** DR08, no active mission (only `staff` says it) and no new price waiting (the API's `delivery_ready_parcels`). */
function mayAssign(order: OrderDetail, role: BackofficeRole): boolean {
  if (!hasAccess(role, ["DR08"]) || !order.staff || order.staff.active_mission !== null)
    return false;
  if (order.status === "confirmed") return true;
  const price = order.weight_price?.status;
  return price !== "pending" && price !== "refused";
}

/**
 * The parcels to read before a delivery can be offered: the order read has neither the tries allowed (R501) nor the parcel to recover from
 * a driver, the parcel read has both. Empty when the answer would change nothing, so nothing is read.
 */
export function parcelsToCheck(order: OrderDetail, role: BackofficeRole): string[] {
  if (order.status !== "picked_up" && order.status !== "in_transit") return [];
  if (decision(order, role) || !mayAssign(order, role)) return [];
  return order.parcels
    .filter((p) => p.status === "taken" || p.status === "at_depot")
    .map((p) => p.id);
}

/** `reads`: the parcels of `parcelsToCheck`, null until they are read. */
export function primaryAction(
  order: OrderDetail,
  role: BackofficeRole,
  reads: readonly ParcelDetail[] | null = null,
): PrimaryAction | null {
  const decided = decision(order, role);
  if (decided) return decided;
  if (!mayAssign(order, role)) return null;
  // A pickup needs no parcel. A delivery needs the reads, and the tries allowed are those of the order, on each of them.
  const leg = assignableLeg(
    order.status,
    (reads ?? []).map((p) => ({
      status: p.status,
      attempts: p.attempts,
      toRecover: Boolean(p.recover_from),
    })),
    reads?.[0]?.attempts_max ?? 0,
  );
  return leg ? { kind: "assign", leg } : null;
}

/** The dispatch screen with this order chosen, in the queue filtered as its own zone and offer (R302): far more often on the first page. */
export function dispatchHref(order: OrderDetail, leg: Leg): string {
  const zone = (leg === "delivery" ? order.arrival : order.departure).zone_id;
  const search = filtersToSearch({ zone, service: order.service, cursors: [], order: order.id });
  return `/dispatch?${search}`;
}
