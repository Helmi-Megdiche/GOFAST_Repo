import { hasAccess, type BackofficeRole } from "@fastgo/domain";
import { canReschedule } from "./incidents";
import { canConfirm } from "./order-actions";
import type { OrderDetail } from "./orders";

// BO10 (A03): the one filled button of the order page, chosen by the state of the order. It is offered only to a role the API lets do the
// action; every other button of the page is outlined.

export type PrimaryAction =
  | { kind: "confirm" }
  /** A new pickup window for a failed pickup (POST /reschedule, DR10). */
  | { kind: "reschedule" }
  /** A failed delivery: the parcel page holds "retry" and "return" (DR10). */
  | { kind: "decide"; parcelId: string }
  /** The dispatch screen with this order selected (DR08). */
  | { kind: "assign" };

/**
 * A pickup waits for a driver when the order is confirmed; a delivery, when a parcel is back at the depot of a collected order and no new
 * price waits (the API's `delivery_waiting`). Either way only with no active mission, which only `staff` says.
 */
function waitsForDriver(order: OrderDetail): boolean {
  if (!order.staff || order.staff.active_mission !== null) return false;
  if (order.status === "confirmed") return true;
  if (order.status !== "picked_up" && order.status !== "in_transit") return false;
  const price = order.weight_price?.status;
  if (price === "pending" || price === "refused") return false;
  return order.parcels.some((p) => p.status === "at_depot");
}

export function primaryAction(order: OrderDetail, role: BackofficeRole): PrimaryAction | null {
  if (canConfirm(role, order.status)) return { kind: "confirm" };
  if (canReschedule(role, order.status)) return { kind: "reschedule" };
  const failed = order.parcels.find((p) => p.status === "delivery_failed");
  if (failed && hasAccess(role, ["DR10"])) return { kind: "decide", parcelId: failed.id };
  if (hasAccess(role, ["DR08"]) && waitsForDriver(order)) return { kind: "assign" };
  return null;
}
