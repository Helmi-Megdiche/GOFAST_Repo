import { tunisHour } from "./slots";

/** CMD-04, R207: the night, rain and high-demand surcharges, in the order a price names them. */
export const SURCHARGE_CODES = ["night", "rain", "demand"] as const;
export type SurchargeCode = (typeof SURCHARGE_CODES)[number];

/** One surcharge as GOFAST set it. A null is a value GOFAST has not given. The hours are the night's only. */
export type SurchargeValues = {
  active: boolean;
  amountMillimes: number | null;
  ceilingMillimes: number | null;
  /** The night starts at this hour in Africa/Tunis. */
  startHour?: number | null;
  /** The night ends when this hour starts. An end before the start is the next morning; equal hours are no night. */
  endHour?: number | null;
};
export type SurchargeTable = Record<SurchargeCode, SurchargeValues>;

/** One surcharge inside a price. The ceiling is null only while it is a placeholder ([PLAFOND], web example table). */
export type AppliedSurcharge = {
  code: SurchargeCode;
  amountMillimes: number;
  ceilingMillimes: number | null;
};

function isNight(startHour: number, endHour: number, at: number): boolean {
  const hour = tunisHour(at);
  return startHour <= endHour
    ? hour >= startHour && hour < endHour
    : hour >= startHour || hour < endHour;
}

/** The night of the settings, whether it is on or not: no night while an hour is missing. */
function inNightHours({ startHour, endHour }: SurchargeValues, start: string | number): boolean {
  const at = typeof start === "string" ? Date.parse(start) : start;
  return (
    Number.isFinite(at) && startHour != null && endHour != null && isNight(startHour, endHour, at)
  );
}

/**
 * The surcharges of a new price for a pickup slot that starts at `pickupStart` (null: no slot chosen yet): each one that is on
 * and has all its values; the night only when the slot starts in its hours, whatever the time of the quote.
 * The amount never passes the ceiling (R207).
 */
export function appliedSurcharges(
  values: SurchargeTable,
  pickupStart: string | number | null,
): AppliedSurcharge[] {
  return SURCHARGE_CODES.flatMap((code): AppliedSurcharge[] => {
    const { active, amountMillimes, ceilingMillimes } = values[code];
    if (!active || amountMillimes == null || ceilingMillimes == null) return [];
    if (code === "night" && (pickupStart === null || !inNightHours(values.night, pickupStart)))
      return [];
    return [{ code, amountMillimes: Math.min(amountMillimes, ceilingMillimes), ceilingMillimes }];
  });
}

/**
 * The surcharges of an order after an edit. `movedStart` is the new start of the pickup slot, null when it did not move. Rain and
 * demand stay as the order has them. The night follows the slot: added with today's values (when on), removed outside the
 * night hours, and kept at the amount of the order in another night slot.
 */
export function editedSurcharges(
  stored: readonly AppliedSurcharge[],
  values: SurchargeTable,
  movedStart: string | number | null,
): AppliedSurcharge[] {
  if (movedStart === null) return [...stored];
  const others = stored.filter((s) => s.code !== "night");
  if (!inNightHours(values.night, movedStart)) return others;
  const kept = stored.filter((s) => s.code === "night");
  const night =
    kept.length > 0
      ? kept
      : appliedSurcharges(values, movedStart).filter((s) => s.code === "night");
  return [...night, ...others];
}

/** What the surcharges add together to one order. */
export function surchargeTotal(list: readonly { amountMillimes: number }[]): number {
  return list.reduce((total, item) => total + item.amountMillimes, 0);
}
