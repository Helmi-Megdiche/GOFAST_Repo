import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import type { CsvRecord } from "./accounting-csv.ts";
import type { AccountingPort, ExportQuery } from "./accounting.service.ts";

type Raw = Record<string, unknown>;

/** An instant in the period: from the start of `from` to the end of `to`, days in Africa/Tunis. */
const instantIn = (column: SQL, q: ExportQuery): SQL =>
  sql`(${column} >= (${q.from}::date)::timestamp at time zone 'Africa/Tunis'
       and ${column} < ((${q.to}::date + 1)::timestamp at time zone 'Africa/Tunis'))`;
/** A day column (already a day in Africa/Tunis) in the period. */
const dayIn = (column: SQL, q: ExportQuery): SQL =>
  sql`(${column} between ${q.from}::date and ${q.to}::date)`;
const tunisDay = (column: SQL): SQL =>
  sql`to_char(${column} at time zone 'Africa/Tunis', 'YYYY-MM-DD')`;

const QUERIES: Record<ExportQuery["kind"], (q: ExportQuery) => SQL> = {
  // Every invoice issued in the period. VAT and stamp are the invoice's, copied (null until the accountant answers). `sending` reads `queued`.
  invoices: (q) => sql`
    select i.number, ${tunisDay(sql`i.issued_at`)} as issued_on, i.buyer_name, i.buyer_tax_number, i.net_millimes, i.vat_millimes,
           i.stamp_millimes, i.total_millimes, i.due_millimes, i.status,
           case when t.status is null or t.status = 'sending' then 'queued' else t.status end as el_fatoora_status, t.ttn_reference
      from gestion.invoices i left join gestion.ttn_submissions t on t.invoice_id = i.id
     where ${instantIn(sql`i.issued_at`, q)}
     order by i.issued_at, i.number`,
  // Issued credit notes only: a proposal or an approval has no number and is not an accounting document (R603, R803).
  creditNotes: (q) => sql`
    select c.number, ${tunisDay(sql`c.issued_at`)} as issued_on, i.number as invoice_number, i.buyer_name, c.total_millimes, c.reason
      from gestion.credit_notes c join gestion.invoices i on i.id = c.invoice_id
     where c.status = 'issued' and ${instantIn(sql`c.issued_at`, q)}
     order by c.issued_at, c.number`,
  // By the day booked (XA10: `accounting_on` when the day paid was in a closed month, as the closing's entries), and a canceled payment also by the day of its cancel, so the reversal reaches the file of its own period (R608).
  payments: (q) => sql`
    select to_char(p.paid_on, 'YYYY-MM-DD') as paid_on, i.number as invoice_number, i.buyer_name, p.method, p.reference, p.source,
           p.amount_millimes, case when p.canceled_at is null then 'valid' else 'canceled' end as status,
           ${tunisDay(sql`p.canceled_at`)} as canceled_on, p.cancel_reason
      from gestion.payments p join gestion.invoices i on i.id = p.invoice_id
     where ${dayIn(sql`coalesce(p.accounting_on, p.paid_on)`, q)} or (p.canceled_at is not null and ${instantIn(sql`p.canceled_at`, q)})
     order by coalesce(p.accounting_on, p.paid_on), p.entered_at, p.id`,
  refunds: (q) => sql`
    select to_char(r.refunded_on, 'YYYY-MM-DD') as refunded_on, c.number as credit_note_number, i.number as invoice_number, i.buyer_name,
           r.method, r.reference, r.amount_millimes
      from gestion.refunds r join gestion.credit_notes c on c.id = r.credit_note_id join gestion.invoices i on i.id = r.invoice_id
     where ${dayIn(sql`r.refunded_on`, q)}
     order by r.refunded_on, r.entered_at, r.id`,
};

const MONEY = /_millimes$/;

/** INV6: one read under the actor (RLS: the accountant reads invoices, credit notes, payments and refunds), one statement so one snapshot. */
export class AccountingRepo implements AccountingPort {
  constructor(private readonly db: Db) {}

  async records(actor: Actor, q: ExportQuery): Promise<CsvRecord[]> {
    return this.db.withActor(actor, async (tx) => {
      const rows = (await tx.execute(QUERIES[q.kind](q))).rows as Raw[];
      return rows.map((r) =>
        Object.fromEntries(
          Object.entries(r).map(([k, v]) => [
            k,
            v === null || v === undefined ? null : MONEY.test(k) ? Number(v) : String(v),
          ]),
        ),
      );
    });
  }
}
