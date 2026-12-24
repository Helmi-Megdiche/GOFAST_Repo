import { formatDate, type Locale } from "@fastgo/i18n";

/**
 * The cut-off time of an offer ("HH:MM", Africa/Tunis) in the language's way of writing a time.
 * The date only carries it through the formatter: Tunisia is at +01:00 all year.
 */
export function cutoffText(time: string, locale: Locale): string {
  return formatDate(`2026-01-15T${time}:00+01:00`, locale, "time");
}
