import { csvFile } from "@fastgo/domain";
import { formatMillimes, type Locale } from "@fastgo/i18n";
import { todayTunis } from "./dates";
import type { InvoiceRow, Settlement } from "./invoice-rows";
import type { ElFatooraStatus } from "./invoices";
import { FILE_PREFIX } from "./file-name";

// FIN-07 DR25 (RA17): the CSV export of A19, from the same rows as the table. The file rules are those of packages/domain `csvFile`.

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
  const lines: (string | number | null)[][] = [INVOICE_CSV_COLUMNS.map((c) => labels.headers[c])];
  for (const row of rows) {
    lines.push([
      row.number,
      row.customer ?? "",
      row.issuedOn,
      row.dueOn ?? "",
      row.daysLate,
      row.totalMillimes,
      formatMillimes(row.totalMillimes, labels.locale),
      row.dueMillimes,
      formatMillimes(row.dueMillimes, labels.locale),
      row.settlement.map(labels.settlement).join(" / "),
      row.elFatoora === null ? "" : labels.elFatoora(row.elFatoora),
    ]);
  }
  return csvFile(lines);
}

/** `apex-delivery-factures-YYYY-MM-DD.csv`, the date being the Tunis one. */
export const invoicesCsvFileName = (now: Date): string =>
  `${FILE_PREFIX}-factures-${todayTunis(now)}.csv`;
