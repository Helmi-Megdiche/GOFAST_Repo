import { csvFile } from "@fastgo/domain";
import { FILE_PREFIX } from "./file-name";

// BO-17 T31: the frame of the CSV files of A29. One tidy row per line, each starting with the period of the report.

type Period = { from: string; to: string };

/** The invisible direction marks of an Arabic percentage: a spreadsheet would read the cell as text. */
export const plainRate = (rate: string | null): string =>
  (rate ?? "").replace(/[\u061C\u200E\u200F]/g, "");

export function tidyCsv(report: Period, headers: string[], lines: string[][]): string {
  const rows = [headers, ...lines.map((line) => [report.from, report.to, ...line])];
  return csvFile(rows);
}

export const csvFileName = (kind: string, { from, to }: Period): string =>
  `${FILE_PREFIX}-rapport-${kind}-${from}-${to}.csv`;
