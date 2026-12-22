// CMD-08, R212: the rule lives in packages/domain (GH-22, shared with the API); this file keeps the old
// import path and holds what the screens show before and after a cancel.
import { CANCEL_FEE_MILLIMES, FAILED_PICKUP_FEE_MILLIMES, type CancelOption } from "@fastgo/domain";
import type { AccountOrder } from "./order-model";

export { cancelOption, type CancelOption } from "@fastgo/domain";

/**
 * A cancel the client may confirm, with the amounts its dialog names. `travelFeesMillimes` (R505, T43) is what a cancel leaves to pay for
 * the failed pickups, apart from the cancellation fee; 0 is none and null is unknown (the source does not say: no amount, RV-28). Shown
 * only: it is never part of the acceptance.
 */
export type CancellableOffer = { travelFeesMillimes: number | null } & (
  { option: "free" } | { option: "withFee"; feeMillimes: number } | { option: "mayHaveFee" }
);

export type CancelOffer = CancellableOffer | { option: "claimOnly" } | { option: "none" };

/** What a canceled order recorded: an amount exactly when the fee applies, and the travel fees left to pay (as in `CancellableOffer`). */
export type CancelRecord = { at: string; travelFeesMillimes: number | null } & (
  { fee: "applies"; feeMillimes: number } | { fee: "none" | "backOfficeDecides"; feeMillimes: null }
);

/**
 * What the client agreed to in the dialog (RV-05, #152): the fee line it showed and, with a fee that
 * applies, the amount it named. No amount with any other fee: the API refuses one sent with `none`.
 */
export type CancelAcceptance =
  | { acceptedFee: "applies"; acceptedFeeMillimes: number }
  | { acceptedFee: "none" | "backOfficeDecides" };

export function acceptanceOf(offer: CancellableOffer): CancelAcceptance {
  switch (offer.option) {
    case "withFee":
      return { acceptedFee: "applies", acceptedFeeMillimes: offer.feeMillimes };
    case "mayHaveFee":
      return { acceptedFee: "backOfficeDecides" };
    case "free":
      return { acceptedFee: "none" };
  }
}

/** Same fee and, when it applies, same amount: what is asked now is what the client accepted. */
export function sameAcceptance(a: CancelAcceptance, b: CancelAcceptance): boolean {
  if (a.acceptedFee === "applies" && b.acceptedFee === "applies")
    return a.acceptedFeeMillimes === b.acceptedFeeMillimes;
  return a.acceptedFee === b.acceptedFee;
}

/** The mock names CANCEL_FEE_MILLIMES, as its screens always did. The api adapter never uses this. */
export function mockCancelOffer(option: CancelOption): CancelOffer {
  return option === "claimOnly" || option === "none" ? { option } : mockCancellableOffer(option);
}

export function mockCancellableOffer(
  option: Exclude<CancelOption, "claimOnly" | "none">,
): CancellableOffer {
  switch (option) {
    case "free":
      return { option, travelFeesMillimes: 0 };
    case "withFee":
      return { option, feeMillimes: CANCEL_FEE_MILLIMES, travelFeesMillimes: 0 };
    case "mayHaveFee":
      return { option, travelFeesMillimes: FAILED_PICKUP_FEE_MILLIMES };
  }
}

export function mockCancelRecord(cancel: AccountOrder["cancel"]): CancelRecord | null {
  if (!cancel) return null;
  const { at, fee } = cancel;
  return fee === "applies"
    ? { at, fee, feeMillimes: CANCEL_FEE_MILLIMES, travelFeesMillimes: 0 }
    : {
        at,
        fee,
        feeMillimes: null,
        travelFeesMillimes: fee === "backOfficeDecides" ? FAILED_PICKUP_FEE_MILLIMES : 0,
      };
}
