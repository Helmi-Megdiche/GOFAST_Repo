import { formatDate, formatMillimes, type Locale } from "@fastgo/i18n";
import { dateOnlyToInstant } from "./dates";
import { formatCount } from "./orders-report";

// BO-17 T31: the tables of a report, made from the same rows as the screen. The Excel file and the PDF request are both built from them.

export type ColumnKind = "text" | "count" | "rate" | "money" | "average" | "date";

/**
 * `text` is what the screen writes. `value` is the exact figure for a spreadsheet: a count, millimes, a date (YYYY-MM-DD), or the rounded
 * number of the screen for a rate (in percent) and an average, with `decimals` as the screen writes it. Null for an empty cell.
 */
export type Cell = { text: string; value: number | string | null; decimals?: number };
export type ReportTable = {
  title: string;
  columns: { label: string; kind: ColumnKind }[];
  rows: Cell[][];
};
export type ReportTables = ReportTable[];

export const textCell = (text: string): Cell => ({ text, value: text === "" ? null : text });

export const countCell = (count: number | null, locale: Locale): Cell =>
  count === null ? { text: "", value: null } : { text: formatCount(count, locale), value: count };

export const moneyCell = (millimes: number, locale: Locale): Cell => ({
  text: formatMillimes(millimes, locale),
  value: millimes,
});

/**
 * A percentage or an average already written for the screen: the number is read back from that text, so the file can never round
 * differently. Both stay under 1 000, so there is no grouping mark to mistake for the decimal one.
 */
function shownCell(shown: string | null): Cell {
  if (shown === null) return { text: "–", value: null };
  const digits = shown.replace(/[^0-9.,]/g, "").replace(",", ".");
  return { text: shown, value: Number(digits), decimals: digits.split(".")[1]?.length ?? 0 };
}
export const rateCell = shownCell;
export const averageCell = shownCell;

export const dateCell = (date: string, locale: Locale): Cell => ({
  text: formatDate(dateOnlyToInstant(date), locale),
  value: date,
});

/** The invisible direction marks of Arabic formats, which a printed or typed cell does not need. */
export const withoutMarks = (text: string): string =>
  text.replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "");

export const reportFile = (csvName: string, extension: "xlsx" | "pdf"): string =>
  csvName.replace(/csv$/, extension);
