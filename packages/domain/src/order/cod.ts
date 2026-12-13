import type { PaymentCode } from "./payment";

/** Why a COD request is refused (GH-187): the field is always `parcel.cod_millimes`. */
export type CodProblem = "length" | "codMerchantOnly" | "codAboveCeiling";

/** The COD of each parcel, in the order of the parcels: omitted means 0 (no COD) on every parcel. */
export function codAmountsOf(
  codMillimes: readonly number[] | undefined,
  parcelCount: number,
): number[] {
  return codMillimes ? [...codMillimes] : Array.from({ length: parcelCount }, () => 0);
}

/**
 * The cash the driver collects on the order: the COD total, plus the order's price when it is paid in cash.
 * Helmi's rule of 11 Dec (plan OK of #187): count all the cash of the order, so `cashPickup` (collected at pickup) and
 * `cashDelivery` (collected at delivery) both add the price; `account` adds nothing.
 */
export function cashCollectedMillimes(
  codMillimes: readonly number[],
  paymentMode: PaymentCode,
  orderTotalMillimes: number,
): number {
  const cod = codMillimes.reduce((sum, a) => sum + a, 0);
  return paymentMode === "cashDelivery" || paymentMode === "cashPickup"
    ? cod + orderTotalMillimes
    : cod;
}

/**
 * GH-187 (PRO-04): null when the COD of an order may be stored, else the reason. In this order: an array that is not one
 * amount per parcel (400), an amount above 0 from an account that is not a merchant (422), the cash of the order above the
 * B2B ceiling (422). The ceiling refusal is a team decision (#189). `ceilingMillimes` is the admin setting
 * `core.pricing_settings.cash_ceiling_b2b_millimes` (0023), read by the caller; it has no default here, so the setting is never skipped.
 */
export function codProblem(
  input: {
    codMillimes: readonly number[] | undefined;
    parcelCount: number;
    merchant: boolean;
    paymentMode: PaymentCode;
    orderTotalMillimes: number;
  },
  ceilingMillimes: number,
): CodProblem | null {
  const { codMillimes, parcelCount } = input;
  if (codMillimes === undefined) return null;
  if (codMillimes.length !== parcelCount) return "length";
  if (codMillimes.every((a) => a === 0)) return null;
  if (!input.merchant) return "codMerchantOnly";
  if (
    cashCollectedMillimes(codMillimes, input.paymentMode, input.orderTotalMillimes) >
    ceilingMillimes
  )
    return "codAboveCeiling";
  return null;
}
