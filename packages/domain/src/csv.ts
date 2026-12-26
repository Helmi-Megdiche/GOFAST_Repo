/**
 * The one writer of every CSV the platform makes. PROVISIONAL (the cahier is silent): the file must open in columns in French Excel, so
 * `;` separates, a UTF-8 BOM makes Arabic and accents read right, and every row ends with CRLF, the last one too.
 */

export const CSV_BOM = "\uFEFF";

/** A spreadsheet runs a cell that starts like this as a formula; spaces before the sign do not stop every one of them. */
const FORMULA_START = /^(?:\s*[=+\-@]|[\t\r\n])/;
/** A spreadsheet set to another separator cuts a cell at these: what follows must not start a formula either. */
const FORMULA_INSIDE = /([;,\t\r\n][\s"]*)(?=[=+\-@])/g;

/** One text field: guarded against formulas, then quoted when it holds `;`, a quote, a tab, CR or LF (inner quotes doubled). */
export function csvCell(value: string): string {
  const inside = value.replace(FORMULA_INSIDE, "$1'");
  const safe = FORMULA_START.test(value) ? `'${inside}` : inside;
  return /[;"\t\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** A number is an integer (money is never a float) and is written as it is, so -5000 stays a number; null is an empty cell. */
function field(value: string | number | null): string {
  if (value === null) return "";
  if (typeof value === "string") return csvCell(value);
  if (!Number.isSafeInteger(value)) throw new Error("csv: a number is not an integer");
  return String(value);
}

export function csvFile(rows: readonly (readonly (string | number | null)[])[]): string {
  return CSV_BOM + rows.map((row) => `${row.map(field).join(";")}\r\n`).join("");
}
