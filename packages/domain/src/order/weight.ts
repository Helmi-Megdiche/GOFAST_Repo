import {
  WEIGHT_TOLERANCE_FLAT_G,
  WEIGHT_TOLERANCE_FLAT_UP_TO_G,
  WEIGHT_TOLERANCE_PERCENT,
} from "./constants";
import type { ParcelStatus } from "../states";

/** BO-08 (R208): the states of a parcel GOFAST holds and has not delivered, so it can be weighed. */
export const WEIGHABLE_PARCEL_STATES: readonly ParcelStatus[] = Object.freeze([
  "taken",
  "at_depot",
  "delivery_failed",
]);

/** Gap tolerated for a declared weight (R208): a flat amount up to the limit, a percentage above. Integer grams. */
export function weightToleranceG(declaredG: number): number {
  if (declaredG <= WEIGHT_TOLERANCE_FLAT_UP_TO_G) return WEIGHT_TOLERANCE_FLAT_G;
  return Math.floor((declaredG * WEIGHT_TOLERANCE_PERCENT) / 100);
}

/** True when the measured weight is above the declared weight plus the tolerance (R208): the client is warned before the invoice. */
export function exceedsWeightTolerance(declaredG: number, measuredG: number | null): boolean {
  return measuredG != null && measuredG > declaredG + weightToleranceG(declaredG);
}

/** Grams as kilograms for display, up to 3 decimals, in the locale's number format ("1,5" in fr, "1.5" in en). Display only. */
export function formatKg(grams: number, locale: string): string {
  return new Intl.NumberFormat(
    locale === "ar" ? "ar-TN-u-nu-latn" : locale === "fr" ? "fr-TN" : "en-GB",
    {
      maximumFractionDigits: 3,
    },
  ).format(grams / 1000);
}

/** R208 (RA9): the weight a parcel is priced at, the measured one only when it is above the tolerance. */
export function effectiveWeightG(declaredG: number, measuredG: number | null): number {
  return exceedsWeightTolerance(declaredG, measuredG) ? measuredG! : declaredG;
}

/** R208 (RA9): the states in which a parcel can still leave for its delivery, so its price can still wait for an answer. */
export const PRICE_HOLDING_PARCEL_STATES: readonly ParcelStatus[] = Object.freeze([
  "taken",
  "at_depot",
  "delivery_failed",
  "in_transit",
]);

/**
 * R208 (RA9): the weight each parcel is priced at after a weighing, and the parcels the merchant is asked about. `coveredG` is the weight the
 * price in force already covers (accepted, or corrected down since). A parcel that no longer leaves (handed over, going back, lost) keeps what
 * the price covers: a refused weight never comes back through another parcel. A parcel whose weight is already covered is not asked again.
 */
export function weightsToPrice(
  parcels: readonly {
    id: string;
    status: ParcelStatus;
    declaredG: number;
    measuredG: number | null;
    coveredG: number | null;
  }[],
): { weightsG: number[]; askedIds: string[] } {
  const priced = parcels.map((p) =>
    PRICE_HOLDING_PARCEL_STATES.includes(p.status)
      ? effectiveWeightG(p.declaredG, p.measuredG)
      : (p.coveredG ?? p.declaredG),
  );
  return {
    weightsG: priced,
    askedIds: parcels
      .filter((p, i) => priced[i]! > (p.coveredG ?? p.declaredG))
      .map((p) => p.id),
  };
}

type AmountOfLine = { kind: string; millimes: number | null };

/**
 * R208 (RA9): the base price (the order's before the first reweigh) with its `weight` line replaced, every other line as it was. Null when
 * either weight line is missing or has no amount: there is no price. A heavier parcel never costs less than the base: a per kilogram price
 * lowered since the order was made leaves the base price.
 */
export function priceWithWeightLine<L extends AmountOfLine>(
  base: { totalMillimes: number; lines: L[] },
  weight: L | undefined,
): { totalMillimes: number; lines: L[] } | null {
  const old = base.lines.find((l) => l.kind === "weight");
  if (old?.millimes == null || weight?.millimes == null) return null;
  if (weight.millimes <= old.millimes) return base;
  return {
    totalMillimes: base.totalMillimes - old.millimes + weight.millimes,
    lines: base.lines.map((l) => (l === old ? weight : l)),
  };
}
