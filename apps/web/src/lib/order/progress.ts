import {
  deriveOrderOutcome,
  FINAL_ORDER_STATES,
  FINAL_PARCEL_STATES,
  type DerivedOutcome,
  type OrderStatus,
  type ParcelStatus,
} from "@fastgo/domain";

/** The four steps a customer reads (C01), each reached from this state on. */
export const PROGRESS_STEPS = ["confirmed", "picked_up", "in_transit", "delivered"] as const;

/** How far along the bar each state under way stands, in %. An order that is over has no bar. */
const PERCENT = {
  received: 8,
  confirmed: 20,
  assigned: 32,
  pickup_failed: 32,
  picked_up: 48,
  in_transit: 72,
} as const satisfies Partial<Record<OrderStatus, number>>;

export type OrderProgress = {
  percent: number;
  steps: { key: (typeof PROGRESS_STEPS)[number]; reached: boolean }[];
};

export function orderProgress(status: OrderStatus): OrderProgress | null {
  if (!(status in PERCENT)) return null;
  const at = status as keyof typeof PERCENT;
  return {
    percent: PERCENT[at],
    steps: PROGRESS_STEPS.map((key) => ({
      key,
      reached: key !== "delivered" && PERCENT[key] <= PERCENT[at],
    })),
  };
}

/**
 * R501, R503: how many parcels go back to the sender, once nothing is left to hand over; 0 as long as one can still be delivered.
 * The order itself keeps saying `in_transit`.
 */
export function returningCount(parcels: readonly ParcelStatus[]): number {
  const open = parcels.filter((status) => !FINAL_PARCEL_STATES.includes(status));
  return open.every((status) => status === "returning") ? open.length : 0;
}

/**
 * The step that ends the history of an open order, in grey: the best end it can still have, so a parcel going back is counted as
 * returned and one still under way as delivered. Null once it is over.
 */
export function comingStep(
  status: OrderStatus,
  parcels: readonly ParcelStatus[],
): DerivedOutcome | null {
  if (FINAL_ORDER_STATES.includes(status)) return null;
  const end = parcels
    .filter((state) => state !== "canceled")
    .map((state) => {
      if (FINAL_PARCEL_STATES.includes(state)) return state;
      return state === "returning" ? "returned" : "handed_over";
    });
  return end.length === 0 ? "delivered" : deriveOrderOutcome(end);
}
