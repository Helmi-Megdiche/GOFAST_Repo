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

/**
 * The surcharges of a price made at `at`: each one that is on, has all its values and, for the night, is in its hours.
 * The amount never passes the ceiling (R207).
 */
export function appliedSurcharges(values: SurchargeTable, at: number): AppliedSurcharge[] {
  return SURCHARGE_CODES.flatMap((code): AppliedSurcharge[] => {
    const { active, amountMillimes, ceilingMillimes, startHour, endHour } = values[code];
    if (!active || amountMillimes == null || ceilingMillimes == null) return [];
    if (
      code === "night" &&
      (startHour == null || endHour == null || !isNight(startHour, endHour, at))
    )
      return [];
    return [{ code, amountMillimes: Math.min(amountMillimes, ceilingMillimes), ceilingMillimes }];
  });
}

/** What the surcharges add together to one order. */
export function surchargeTotal(list: readonly { amountMillimes: number }[]): number {
  return list.reduce((total, item) => total + item.amountMillimes, 0);
}
