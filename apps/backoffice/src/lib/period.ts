import { dayNumber } from "./dates";

// The period of an export or a report: two calendar days (Africa/Tunis), both included. Checked before any call; the API checks again.

export type PeriodProblem = "badDate" | "order" | "tooLong";
export type PeriodFault = { field: "from" | "to"; problem: PeriodProblem };

/** PROVISIONAL, mirrors the API cap. Days of the period, both ends counted. */
export const PERIOD_MAX_DAYS = 366;

export function periodFault(from: string, to: string): PeriodFault | null {
  const first = dayNumber(from);
  const last = dayNumber(to);
  if (first === null) return { field: "from", problem: "badDate" };
  if (last === null) return { field: "to", problem: "badDate" };
  if (last < first) return { field: "to", problem: "order" };
  return last - first + 1 > PERIOD_MAX_DAYS ? { field: "to", problem: "tooLong" } : null;
}

/** The 1st of the month to today; `today` is a Tunis calendar date. */
export const currentMonthPeriod = (today: string): { from: string; to: string } => ({
  from: `${today.slice(0, 8)}01`,
  to: today,
});
