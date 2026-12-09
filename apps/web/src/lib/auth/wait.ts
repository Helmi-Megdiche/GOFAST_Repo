/** Seconds after which a wait is told in minutes (N3). */
export const WAIT_IN_MINUTES_FROM_S = 60;

/**
 * How a rate-limit wait is told (N3): in seconds under a minute, else in whole minutes rounded up
 * (896 s is "15 min", never "896 s"). `msLeft` is the time left in milliseconds.
 */
export function waitText(
  msLeft: number,
  t: (key: "wait" | "waitMinutes", values: { seconds: number } | { minutes: number }) => string,
): string {
  const seconds = Math.max(0, Math.ceil(msLeft / 1000));
  if (seconds >= WAIT_IN_MINUTES_FROM_S) {
    return t("waitMinutes", { minutes: Math.ceil(seconds / 60) });
  }
  return t("wait", { seconds });
}
