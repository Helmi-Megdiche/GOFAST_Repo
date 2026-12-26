import type { ParcelStatus } from "../states";

/** BO-08 (R208): the states of a parcel GOFAST holds and has not delivered, so it can be weighed. */
export const WEIGHABLE_PARCEL_STATES: readonly ParcelStatus[] = Object.freeze([
  "taken",
  "at_depot",
  "delivery_failed",
]);

/** R208: the rule an order keeps from its creation (settings `weight_tolerance_*`). */
export type WeightToleranceRule = { flatG: number; flatUpToG: number; percent: number };

/** Gap tolerated for a declared weight (R208): a flat amount up to the limit, a percentage above. Integer grams. */
export function weightToleranceG(declaredG: number, rule: WeightToleranceRule): number {
  if (declaredG <= rule.flatUpToG) return rule.flatG;
  return Math.floor((declaredG * rule.percent) / 100);
}

/** True when the measured weight is above the declared weight plus the tolerance (R208): the client is warned before the invoice. */
export function exceedsWeightTolerance(
  declaredG: number,
  measuredG: number | null,
  toleranceG: number,
): boolean {
  return measuredG != null && measuredG > declaredG + toleranceG;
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
export function effectiveWeightG(
  declaredG: number,
  measuredG: number | null,
  toleranceG: number,
): number {
  return exceedsWeightTolerance(declaredG, measuredG, toleranceG) ? measuredG! : declaredG;
}
