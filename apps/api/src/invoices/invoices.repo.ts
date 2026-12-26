import { isStorableTimestamp } from "@fastgo/domain";
import { sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import type {
  InvoiceDetailOut,
  InvoiceListOut,
  InvoiceListQuery,
  InvoicesPort,
  InvoiceSummaryOut,
  InvoiceTotalsFigures,
} from "./invoices.service.ts";
import { TIMED_CURSOR } from "../http/cursor.ts";

type Raw = Record<string, unknown>;

/**
 * The caller's invoices, written in the query as well as in the RLS: all for staff (the RLS lets only the finance roles through), the company's
 * for a merchant, the account's own for an individual.
 */
const scope = (actor: Actor): SQL =>
  actor.role === "merchant"
    ? sql`i.company_id = ${actor.accountId}::uuid`
    : actor.role === "individual"
      ? sql`i.company_id is null and i.customer_id = ${actor.userId}::uuid`
      : sql`true`;

const COLUMNS = sql`i.id, i.number, i.customer_id, i.net_millimes, i.vat_millimes, i.stamp_millimes, i.total_millimes, i.due_millimes, i.status,
  i.buyer_name, i.buyer_address, i.buyer_tax_number, i.issued_at, i.period, to_char(i.due_on, 'YYYY-MM-DD') as due_on,
  to_char(i.issued_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as issued_cursor`;

/** The rule of `elFatooraOf` in SQL, over a `gestion.ttn_submissions` row `t` (left joined: no row is `queued`). Filter and totals. */
const TTN_STATE = sql`case when t.status is null or t.status = 'sending' then 'queued' else t.status end`;

/** `overdue` of an invoice `i` at `at` (R211, `gestion.invoice_late`). */
const late = (at: string): SQL =>
  sql`gestion.invoice_late(i.due_millimes, i.due_on, ${at}::timestamptz)`;

const money = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

const summary = (r: Raw): InvoiceSummaryOut => ({
  id: r.id as string,
  number: r.number as string,
  issued_at: new Date(r.issued_at as string).toISOString(),
  customer_id: r.customer_id as string,
  net_millimes: Number(r.net_millimes),
  vat_millimes: money(r.vat_millimes),
  stamp_millimes: money(r.stamp_millimes),
  total_millimes: Number(r.total_millimes),
  due_millimes: Number(r.due_millimes),
  status: r.status as InvoiceSummaryOut["status"],
  // MER2 (FIN-02): the month is given on a monthly invoice only; a per-order invoice has no due date (null).
  ...(r.period ? { period: r.period as string } : {}),
  due_on: (r.due_on as string | null) ?? null,
  overdue: r.overdue as boolean,
});

type CreditNoteRow = NonNullable<InvoiceSummaryOut["credit_notes"]>[number];

/**
 * ESP-05 "avoirs": the `credit_notes` field of each invoice of `ids` for a customer, in one query: the issued ones only, oldest first
 * (also the RLS of 0070). Staff get no field (they have `listCreditNotes`).
 */
async function creditNotesOf(
  tx: Tx,
  actor: Actor,
  ids: string[],
): Promise<(id: string) => { credit_notes?: CreditNoteRow[] }> {
  if (actor.role !== "merchant" && actor.role !== "individual") return () => ({});
  const found = ids.length
    ? ((
        await tx.execute(
          sql`select invoice_id, id, number, issued_at, total_millimes from gestion.credit_notes
               where status = 'issued' and invoice_id in (${sql.join(
                 ids.map((id) => sql`${id}::uuid`),
                 sql`, `,
               )})
               order by issued_at, number`,
        )
      ).rows as Raw[])
    : [];
  return (invoiceId) => ({
    credit_notes: found
      .filter((c) => c.invoice_id === invoiceId)
      .map((c) => ({
        id: c.id as string,
        number: c.number as string,
        issued_at: new Date(c.issued_at as string).toISOString(),
        total_millimes: Number(c.total_millimes),
      })),
  });
}

/** INV1: reads under the actor (RLS). The app login has no write on the invoice tables; the database makes the invoices. */
export class InvoicesRepo implements InvoicesPort {
  constructor(private readonly db: Db) {}

  async list(actor: Actor, q: InvoiceListQuery, at: string): Promise<InvoiceListOut | "badCursor"> {
    const conds: SQL[] = [scope(actor)];
    if (q.status?.length)
      conds.push(
        sql`i.status in (${sql.join(
          q.status.map((s) => sql`${s}`),
          sql`, `,
        )})`,
      );
    // The dates are days in Africa/Tunis, on the issue time.
    if (q.from)
      conds.push(sql`i.issued_at >= (${q.from}::date)::timestamp at time zone 'Africa/Tunis'`);
    if (q.to)
      conds.push(sql`i.issued_at < ((${q.to}::date + 1)::timestamp at time zone 'Africa/Tunis')`);
    if (q.number) conds.push(sql`i.number = ${q.number}`);
    if (q.customerId) conds.push(sql`i.customer_id = ${q.customerId}::uuid`);
    // BO-10: a company's invoices whoever ordered, or those an account holds in its own name (as `gestion.list_payments`).
    if (q.customerRecordId)
      conds.push(
        sql`(i.company_id = ${q.customerRecordId}::uuid or (i.company_id is null and i.customer_id = ${q.customerRecordId}::uuid))`,
      );
    if (q.overdue !== undefined) conds.push(q.overdue ? late(at) : sql`not ${late(at)}`);
    if (q.elFatooraStatus?.length)
      conds.push(
        sql`${TTN_STATE} in (${sql.join(
          q.elFatooraStatus.map((s) => sql`${s}`),
          sql`, `,
        )})`,
      );
    if (q.cursor) {
      const m = TIMED_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor";
      conds.push(sql`(i.issued_at, i.id) < (${m[1]}::timestamptz, ${m[2]}::uuid)`);
    }
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select ${COLUMNS}, ${late(at)} as overdue, t.status as ttn_status
                from gestion.invoices i left join gestion.ttn_submissions t on t.invoice_id = i.id
               where ${sql.join(conds, sql` and `)}
              order by i.issued_at desc, i.id desc limit ${q.limit + 1}`,
        )
      ).rows as Raw[];
      const page = found.slice(0, q.limit);
      const last = page[page.length - 1];
      const creditNotes = await creditNotesOf(
        tx,
        actor,
        page.map((r) => r.id as string),
      );
      return {
        items: page.map((r) => ({
          ...summary(r),
          ...creditNotes(r.id as string),
          customer_name: r.buyer_name as string,
          el_fatoora_status: elFatooraOf({ status: r.ttn_status }).status,
        })),
        next_cursor:
          found.length > q.limit && last
            ? Buffer.from(`${last.issued_cursor as string}|${last.id as string}`, "utf8").toString(
                "base64url",
              )
            : null,
      };
    });
  }

  async get(actor: Actor, id: string, at: string): Promise<InvoiceDetailOut | null> {
    return this.db.withActor(actor, (tx) => readInvoice(tx, actor, id, at));
  }

  /** RA17: one statement, so one snapshot, under the actor's RLS. Credit notes are not taken off and their TTN rows are not joined. */
  async totals(actor: Actor, q: { month: string; at: string }): Promise<InvoiceTotalsFigures> {
    return this.db.withActor(actor, async (tx) => {
      const r = (
        await tx.execute(
          sql`with m as (
                select (${q.month}::date)::timestamp at time zone 'Africa/Tunis' as t_from,
                       (${q.month}::date + interval '1 month') at time zone 'Africa/Tunis' as t_to
              )
              select n.total as invoiced, n.n as invoiced_n, r.total as due, r.invoices as due_n, r.overdue, r.overdue_invoices,
                     s.queued, s.rejected
                from (select coalesce(sum(i.total_millimes), 0)::bigint as total, count(*) as n
                        from gestion.invoices i, m where i.issued_at >= m.t_from and i.issued_at < m.t_to) n
               cross join gestion.invoice_receivables(${q.at}::timestamptz) r
               cross join (select count(*) filter (where ${TTN_STATE} = 'queued') as queued,
                                  count(*) filter (where ${TTN_STATE} = 'rejected') as rejected
                             from gestion.invoices i left join gestion.ttn_submissions t on t.invoice_id = i.id) s`,
        )
      ).rows[0] as Raw;
      return {
        invoiced: { total_millimes: Number(r.invoiced), invoices: Number(r.invoiced_n) },
        receivables: { due_millimes: Number(r.due), invoices: Number(r.due_n) },
        overdue: { due_millimes: Number(r.overdue), invoices: Number(r.overdue_invoices) },
        el_fatoora: { queued: Number(r.queued), rejected: Number(r.rejected) },
      };
    });
  }
}

/** A `gestion.ttn_submissions` row as the reader sees it: `sending` (and no row) is `queued`. Invoices and credit notes alike. */
export const elFatooraOf = (t: Raw | undefined): NonNullable<InvoiceDetailOut["el_fatoora"]> => ({
  status:
    !t?.status || t.status === "sending"
      ? "queued"
      : (t.status as "notSent" | "queued" | "accepted" | "rejected"),
  ttn_reference: (t?.ttn_reference as string | null | undefined) ?? null,
  qr_payload: (t?.qr_payload as string | null | undefined) ?? null,
  accepted_at: t?.accepted_at ? new Date(t.accepted_at as string).toISOString() : null,
});

/** ZA5: how the sending of a `gestion.ttn_submissions` row goes, for staff. No row is no try. */
export const elFatooraSendingOf = (
  t: Raw | undefined,
): NonNullable<InvoiceDetailOut["el_fatoora_sending"]> => {
  const attempts = Number(t?.attempts ?? 0);
  return {
    attempts,
    next_attempt_at:
      t?.status === "queued" && attempts > 0
        ? new Date(t.next_attempt_at as string).toISOString()
        : null,
    reject_code: t?.status === "rejected" ? (t.reject_code as string) : null,
  };
};

/** FIN-07: the reminders of an invoice by step; a step with nothing sent and nothing failed (still queued) is left out. */
async function remindersOf(
  tx: Tx,
  id: string,
): Promise<NonNullable<InvoiceDetailOut["reminders"]>> {
  const found = (
    await tx.execute(
      sql`select step, min(sent_at) as sent_at,
                 count(*) filter (where status = 'sent' and channel = 'email') as emails,
                 count(*) filter (where status = 'sent' and channel = 'sms') as sms,
                 count(*) filter (where status = 'failed') as failed
            from gestion.invoice_reminder_messages where invoice_id = ${id}::uuid
           group by step having count(*) filter (where status in ('sent', 'failed')) > 0
           order by step`,
    )
  ).rows as Raw[];
  return found.map((r) => ({
    step: Number(r.step) as 0 | 15 | 30,
    sent_at: r.sent_at ? new Date(r.sent_at as string).toISOString() : null,
    emails: Number(r.emails),
    sms: Number(r.sms),
    failed: Number(r.failed),
  }));
}

/** One invoice as `actor` sees it, in the caller's transaction (MER2 answers the invoice it has just made). null when unknown or not theirs. */
export async function readInvoice(
  tx: Tx,
  actor: Actor,
  id: string,
  at: string,
): Promise<InvoiceDetailOut | null> {
  const r = (
    await tx.execute(
      sql`select ${COLUMNS}, ${late(at)} as overdue from gestion.invoices i where i.id = ${id}::uuid and ${scope(actor)}`,
    )
  ).rows[0] as Raw | undefined;
  if (!r) return null;
  const lines = (
    await tx.execute(
      sql`select order_id, tracking_number, kind, parcel_index, service, net_millimes, discount_millimes, surcharges, vat_rate
                from gestion.invoice_lines where invoice_id = ${id}::uuid
               order by position nulls last, case kind when 'travelFee' then 1 when 'retryFee' then 1 when 'returnFee' then 2 else 0 end, parcel_index nulls first, id`,
    )
  ).rows as Raw[];
  // FIN-03: the same visibility as the invoice (the table's policy follows the invoice's). `sending` is `queued` to the reader.
  const t = (
    await tx.execute(
      sql`select status, ttn_reference, qr_payload, accepted_at, attempts, next_attempt_at, reject_code
                from gestion.ttn_submissions where invoice_id = ${id}::uuid`,
    )
  ).rows[0] as Raw | undefined;
  // FIN-07, ZA5: for staff only; a customer's answer has no `reminders` (the RLS hides the rows from them too) and no sending.
  const staffOnly =
    actor.role === "merchant" || actor.role === "individual"
      ? {}
      : { reminders: await remindersOf(tx, id), el_fatoora_sending: elFatooraSendingOf(t) };
  const creditNotes = await creditNotesOf(tx, actor, [id]);
  return {
    ...summary(r),
    ...creditNotes(id),
    ...staffOnly,
    // PROVISIONAL (INV8): a row missing (cannot happen: a trigger queues every invoice) reads as `queued`.
    el_fatoora: elFatooraOf(t),
    buyer: {
      name: r.buyer_name as string,
      address: (r.buyer_address as string | null) ?? null,
      tax_number: (r.buyer_tax_number as string | null) ?? null,
    },
    lines: lines.map((l) => ({
      order_id: l.order_id as string,
      tracking_number: l.tracking_number as string,
      kind: l.kind as InvoiceDetailOut["lines"][number]["kind"],
      parcel_index: (l.parcel_index as number | null) ?? null,
      service: l.service as InvoiceDetailOut["lines"][number]["service"],
      net_millimes: Number(l.net_millimes),
      discount_millimes: l.discount_millimes == null ? null : Number(l.discount_millimes),
      surcharges: (l.surcharges as InvoiceDetailOut["lines"][number]["surcharges"] | null) ?? [],
      vat_rate: (l.vat_rate as number | null) ?? null,
    })),
  };
}
