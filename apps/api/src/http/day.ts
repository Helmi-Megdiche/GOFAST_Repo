const DAY = /^(\d{4})-(\d\d)-(\d\d)$/;

/** A `YYYY-MM-DD` day as a count of days since 1970, so a period's length is a subtraction; null when it is not a real day. */
export const dayNumber = (day: string): number | null => {
  const m = DAY.exec(day);
  if (!m) return null;
  const at = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // A day that does not exist (2026-02-30) rolls over: refuse it.
  return new Date(at).toISOString().slice(0, 10) === day ? at / 86_400_000 : null;
};
