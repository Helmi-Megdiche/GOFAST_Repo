import type { OrderStatus } from "../data/states";

/**
 * W16 "Nous vérifions votre commande": the state of the checking step for an order status. An order is being
 * checked while it is `received` (regles.md: Reçue, then Confirmée or Annulée). Null: a canceled
 * order has no timeline, since its next steps will not happen.
 */
export function checkingStep(status: OrderStatus): "current" | "done" | null {
  if (status === "canceled") return null;
  return status === "received" ? "current" : "done";
}
