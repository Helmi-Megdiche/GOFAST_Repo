/**
 * The countdown of the AL05 alert. It runs to the server's `expires_at`: the phone never counts its own 120 s. A date it cannot
 * read counts as expired (fail closed), so the alert never stays open on a broken value.
 */

/** Whole seconds left, rounded up (so "0:00" shows only at expiry), never below 0. */
export function remainingSeconds(expiresAt: string, nowMs: number): number {
  const end = Date.parse(expiresAt);
  if (Number.isNaN(end)) return 0;
  return Math.max(0, Math.ceil((end - nowMs) / 1000));
}

/** `m:ss`, for example "1:42". A negative or unreadable value shows "0:00". */
export function formatCountdown(seconds: number): string {
  const whole = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** Share of the delay that is left, from 1 (just offered) to 0 (expired). The delay is the one between the two server dates. */
export function countdownFraction(offeredAt: string, expiresAt: string, nowMs: number): number {
  const start = Date.parse(offeredAt);
  const end = Date.parse(expiresAt);
  const total = end - start;
  if (Number.isNaN(total) || total <= 0) return 0;
  return Math.min(1, Math.max(0, (end - nowMs) / total));
}
