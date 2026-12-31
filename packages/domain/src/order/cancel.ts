import type { OrderStatus } from "../states";
import type { CancelFee } from "./order-model";

/** CMD-08, R212: what the client may do with an order. */
export const CANCEL_OPTIONS = ["free", "withFee", "mayHaveFee", "claimOnly", "none"] as const;
export type CancelOption = (typeof CANCEL_OPTIONS)[number];

/**
 * What the client may do with an order, from its state and its pickup mission (the latest one that is not refused,
 * expired or ended early). Pure: the caller reads the mission, and the amount of the fee is a setting.
 * - `free` before the driver arrives, including `confirmed` again after a failed pickup;
 * - `withFee` once the pickup mission has `arrivedAt`, before pickup;
 * - `mayHaveFee` after a failed pickup (R505, H6): the back-office decides;
 * - `claimOnly` from pickup on: no cancel, a claim instead;
 * - `none` once the order is over.
 */
export function cancelOption(
  order: { status: OrderStatus },
  pickupMission: { arrivedAt: unknown } | null,
): CancelOption {
  switch (order.status) {
    case "received":
    case "confirmed":
      return "free";
    case "assigned":
      return pickupMission?.arrivedAt ? "withFee" : "free";
    case "pickup_failed":
      return "mayHaveFee";
    case "picked_up":
    case "in_transit":
      return "claimOnly";
    default:
      return "none";
  }
}

/** The fee a cancel records for an option that lets the client cancel; null for `claimOnly` and `none` (refusals, not a fee). */
export function cancelFeeOf(option: CancelOption): CancelFee | null {
  if (option === "free") return "none";
  if (option === "withFee") return "applies";
  if (option === "mayHaveFee") return "backOfficeDecides";
  return null;
}

/** The lines VAT and stamp may have no amount until GOFAST and the accountant confirm them (reponses-gofast.md). */
const MAY_BE_UNPRICED = new Set(["vat", "stamp"]);

/** R209, BO-05 ("refus, impayés"): why the system leaves an order to an agent, in the order staff read them. */
export const HOLD_REASONS = [
  "latePayment",
  "repeatedRefusals",
  "phoneUnverified",
  "addressUnpinned",
  "amountAboveLimit",
  "autoConfirmOff",
  "priceMissing",
] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];

/**
 * R209, BO-05: the risk of the customer. The caller reads what is late and counts the refused orders of its window; the limit is a
 * setting, and null turns the refusal check off. Refusals at the limit hold the order.
 */
export function holdReasonsOf(risk: {
  latePayment: boolean;
  refusals: number;
  refusalsLimit: number | null;
}): HoldReason[] {
  const reasons: HoldReason[] = [];
  if (risk.latePayment) reasons.push("latePayment");
  if (risk.refusalsLimit !== null && risk.refusals >= risk.refusalsLimit) {
    reasons.push("repeatedRefusals");
  }
  return reasons;
}

type AutoConfirmFacts = {
  phoneVerified: boolean;
  addressesPinned: boolean;
  totalMillimes: number;
  capMillimes: number | null;
  lines: readonly { kind: string; millimes: number | null }[];
  holdReasons: readonly HoldReason[];
};

/**
 * R209, D8: everything that keeps a `received` order for an agent: the risk of the customer (`holdReasonsOf`), a phone not verified, an
 * address without a map pin, a total above the cap of the settings, no cap (nothing is invented: no automatic confirmation), and a
 * missing price (Q11: a null line other than VAT and stamp).
 */
export function autoConfirmBlocks(order: AutoConfirmFacts): HoldReason[] {
  const reasons: HoldReason[] = [...order.holdReasons];
  if (!order.phoneVerified) reasons.push("phoneUnverified");
  if (!order.addressesPinned) reasons.push("addressUnpinned");
  if (order.capMillimes === null) reasons.push("autoConfirmOff");
  else if (order.totalMillimes > order.capMillimes) reasons.push("amountAboveLimit");
  if (order.lines.some((l) => l.millimes === null && !MAY_BE_UNPRICED.has(l.kind)))
    reasons.push("priceMissing");
  return reasons;
}

/** R209: the system confirms an order by itself when it is still `received`, the account is active and nothing blocks it. */
export function canAutoConfirm(
  order: AutoConfirmFacts & { status: OrderStatus; accountActive: boolean },
): boolean {
  return (
    order.status === "received" && order.accountActive && autoConfirmBlocks(order).length === 0
  );
}
