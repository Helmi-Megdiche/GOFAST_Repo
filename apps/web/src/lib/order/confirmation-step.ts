import type { OrderStatus } from "../data/states";

/** From the pickup on, and after a failed one, the steps the timeline announces are over (GH-616). */
const PAST_PICKUP: readonly OrderStatus[] = [
  "pickup_failed",
  "picked_up",
  "in_transit",
  "delivered",
  "partially_delivered",
  "returned",
  "lost",
];

/**
 * W16 "Nous vérifions votre commande": the state of the checking step for an order status. An order is being
 * checked while it is `received` (regles.md: Reçue, then Confirmée or Annulée). Null: no timeline,
 * since a canceled order's next steps will not happen, and past the pickup they are behind.
 */
export function checkingStep(status: OrderStatus): "current" | "done" | null {
  if (status === "canceled" || PAST_PICKUP.includes(status)) return null;
  return status === "received" ? "current" : "done";
}
