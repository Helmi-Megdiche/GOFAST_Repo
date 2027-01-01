import type { Locale } from "../locales";

/** Time is stored in UTC and shown in Africa/Tunis (CLAUDE.md). */
export const DISPLAY_TIME_ZONE = "Africa/Tunis";

// Tunisian conventions. Arabic uses Latin digits and the Gregorian calendar.
const INTL_LOCALE: Record<Locale, string> = {
  fr: "fr-TN",
  en: "en-GB",
  ar: "ar-TN-u-ca-gregory-nu-latn",
};

/** Non-breaking space: "14 h 20" never wraps inside the time. */
const NBSP = "\u00a0";

export type DateStyle =
  | "date"
  | "mediumDate"
  | "shortDate"
  | "numericDate"
  | "weekdayDate"
  | "time"
  | "dateTime"
  | "month"
  | "mediumMonth";

const OPTIONS: Record<DateStyle, Intl.DateTimeFormatOptions> = {
  date: { day: "numeric", month: "long", year: "numeric" },
  mediumDate: { day: "numeric", month: "short", year: "numeric" },
  /** "4 nov.": a day of this year, in a narrow row. */
  shortDate: { day: "numeric", month: "short" },
  /** "30/09/2026": a day with its year, where "30 sept. 2026" is too wide. */
  numericDate: { day: "2-digit", month: "2-digit", year: "numeric" },
  /** "mercredi 4 novembre": a day of the coming weeks. */
  weekdayDate: { weekday: "long", day: "numeric", month: "long" },
  month: { month: "long", year: "numeric" },
  mediumMonth: { month: "short", year: "numeric" },
  time: { hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
  dateTime: {
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  },
};

/** The pieces of a formatted date as one text. French writes the first of the month "1er" (mockup A25, "le 1er oct."). */
export function joinDateParts(
  parts: readonly { type: string; value: string }[],
  locale: Locale,
): string {
  return parts
    .map(({ type, value }) => (locale === "fr" && type === "day" && value === "1" ? "1er" : value))
    .join("");
}

/** Format a UTC instant (Date, ISO string or epoch ms) in Africa/Tunis. */
export function formatDate(
  value: Date | string | number,
  locale: Locale,
  style: DateStyle = "date",
): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new RangeError(`Invalid date: ${String(value)}`);
  }
  const parts = new Intl.DateTimeFormat(INTL_LOCALE[locale], {
    ...OPTIONS[style],
    timeZone: DISPLAY_TIME_ZONE,
  }).formatToParts(date);
  const text = joinDateParts(parts, locale);
  // Arabic puts a right-to-left mark before each "/", which would turn the figures round: they stay left-to-right.
  if (style === "numericDate") return text.replace(/\u200f/g, "");
  // French writes the time "14 h 20" (mockup). en and ar keep "14:20".
  return locale === "fr" ? text.replace(/(\d{2}):(\d{2})/, `$1${NBSP}h${NBSP}$2`) : text;
}

/** A month as the API gives it (`YYYY-MM`), written out: "décembre 2026". The middle of the month, so no time zone moves it to another one. */
export function formatMonth(month: string, locale: Locale): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  return formatDate(Date.UTC(year, number - 1, 15, 12), locale, "month");
}

/** Two days on one short line: "14–20 déc. 2026", "30 nov.–6 déc. 2026". For a narrow place such as a list on a phone. */
export function formatDayRange(from: Date | string, to: Date | string, locale: Locale): string {
  return (
    joinDateParts(
      new Intl.DateTimeFormat(INTL_LOCALE[locale], {
        ...OPTIONS.mediumDate,
        timeZone: DISPLAY_TIME_ZONE,
      }).formatRangeToParts(new Date(from), new Date(to)),
      locale,
    )
      // The spaces around the dash change with the ICU version of the browser and of Node.
      .replace(/\s*[–-]\s*/, "–")
  );
}

/** A piece of a formatted date, and whether it is read left-to-right whatever the language. */
export type DatePart = { text: string; ltr: boolean };

/**
 * The formatted date as pieces for display (S3). A time ("14:20") and a date in figures
 * ("30/09/2026") are always left-to-right. In
 * Arabic the rest (day, month name, year, the word between date and time) is not: it reads in
 * Arabic order, so the day comes before the month and the date before the time. fr and en are
 * left-to-right text, so they stay one piece.
 */
export function formatDateParts(
  value: Date | string | number,
  locale: Locale,
  style: DateStyle = "date",
): DatePart[] {
  const text = formatDate(value, locale, style);
  if (locale !== "ar" || style === "numericDate") return [{ text, ltr: true }];
  return text
    .split(/(\d{2}:\d{2})/)
    .filter((piece) => piece !== "")
    .map((piece) => ({ text: piece, ltr: /^\d{2}:\d{2}$/.test(piece) }));
}
