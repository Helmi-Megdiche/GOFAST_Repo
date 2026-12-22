import { formatDate, type Locale } from "@fastgo/i18n";
import { dateOnlyToInstant } from "@/lib/dates";

/** A month (YYYY-MM) as "décembre 2026", in the reader's language. */
export const monthName = (month: string, locale: Locale): string =>
  formatDate(dateOnlyToInstant(`${month}-01`), locale, "month");

/** The same, to open a line or an option of a list ("Décembre 2026"). */
export function monthTitle(month: string, locale: Locale): string {
  const name = monthName(month, locale);
  return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
}
