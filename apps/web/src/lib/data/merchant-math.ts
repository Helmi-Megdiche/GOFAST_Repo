/**
 * The few sums of the merchant screens (MER7, P01, P04, P05). Pure: integers in, integers out.
 * Amounts stay integer millimes (CLAUDE.md).
 */

/** Delivered / (delivered + returned) as a whole percent; null when there is nothing to rate yet. */
export function deliveryRate(results: { delivered: number; returned: number }): number | null {
  const total = results.delivered + results.returned;
  return total === 0 ? null : Math.round((results.delivered * 100) / total);
}

/** Returned / (delivered + returned) as a whole percent (PRO-09); null when there is nothing to rate. */
export function returnRate(results: { delivered: number; returned: number }): number | null {
  const total = results.delivered + results.returned;
  return total === 0 ? null : Math.round((results.returned * 100) / total);
}

/**
 * PRO-09: each reason as a whole percent of ALL the returns, then the parcels sent back with no
 * failed delivery (`reason_code` null) when there are any.
 */
export function returnShares<T extends { count: number }>(
  reasons: readonly T[],
  withoutReason: number,
  returned: number,
): { reason: T | null; count: number; percent: number }[] {
  if (returned <= 0) return [];
  const rows: { reason: T | null; count: number }[] = reasons.map((reason) => ({
    reason,
    count: reason.count,
  }));
  if (withoutReason > 0) rows.push({ reason: null, count: withoutReason });
  return rows.map((row) => ({ ...row, percent: Math.round((row.count * 100) / returned) }));
}

/** Each reason as a whole percent of the sum of the reasons given (not of `returned`). */
export function reasonShares<T extends { count: number }>(
  reasons: readonly T[],
): (T & { percent: number })[] {
  const total = reasons.reduce((sum, reason) => sum + reason.count, 0);
  return total === 0
    ? []
    : reasons.map((reason) => ({ ...reason, percent: Math.round((reason.count * 100) / total) }));
}

/**
 * The scale of the daily bar chart: `top` is an even, round number at or above the best day, and
 * `best` the index of the first best day (null when no day has a delivery).
 */
export function chartScale(values: readonly number[]): { top: number; best: number | null } {
  const max = Math.max(0, ...values);
  if (max === 0) return { top: 2, best: null };
  const half = max / 2;
  const unit = 10 ** Math.floor(Math.log10(half));
  const step = [1, 2, 3, 4, 5, 10].map((n) => n * unit).find((n) => n >= half) ?? 10 * unit;
  return { top: Math.max(2, Math.ceil(step) * 2), best: values.indexOf(max) };
}

/** How much of the limit is used, 0 to 100, for a progress bar. Null without a limit. */
export function usedPercent(outstanding: number, limit: number | null): number | null {
  if (limit === null) return null;
  if (limit <= 0) return outstanding > 0 ? 100 : 0;
  return Math.min(100, Math.max(0, Math.round((outstanding * 100) / limit)));
}

/** A YYYY-MM-DD (or YYYY-MM) of the API as an instant that reads the same day in Africa/Tunis. */
export function dayInstant(value: string): string {
  return `${value.length === 7 ? `${value}-15` : value}T12:00:00Z`;
}
