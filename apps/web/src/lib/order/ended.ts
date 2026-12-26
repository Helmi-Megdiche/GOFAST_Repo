import type { OrderStatus, ParcelStatus } from "@/lib/data/states";

export type EndedOrder = {
  status: OrderStatus;
  parcelStatuses: readonly ParcelStatus[];
  /** Oldest first. */
  history: readonly { status: OrderStatus; atUtc: string }[];
};

type FinalStatus = "delivered" | "partially_delivered" | "returned" | "lost" | "canceled";

/** The parcel state that each outcome of the sentence counts. */
const COUNTED: Partial<Record<FinalStatus, ParcelStatus>> = {
  delivered: "handed_over",
  returned: "returned",
  lost: "lost",
};

const isFinal = (status: OrderStatus): status is FinalStatus =>
  (["delivered", "partially_delivered", "returned", "lost", "canceled"] as OrderStatus[]).includes(
    status,
  );

/**
 * What an ended order says: its outcome, how many parcels had it (at least 1) and when it was last
 * reached. Null while the order is under way.
 */
export function endedOutcome({ status, parcelStatuses, history }: EndedOrder) {
  if (!isFinal(status)) return null;
  const count = parcelStatuses.filter((parcel) => parcel === COUNTED[status]).length;
  return {
    status,
    count: Math.max(1, count),
    /** Returned while another parcel was lost: the sentence must not speak for them all. */
    partly: status === "returned" && parcelStatuses.includes("lost"),
    atUtc: history.findLast((entry) => entry.status === status)?.atUtc ?? null,
  };
}
