import { csvFile } from "@fastgo/domain";
import { saveBlob } from "../save-blob";

/** CSV files the merchant downloads (MER7), written by the one writer of the platform: they hold names and cities from imported files. */
export const toCsv = csvFile;

/** Millimes as dinars with 3 decimals and no grouping, so a spreadsheet reads a number. */
export function csvAmount(millimes: number, locale: string): string {
  const abs = Math.abs(millimes);
  const decimals = String(abs % 1000).padStart(3, "0");
  const sign = millimes < 0 ? "-" : "";
  return `${sign}${Math.trunc(abs / 1000)}${locale === "fr" ? "," : "."}${decimals}`;
}

/** Browser only: saves the text as a file. */
export function downloadCsv(fileName: string, content: string): void {
  void saveBlob(fileName, new Blob([content], { type: "text/csv;charset=utf-8" }));
}
