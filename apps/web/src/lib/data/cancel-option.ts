// CMD-08, R212: the rule lives in packages/domain (GH-22, shared with the API); this file keeps the old
// import path and holds what the screens show before and after a cancel.
import { CANCEL_FEE_MILLIMES, type CancelOption } from "@fastgo/domain";
import type { AccountOrder } from "./order-model";

export { cancelOption, type CancelOption } from "@fastgo/domain";

/** A cancel the client may confirm, with the amount its dialog names. */
export type CancellableOffer =
  | { option: "free" }
  | { option: "withFee"; feeMillimes: number }
  /** `feeMillimes` null: the source names no amount (api), so the dialog names none (RV-28). */
  | { option: "mayHaveFee"; feeMillimes: number | null };

export type CancelOffer = CancellableOffer | { option: "claimOnly" } | { option: "none" };

/** What a canceled order recorded. An amount exactly when the fee applies. */
export type CancelRecord =
  | { at: string; fee: "applies"; feeMillimes: number }
  | { at: string; fee: "none" | "backOfficeDecides"; feeMillimes: null };

/** The mock names CANCEL_FEE_MILLIMES, as its screens always did. The api adapter never uses this. */
export function mockCancelOffer(option: CancelOption): CancelOffer {
  return option === "claimOnly" || option === "none" ? { option } : mockCancellableOffer(option);
}

export function mockCancellableOffer(
  option: Exclude<CancelOption, "claimOnly" | "none">,
): CancellableOffer {
  return option === "free" ? { option } : { option, feeMillimes: CANCEL_FEE_MILLIMES };
}

export function mockCancelRecord(cancel: AccountOrder["cancel"]): CancelRecord | null {
  if (!cancel) return null;
  const { at, fee } = cancel;
  return fee === "applies"
    ? { at, fee, feeMillimes: CANCEL_FEE_MILLIMES }
    : { at, fee, feeMillimes: null };
}
