/** A calendar date (YYYY-MM-DD) as an instant that is the same day in Africa/Tunis, for the shared date formatter. */
export const dateOnlyToInstant = (date: string): string => `${date}T12:00:00Z`;

/** Today's calendar date (YYYY-MM-DD) in Africa/Tunis: the default and the ceiling of a payment date (never in the future). */
export const todayTunis = (now: Date = new Date()): string =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Tunis",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);

/** A real calendar date (YYYY-MM-DD) as a day number, else null. */
export function dayNumber(date: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return null;
  return parsed.getTime() / 86_400_000;
}
