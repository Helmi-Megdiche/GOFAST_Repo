import { sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type {
  InvoiceDraftDetailOut,
  InvoiceDraftListOut,
  InvoiceDraftListQuery,
  InvoiceDraftsPort,
  InvoiceDraftSummaryOut,
} from "./invoice-drafts.service.ts";
import { readInvoice } from "./invoices.repo.ts";
import type { InvoiceDetailOut } from "./invoices.service.ts";

type Raw = Record<string, unknown>;

/** What the definer of 0072 raises, as the API's own error: 55000 a refusal to issue (409, the hint says which), else the common table. */
export const invoiceDraftErrorOf = (error: unknown): ApiError | undefined => {
  if (pgCode(error) === "55000")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: pgHint(error) ?? "stale" }]);
  return definerErrorOf(error);
};

/** `[period, company name, id]` of the last row, as base64url JSON. */
const cursorOf = (r: Raw): string =>
  Buffer.from(JSON.stringify([r.period, r.company_name, r.id]), "utf8").toString("base64url");

const readCursor = (cursor: string): [string, string, string] | null => {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Array.isArray(v) || v.length !== 3 || !v.every((x) => typeof x === "string")) return null;
    const [period, name, id] = v as [string, string, string];
    // RV-22: nothing the database cannot read (a NUL, a text that is no id).
    if (name.includes("\u0000") || period.includes("\u0000") || !/^[0-9a-f-]{36}$/.test(id))
      return null;
    return [period, name, id];
  } catch {
    return null;
  }
};

// The amounts are those the invoice would carry (gestion.issue_invoice_draft): VAT only when every order has one, no stamp.
const SELECT = sql`
  select d.id, d.company_id, c.legal_name as company_name, d.period, d.status, d.invoice_id, d.updated_at,
         t.order_count, t.net, t.vat
    from gestion.invoice_drafts d
    join core.companies c on c.id = d.company_id
    join lateral (
      select count(distinct l.order_id) as order_count, sum(l.net_millimes) as net,
             case when count(l.vat_millimes) = count(distinct l.order_id) then sum(l.vat_millimes) end as vat
        from gestion.invoice_draft_lines l where l.draft_id = d.id
    ) t on true`;

const summary = (r: Raw): InvoiceDraftSummaryOut => {
  const net = Number(r.net);
  const vat = r.vat === null ? null : Number(r.vat);
  return {
    id: r.id as string,
    company_id: r.company_id as string,
    company_name: r.company_name as string,
    period: r.period as string,
    status: r.status as InvoiceDraftSummaryOut["status"],
    order_count: Number(r.order_count),
    net_millimes: net,
    vat_millimes: vat,
    stamp_millimes: null,
    total_millimes: net + (vat ?? 0),
    invoice_id: (r.invoice_id as string | null) ?? null,
    updated_at: new Date(r.updated_at as string).toISOString(),
  };
};

/** MER2: reads under the actor (RLS of 0072: the finance staff); the issue runs with its definer and the read of the invoice in one transaction. */
export class InvoiceDraftsRepo implements InvoiceDraftsPort {
  constructor(private readonly db: Db) {}

  async list(actor: Actor, q: InvoiceDraftListQuery): Promise<InvoiceDraftListOut | "badCursor"> {
    const conds: SQL[] = [sql`true`];
    if (q.status) conds.push(sql`d.status = ${q.status}`);
    if (q.period) conds.push(sql`d.period = ${q.period}`);
    if (q.companyId) conds.push(sql`d.company_id = ${q.companyId}::uuid`);
    if (q.cursor) {
      const after = readCursor(q.cursor);
      if (!after) return "badCursor";
      conds.push(
        sql`(d.period, c.legal_name, d.id) > (${after[0]}, ${after[1]}, ${after[2]}::uuid)`,
      );
    }
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`${SELECT} where ${sql.join(conds, sql` and `)}
              order by d.period, c.legal_name, d.id limit ${q.limit + 1}`,
        )
      ).rows as Raw[];
      const page = found.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map(summary),
        next_cursor: found.length > q.limit && last ? cursorOf(last) : null,
      };
    });
  }

  async get(actor: Actor, id: string): Promise<InvoiceDraftDetailOut | null> {
    return this.db.withActor(actor, (tx) => this.detail(tx, id));
  }

  private async detail(tx: Tx, id: string): Promise<InvoiceDraftDetailOut | null> {
    const r = (await tx.execute(sql`${SELECT} where d.id = ${id}::uuid`)).rows[0] as
      Raw | undefined;
    if (!r) return null;
    const lines = (
      await tx.execute(
        sql`select order_id, tracking_number, kind, parcel_index, service, net_millimes, vat_rate
              from gestion.invoice_draft_lines where draft_id = ${id}::uuid order by position`,
      )
    ).rows as Raw[];
    return {
      ...summary(r),
      lines: lines.map((l) => ({
        order_id: l.order_id as string,
        tracking_number: l.tracking_number as string,
        kind: l.kind as InvoiceDraftDetailOut["lines"][number]["kind"],
        parcel_index: (l.parcel_index as number | null) ?? null,
        service: l.service as InvoiceDraftDetailOut["lines"][number]["service"],
        net_millimes: Number(l.net_millimes),
        vat_rate: (l.vat_rate as number | null) ?? null,
      })),
    };
  }

  async issue(actor: Actor, at: Date, id: string): Promise<InvoiceDetailOut> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const made = (
          await tx.execute(
            sql`select gestion.issue_invoice_draft(${id}::uuid, ${at.toISOString()}::timestamptz) as id`,
          )
        ).rows[0] as { id: string };
        return (await readInvoice(tx, actor, made.id))!;
      });
    } catch (error) {
      throw invoiceDraftErrorOf(error) ?? error;
    }
  }
}
