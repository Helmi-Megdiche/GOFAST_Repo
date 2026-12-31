/**
 * The one writer of every CSV the platform makes. PROVISIONAL (the cahier is silent): the file must open in columns in French Excel, so
 * `;` separates, a UTF-8 BOM makes Arabic and accents read right, and every row ends with CRLF, the last one too.
 */

export const CSV_BOM = "\uFEFF";

/** A spreadsheet runs a cell that starts like this as a formula; spaces before the sign do not stop every one of them. */
const FORMULA_START = /^(?:\s*[=+\-@]|[\t\r\n])/;
/** A spreadsheet set to another separator cuts a cell at these, then may skip spaces, quotes and what shows nothing (SEC8). */
const CELL_CUT = /[;,\t\r\n][\s"\p{Default_Ignorable_Code_Point}]*/gu;

/**
 * SEC8: some spreadsheets read the full-width and other compatibility forms of a sign as the sign, and may read over the characters that
 * show nothing (zero-width, direction controls). Only for the test, never what is written.
 */
const plain = (text: string): string =>
  text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "");

/** One text field: guarded against formulas, then quoted when it holds `;`, a quote, a tab, CR or LF (inner quotes doubled). */
export function csvCell(value: string): string {
  // What follows a cut must not start a formula either. GH-682: the sign is looked up after the match and not in the expression, so a long
  // run of line breaks is read once (and no lookbehind: Safari before 16.4 cannot load a script that has one).
  const inside = value.replace(CELL_CUT, (cut, at: number) =>
    /^[=+\-@]/.test(plain(value.charAt(at + cut.length))) ? `${cut}'` : cut,
  );
  const safe = FORMULA_START.test(plain(value)) ? `'${inside}` : inside;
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
