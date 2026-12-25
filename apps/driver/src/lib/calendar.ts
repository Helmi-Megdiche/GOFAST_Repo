import { formatDate, joinDateParts, type Locale } from "@fastgo/i18n";

/**
 * LIV-11: calendar days and months as the server sends them (`YYYY-MM-DD`, `YYYY-MM`, Africa/Tunis). They are formatted as calendar days
 * (noon UTC, read in UTC), never through the phone's time zone. Arabic keeps Latin digits.
 */
const INTL_LOCALE: Record<Locale, string> = {
  fr: "fr-TN",
  en: "en-GB",
  ar: "ar-TN-u-ca-gregory-nu-latn",
};

const DAY_MS = 86_400_000;
const atNoon = (day: string) => new Date(`${day}T12:00:00Z`);

/** True for a real calendar day written `YYYY-MM-DD`. */
export function isDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = atNoon(value);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

/** As the contract writes a month: 20xx only, so that a typed address never asks one the server cannot read. */
export const isMonth = (value: string) => /^20\d{2}-(0[1-9]|1[0-2])$/.test(value);

/** The Africa/Tunis day of an instant (epoch ms). */
export const tunisDay = (at: number): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tunis" }).format(at);

export const addDays = (day: string, count: number): string =>
  new Date(atNoon(day).getTime() + count * DAY_MS).toISOString().slice(0, 10);

/** 1 for Monday to 7 for Sunday. */
export const weekday = (day: string): number => atNoon(day).getUTCDay() || 7;

/** The months from `last` back to `first`, newest first. */
export function monthsBetween(first: string, last: string): string[] {
  const months: string[] = [];
  let [year, month] = last.split("-").map(Number) as [number, number];
  // A year of history at most (contract); the bound only stops a damaged answer.
  for (let i = 0; i < 24; i += 1) {
    const value = `${year}-${String(month).padStart(2, "0")}`;
    if (value < first) break;
    months.push(value);
    month -= 1;
    if (month === 0) {
      month = 12;
      year -= 1;
    }
  }
  return months;
}

const capitalize = (text: string, locale: Locale) =>
  text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);

const format = (date: Date, locale: Locale, options: Intl.DateTimeFormatOptions) =>
  capitalize(
    joinDateParts(
      new Intl.DateTimeFormat(INTL_LOCALE[locale], { ...options, timeZone: "UTC" }).formatToParts(
        date,
      ),
      locale,
    ),
    locale,
  );

/** "Lundi 2 nov." */
export const formatDay = (day: string, locale: Locale): string =>
  format(atNoon(day), locale, { weekday: "long", day: "numeric", month: "short" });

/** "Novembre 2026", or "Nov. 2026" with `short` (the month list, narrow beside the title). */
export const formatMonth = (month: string, locale: Locale, width: "long" | "short" = "long") =>
  format(atNoon(`${month}-01`), locale, { month: width, year: "numeric" });

/** A Tunis wall time (`HH:MM`) in the shared time format ("09 h 00" in French). */
export const formatTimeOfDay = (time: string, locale: Locale): string =>
  formatDate(`2000-01-01T${time}:00+01:00`, locale, "time");

export const formatPercentText = (percent: number, locale: Locale): string =>
  new Intl.NumberFormat(INTL_LOCALE[locale], { style: "percent" }).format(percent / 100);

/** A note with exactly one decimal ("4,8" in French). Rounding is the caller's (`floorStarsAverage`). */
export const formatOneDecimal = (value: number, locale: Locale): string =>
  new Intl.NumberFormat(INTL_LOCALE[locale], {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(value);
