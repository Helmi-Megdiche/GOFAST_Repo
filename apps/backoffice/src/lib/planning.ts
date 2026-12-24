import type { components } from "@fastgo/contract";
import { formatDate, type Locale } from "@fastgo/i18n";

// LIV-11 (XC5, screen A13): the weekly hours of a driver and the coming days, as the card shows and the dialog edits them.

export type DriverPlanning = components["schemas"]["DriverPlanningForStaff"];
export type WeeklyShift = components["schemas"]["WeeklyShift"];
export type PlanningDay = components["schemas"]["PlanningDay"];

/** 1 is Monday, 7 is Sunday (the contract's `Weekday`). */
export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

/** A Tunis wall time (`HH:MM`) in the shared time format ("09 h 00" in French). */
export const timeOfDay = (time: string, locale: Locale): string =>
  formatDate(`2000-01-01T${time}:00+01:00`, locale, "time");

/** Monday to Sunday: the shift of each weekday, null for a day off. */
export const weekOf = (shifts: readonly WeeklyShift[]) =>
  WEEKDAYS.map((weekday) => ({
    weekday,
    shift: shifts.find((s) => s.weekday === weekday) ?? null,
  }));

/** Of the coming days, those that differ from the week: the driver cannot work, or has a round. */
export const notableDays = (days: readonly PlanningDay[]): PlanningDay[] =>
  days.filter((d) => d.unavailable || d.rounds.length > 0);

/** The weekday (1 to 7) of a calendar date YYYY-MM-DD. */
export const weekdayOf = (date: string): number => new Date(`${date}T12:00:00Z`).getUTCDay() || 7;

export type DayForm = {
  weekday: number;
  works: boolean;
  start: string;
  end: string;
  zones: string[];
};

export const formFromShifts = (shifts: readonly WeeklyShift[]): DayForm[] =>
  weekOf(shifts).map(({ weekday, shift }) => ({
    weekday,
    works: shift !== null,
    start: shift?.start_time ?? "",
    end: shift?.end_time ?? "",
    zones: [...(shift?.zone_ids ?? [])],
  }));

/** The whole week as the PUT takes it: the worked days only. The zones are sorted so that the order of the clicks changes nothing. */
export const shiftsOf = (form: readonly DayForm[]): WeeklyShift[] =>
  form
    .filter((d) => d.works)
    .map((d) => ({
      weekday: d.weekday,
      start_time: d.start,
      end_time: d.end,
      zone_ids: [...d.zones].sort(),
    }));

export type HoursProblem = "missing" | "order" | "zones";
export type HoursProblems = Partial<Record<number, HoursProblem>>;

/** By weekday: a worked day needs both times, and an end after the start (HH:MM compares as text). */
export function hoursProblems(form: readonly DayForm[]): HoursProblems {
  const found: HoursProblems = {};
  for (const d of form) {
    if (!d.works) continue;
    if (!d.start || !d.end) found[d.weekday] = "missing";
    else if (d.end <= d.start) found[d.weekday] = "order";
  }
  return found;
}

/** The `shifts.<n>.zone_ids` / `notADriverZone` refusals, put on the weekday of the shift that was sent at that place. */
export function zoneRefusals(
  fields: readonly { name: string; reason: string }[],
  sent: readonly WeeklyShift[],
): HoursProblems {
  const found: HoursProblems = {};
  for (const { name, reason } of fields) {
    const match = /^shifts\.(\d+)\.zone_ids$/.exec(name);
    const shift = match && reason === "notADriverZone" ? sent[Number(match[1])] : undefined;
    if (shift) found[shift.weekday] = "zones";
  }
  return found;
}
