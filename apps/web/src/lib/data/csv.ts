/**
 * CSV files the merchant downloads (MER7): UTF-8 with a BOM, semicolons, CRLF, for Excel. A cell
 * that a spreadsheet would run as a formula (= + - @, tab, line feed or carriage return first) is prefixed
 * with an apostrophe, because names and cities come from a file someone else may have written.
 */
const RISKY = /^[=+\-@\t\n\r]/;

function cell(value: string): string {
  const safe = RISKY.test(value) ? `'${value}` : value;
  return /[;"\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function toCsv(rows: readonly (readonly string[])[]): string {
  return `\uFEFF${rows.map((row) => row.map(cell).join(";")).join("\r\n")}\r\n`;
}

/** Millimes as dinars with 3 decimals and no grouping, so a spreadsheet reads a number. */
export function csvAmount(millimes: number, locale: string): string {
  const abs = Math.abs(millimes);
  const decimals = String(abs % 1000).padStart(3, "0");
  const sign = millimes < 0 ? "-" : "";
  return `${sign}${Math.trunc(abs / 1000)}${locale === "fr" ? "," : "."}${decimals}`;
}

/** Browser only: saves the text as a file. */
export function downloadCsv(fileName: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
