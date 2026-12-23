import { dayNumber, todayTunis } from "./dates";
import type { ElFatooraStatus, InvoiceSummary } from "./invoices";
import type { InvoiceStatus } from "./invoices-filters";

// FIN-03 FIN-07 DR25 (RA17): what one invoice of A19 shows. The table and the CSV both read these values, so they cannot differ. A field the
// API does not send stays null: nothing is guessed (in particular, "late" is what `overdue` says, never worked out from the due date).

export type Settlement = InvoiceStatus | "late";

export type InvoiceRow = {
  id: string;
  number: string;
  customer: string | null;
  issuedAt: string;
  /** The issue day in Africa/Tunis (YYYY-MM-DD). */
  issuedOn: string;
  dueOn: string | null;
  /** Days past `due_on`, on a late invoice only. */
  daysLate: number | null;
  totalMillimes: number;
  dueMillimes: number;
  /** The badges of the "Règlement" column, in order. */
  settlement: Settlement[];
  late: boolean;
  elFatoora: ElFatooraStatus | null;
};

/** "Late" takes the place of "To pay"; a partly paid invoice shows both. */
export function settlementOf(status: InvoiceStatus, overdue: boolean | undefined): Settlement[] {
  if (!overdue) return [status];
  return status === "unpaid" ? ["late"] : [status, "late"];
}

/** `today` is the Tunis calendar date (YYYY-MM-DD). */
export function invoiceRow(invoice: InvoiceSummary, today: string): InvoiceRow {
  const late = invoice.overdue === true;
  const dueOn = invoice.due_on ?? null;
  const from = dueOn === null ? null : dayNumber(dueOn);
  const to = dayNumber(today);
  const days = late && from !== null && to !== null ? to - from : 0;
  return {
    id: invoice.id,
    number: invoice.number,
    customer: invoice.customer_name ?? null,
    issuedAt: invoice.issued_at,
    issuedOn: todayTunis(new Date(invoice.issued_at)),
    dueOn,
    daysLate: days > 0 ? days : null,
    totalMillimes: invoice.total_millimes,
    dueMillimes: invoice.due_millimes,
    settlement: settlementOf(invoice.status, invoice.overdue),
    late,
    elFatoora: invoice.el_fatoora_status ?? null,
  };
}
