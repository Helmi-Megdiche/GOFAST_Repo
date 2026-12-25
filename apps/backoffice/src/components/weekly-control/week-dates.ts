import { formatDate, formatDayRange, type Locale } from "@fastgo/i18n";
import { dateOnlyToInstant } from "@/lib/dates";
import { addDays } from "@/lib/weekly-control";

/** The Monday and the Sunday of a week, as "14 décembre 2026", in the reader's language. */
export function weekDates(week: string, locale: Locale): { from: string; to: string } {
  const day = (value: string) => formatDate(dateOnlyToInstant(value), locale, "date");
  return { from: day(week), to: day(addDays(week, 6)) };
}

/** The same week as "14–20 déc. 2026", for the list of weeks: a line with its state must fit a 360 px phone. */
export function weekRange(week: string, locale: Locale): string {
  return formatDayRange(dateOnlyToInstant(week), dateOnlyToInstant(addDays(week, 6)), locale);
}
