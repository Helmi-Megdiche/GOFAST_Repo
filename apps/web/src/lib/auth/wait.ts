/** Seconds after which a wait is told in minutes (N3). */
export const WAIT_IN_MINUTES_FROM_S = 60;
/** Seconds from which a wait is told in hours: the day's limits of codes (#732, #733). */
export const WAIT_IN_HOURS_FROM_S = 2 * 3600;

/**
 * How a rate-limit wait is told (N3): in seconds under a minute, else in whole minutes rounded up
 * (896 s is "15 min", never "896 s"), and from two hours in whole hours rounded up. `msLeft` is the time left in milliseconds.
 */
export function waitText(
  msLeft: number,
  t: (
    key: "wait" | "waitMinutes" | "waitHours",
    values: { seconds: number } | { minutes: number } | { hours: number },
  ) => string,
): string {
  const seconds = Math.max(0, Math.ceil(msLeft / 1000));
  if (seconds >= WAIT_IN_HOURS_FROM_S) {
    return t("waitHours", { hours: Math.ceil(seconds / 3600) });
  }
  if (seconds >= WAIT_IN_MINUTES_FROM_S) {
    return t("waitMinutes", { minutes: Math.ceil(seconds / 60) });
  }
  return t("wait", { seconds });
}
