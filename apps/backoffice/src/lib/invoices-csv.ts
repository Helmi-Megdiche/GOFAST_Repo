import { formatMillimes, type Locale } from "@fastgo/i18n";
import { todayTunis } from "./dates";
import type { InvoiceRow, Settlement } from "./invoice-rows";
import type { ElFatooraStatus } from "./invoices";
import { BOM, csvCell } from "./orders-csv";

// FIN-07 DR25 (RA17): the CSV export of A19, from the same rows as the table. Same file rules as the orders export (BOM, CRLF, formula guard).

export const INVOICE_CSV_COLUMNS = [
  "number",
  "customer",
  "issued",
  "due",
  "daysLate",
  "totalMillimes",
  "total",
  "dueMillimes",
  "dueAmount",
  "settlement",
  "elFatoora",
] as const;

export type InvoiceCsvLabels = {
  locale: Locale;
  headers: Record<(typeof INVOICE_CSV_COLUMNS)[number], string>;
  settlement: (settlement: Settlement) => string;
  elFatoora: (status: ElFatooraStatus) => string;
};

export function invoicesToCsv(rows: readonly InvoiceRow[], labels: InvoiceCsvLabels): string {
  const lines: string[][] = [INVOICE_CSV_COLUMNS.map((c) => labels.headers[c])];
  for (const row of rows) {
    lines.push([
      row.number,
      row.customer ?? "",
      row.issuedOn,
      row.dueOn ?? "",
      row.daysLate === null ? "" : String(row.daysLate),
      String(row.totalMillimes),
      formatMillimes(row.totalMillimes, labels.locale),
      String(row.dueMillimes),
      formatMillimes(row.dueMillimes, labels.locale),
      row.settlement.map(labels.settlement).join(" / "),
      row.elFatoora === null ? "" : labels.elFatoora(row.elFatoora),
    ]);
  }
  return BOM + lines.map((line) => line.map(csvCell).join(",")).join("\r\n");
}

/** `gofast-factures-YYYY-MM-DD.csv`, the date being the Tunis one. */
export const invoicesCsvFileName = (now: Date): string => `gofast-factures-${todayTunis(now)}.csv`;
