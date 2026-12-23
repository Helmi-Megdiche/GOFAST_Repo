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
});

/** INV1: reads under the actor (RLS). The app login has no write on the invoice tables; the database makes the invoices. */
export class InvoicesRepo implements InvoicesPort {
  constructor(private readonly db: Db) {}

  async list(actor: Actor, q: InvoiceListQuery): Promise<InvoiceListOut | "badCursor"> {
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
    if (q.cursor) {
      const m = TIMED_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor";
      conds.push(sql`(i.issued_at, i.id) < (${m[1]}::timestamptz, ${m[2]}::uuid)`);
    }
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select ${COLUMNS} from gestion.invoices i where ${sql.join(conds, sql` and `)}
              order by i.issued_at desc, i.id desc limit ${q.limit + 1}`,
        )
      ).rows as Raw[];
      const page = found.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map(summary),
        next_cursor:
          found.length > q.limit && last
            ? Buffer.from(`${last.issued_cursor as string}|${last.id as string}`, "utf8").toString(
                "base64url",
              )
            : null,
      };
    });
  }

  async get(actor: Actor, id: string): Promise<InvoiceDetailOut | null> {
    return this.db.withActor(actor, (tx) => readInvoice(tx, actor, id));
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

/** One invoice as `actor` sees it, in the caller's transaction (MER2 answers the invoice it has just made). null when unknown or not theirs. */
export async function readInvoice(
  tx: Tx,
  actor: Actor,
  id: string,
): Promise<InvoiceDetailOut | null> {
  const r = (
    await tx.execute(
      sql`select ${COLUMNS} from gestion.invoices i where i.id = ${id}::uuid and ${scope(actor)}`,
    )
  ).rows[0] as Raw | undefined;
  if (!r) return null;
  const lines = (
    await tx.execute(
      sql`select order_id, tracking_number, kind, parcel_index, service, net_millimes, vat_rate
                from gestion.invoice_lines where invoice_id = ${id}::uuid
               order by position nulls last, case kind when 'travelFee' then 1 when 'retryFee' then 1 when 'returnFee' then 2 else 0 end, parcel_index nulls first, id`,
    )
  ).rows as Raw[];
  // FIN-03: the same visibility as the invoice (the table's policy follows the invoice's). `sending` is `queued` to the reader.
  const t = (
    await tx.execute(
      sql`select status, ttn_reference, qr_payload, accepted_at from gestion.ttn_submissions where invoice_id = ${id}::uuid`,
    )
  ).rows[0] as Raw | undefined;
  return {
    ...summary(r),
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
      vat_rate: (l.vat_rate as number | null) ?? null,
    })),
  };
}
