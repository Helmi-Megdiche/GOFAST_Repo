// INV6 (FIN-09): the CSV of the accountant export, as the contract describes it (paths/accounting-export.yaml). Pure: rows in, text out.
// RFC 4180 quoting, CRLF, a UTF-8 BOM, and a guard against formulas (a cell that starts with = + - @ tab or CR gets a leading apostrophe),
// the same rules as the back office's orders file (BO-03).

export type AccountingExportKind = "invoices" | "creditNotes" | "payments" | "refunds";

/** The columns of each kind, in the order of the file. The names are stable identifiers for the accountant's software (PROVISIONAL, INV6). */
export const COLUMNS = {
  invoices: [
    "number",
    "issued_on",
    "buyer_name",
    "buyer_tax_number",
    "net_millimes",
    "vat_millimes",
    "stamp_millimes",
    "total_millimes",
    "due_millimes",
    "status",
    "el_fatoora_status",
    "ttn_reference",
  ],
  creditNotes: ["number", "issued_on", "invoice_number", "buyer_name", "total_millimes", "reason"],
  payments: [
    "paid_on",
    "invoice_number",
    "buyer_name",
    "method",
    "reference",
    "source",
    "amount_millimes",
    "status",
    "canceled_on",
    "cancel_reason",
  ],
  refunds: [
    "refunded_on",
    "credit_note_number",
    "invoice_number",
    "buyer_name",
    "method",
    "reference",
    "amount_millimes",
  ],
} as const satisfies Record<AccountingExportKind, readonly string[]>;

/** One record: a value per column; null is a value not known yet (an empty cell). Amounts are integer millimes. */
export type CsvRecord = Record<string, string | number | null>;

const BOM = "\uFEFF";
const FORMULA_START = /^[=+\-@\t\r]/;
/** A spreadsheet set to `;` (French Excel) cuts a cell there, and at a line break: what follows must not start a formula either. */
const FORMULA_INSIDE = /([;\t\r\n][\s"]*)(?=[=+\-@])/g;

/** One field: guarded against formulas, then quoted when it holds a comma, a quote, CR or LF (inner quotes doubled). */
export function csvCell(value: string): string {
  const inside = value.replace(FORMULA_INSIDE, "$1'");
  const safe = FORMULA_START.test(value) ? `'${inside}` : inside;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

const text = (v: string | number | null | undefined): string => {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") {
    // Money is an integer number of millimes, never a float.
    if (!Number.isSafeInteger(v)) throw new Error("accounting export: an amount is not an integer");
    return String(v);
  }
  return v;
};

export function accountingCsv(kind: AccountingExportKind, records: readonly CsvRecord[]): string {
  const columns: readonly string[] = COLUMNS[kind];
  const rows = [columns.map(csvCell).join(",")];
  for (const r of records) rows.push(columns.map((c) => csvCell(text(r[c]))).join(","));
  return BOM + rows.join("\r\n") + "\r\n";
}

/** `gofast-<kind>-<from>-<to>.csv`. */
export const exportFileName = (kind: AccountingExportKind, from: string, to: string): string =>
  `gofast-${kind}-${from}-${to}.csv`;
