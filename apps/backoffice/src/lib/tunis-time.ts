import { dayNumber, todayTunis } from "./dates";

// GES-06 (screen A26): the clock of Africa/Tunis. A time is typed and shown in Tunis whatever the zone of the browser, and sent in UTC.

const WALL = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Africa/Tunis",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** The Tunis wall clock of an instant, written as if it were UTC (ms). */
function wallClock(at: number): number {
  const part: Record<string, number> = {};
  for (const { type, value } of WALL.formatToParts(at)) part[type] = Number(value);
  return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!);
}

/** A day (YYYY-MM-DD) and a time (HH:MM) of Tunis as a UTC instant of whole minutes; null when either is not one. */
export function tunisToUtc(day: string, time: string): string | null {
  const clock = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (dayNumber(day) === null || !clock) return null;
  const wall = Date.parse(`${day}T${time}:00Z`);
  // The offset at the guessed instant, then once more at the instant it gives.
  let at = wall - (wallClock(wall) - wall);
  at = wall - (wallClock(at) - at);
  return `${new Date(at).toISOString().slice(0, 16)}:00Z`;
}

/** The Tunis calendar day of an instant. */
export const tunisDay = (instant: string): string => todayTunis(new Date(instant));

/** Hours as whole hours and two-digit minutes: 9150 is 152 and "30". */
export const splitMinutes = (total: number): { hours: string; minutes: string } => ({
  hours: String(Math.floor(total / 60)),
  minutes: String(total % 60).padStart(2, "0"),
});

// ---- Months (YYYY-MM) ---------------------------------------------------------------------------------------------------------------

export function addMonths(month: string, count: number): string {
  const [year, index] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, index - 1 + count, 1)).toISOString().slice(0, 7);
}

/** The month of the address; anything else, a month still to come included, is the current Tunis month. */
export function parseMonth(value: string | null, today: string): string {
  const current = today.slice(0, 7);
  return value && /^(20\d{2})-(0[1-9]|1[0-2])$/.test(value) && value <= current ? value : current;
}

/** The first and last day of a month, both included. */
export const monthBounds = (month: string): { from: string; to: string } => ({
  from: `${month}-01`,
  to: new Date(Date.parse(`${addMonths(month, 1)}-01T00:00:00Z`) - 86_400_000)
    .toISOString()
    .slice(0, 10),
});

/** Before a month, the 365 days in which a clocking left open is looked for (the API reads 366 at most). */
export function openBefore(month: string): { from: string; to: string } {
  const first = Date.parse(`${month}-01T00:00:00Z`);
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  return { from: day(first - 365 * 86_400_000), to: day(first - 86_400_000) };
}

/** The months offered by the picker, newest first: the last `count` to the current one, and the chosen one when it is older. */
export function monthChoices(chosen: string, today: string, count = 36): string[] {
  const current = today.slice(0, 7);
  const months = Array.from({ length: count }, (_, i) => addMonths(current, -i));
  return months.includes(chosen) ? months : [...months, chosen];
}
