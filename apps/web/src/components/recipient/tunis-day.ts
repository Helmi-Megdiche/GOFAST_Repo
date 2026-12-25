import { formatDate } from "@fastgo/i18n";

/** Same Tunis calendar day as `now` (Africa/Tunis, through the shared date helper). */
export const isTunisToday = (iso: string, now: number = Date.now()): boolean =>
  formatDate(iso, "en", "date") === formatDate(now, "en", "date");

/** Tunis day after `now`. */
export const isTunisTomorrow = (iso: string, now: number = Date.now()): boolean =>
  formatDate(iso, "en", "date") === formatDate(now + 86_400_000, "en", "date");

/** A time of today is shown alone, another day with its date. */
export const whenStyle = (iso: string, now: number = Date.now()): "time" | "dateTime" =>
  isTunisToday(iso, now) ? "time" : "dateTime";
