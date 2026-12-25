import { periodOf, recentMonths } from "./orders-page";

/**
 * PRO-09: the days asked of the returns analysis, both included, in Africa/Tunis. Pure: the time is
 * an argument.
 */

/** The `?mois=` of the URL when it is one of the months offered, else null: the last 30 days. */
export function readReturnsMonth(raw: string | null, now: Date): string | null {
  return raw !== null && recentMonths(now).includes(raw) ? raw : null;
}

/** A whole month, cut at today for the current one; null is the last 30 days, today included. */
export function returnsPeriod(month: string | null, now: Date): { from: string; to: string } {
  // `periodOf` widens `from` by a day for the orders list: the days here are Tunis days as they are.
  const today = periodOf(null, now).to;
  if (!month) {
    const first = new Date(Date.parse(`${today}T12:00:00Z`) - 29 * 86_400_000);
    return { from: first.toISOString().slice(0, 10), to: today };
  }
  const end = periodOf(month, now).to;
  return { from: `${month}-01`, to: end < today ? end : today };
}
