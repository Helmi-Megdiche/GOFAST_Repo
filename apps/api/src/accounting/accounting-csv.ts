import { csvFile } from "@fastgo/domain";

// INV6 (FIN-09): the CSV of the accountant export, as the contract describes it (paths/accounting-export.yaml). Pure: rows in, text out.
// The file rules (separator, BOM, quoting, formula guard, integer amounts) are those of every CSV of the platform: `csvFile`.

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

export function accountingCsv(kind: AccountingExportKind, records: readonly CsvRecord[]): string {
  const columns: readonly string[] = COLUMNS[kind];
  return csvFile([columns, ...records.map((r) => columns.map((c) => r[c] ?? null))]);
}

/** `gofast-<kind>-<from>-<to>.csv`. */
export const exportFileName = (kind: AccountingExportKind, from: string, to: string): string =>
  `gofast-${kind}-${from}-${to}.csv`;
