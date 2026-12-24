import { isStorableTimestamp } from "@fastgo/domain";
import { sql, type SQL } from "drizzle-orm";
import { pgCode, pgHint } from "../db/retry.ts";
import type { Db, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type {
  CodPayoutCreateIn,
  CodPayoutListOut,
  CodPayoutListQuery,
  CodPayoutOut,
  CodPayoutsPort,
  CodPayoutTransferIn,
} from "./cod-payouts.service.ts";

type Raw = Record<string, unknown>;
type Summary = CodPayoutListOut["items"][number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * What the definers of 0075 raise, as the API's own error: P0002 unknown company or payout, 55000 a state that does not allow the step, 22023 a
 * rule refusal (the hint says which one).
 */
export const codPayoutErrorOf = (error: unknown): ApiError | undefined => {
  const code = pgCode(error);
  const hint = pgHint(error);
  if (code === "55000")
    return new ApiError("STATE_CONFLICT", [
      { name: hint === "notPrepared" ? "status" : "payout_on", reason: hint ?? "stale" },
    ]);
  if (code === "22023") {
    if (hint === "notTuesday")
      return new ApiError("VALIDATION_FAILED", [{ name: "payout_on", reason: "notTuesday" }]);
    if (hint === "required")
      return new ApiError("VALIDATION_FAILED", [{ name: "reference", reason: "required" }]);
    if (hint === "futureDate" || hint === "beforePayout" || hint === "monthClosed")
      return new ApiError("RULE_REFUSED", [{ name: "transferred_on", reason: hint }]);
  }
  return definerErrorOf(error);
};

/** `[payout_on, company_name, id]` of the last row of a page. */
const cursorOf = (r: Summary): string =>
  Buffer.from(JSON.stringify([r.payout_on, r.company_name, r.id]), "utf8").toString("base64url");

const readCursor = (cursor: string): [string, string, string] | null => {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Array.isArray(v) || v.length !== 3 || !v.every((x) => typeof x === "string")) return null;
    const [day, name, id] = v as [string, string, string];
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || !isStorableTimestamp(`${day}T00:00:00Z`)) return null;
    return UUID.test(id) && !name.includes("\0") ? [day, name, id] : null;
  } catch {
    return null;
  }
};

const iso = (v: unknown): string => new Date(v as string).toISOString();

const COLUMNS = sql`k.id, k.company_id, co.legal_name as company_name, to_char(k.payout_on, 'YYYY-MM-DD') as payout_on,
  to_char(k.period_from, 'YYYY-MM-DD') as period_from, to_char(k.period_to, 'YYYY-MM-DD') as period_to, k.status,
  (select count(*) from gestion.cod_payout_lines l where l.payout_id = k.id) as parcel_count,
  k.collected_millimes, k.fees_millimes, k.deducted_millimes, k.net_millimes, k.prepared_at,
  to_char(k.transferred_on, 'YYYY-MM-DD') as transferred_on, k.transfer_reference`;
const FROM = sql`gestion.cod_payouts k join core.companies co on co.id = k.company_id`;

const summary = (r: Raw): Summary => ({
  id: r.id as string,
  company_id: r.company_id as string,
  company_name: r.company_name as string,
  payout_on: r.payout_on as string,
  period_from: r.period_from as string,
  period_to: r.period_to as string,
  status: r.status as Summary["status"],
  parcel_count: Number(r.parcel_count),
  collected_millimes: Number(r.collected_millimes),
  fees_millimes: Number(r.fees_millimes),
  deducted_millimes: Number(r.deducted_millimes),
  net_millimes: Number(r.net_millimes),
  prepared_at: iso(r.prepared_at),
  transferred_on: (r.transferred_on as string | null) ?? null,
  transfer_reference: (r.transfer_reference as string | null) ?? null,
});

/** The payout with its statement, under the caller's RLS; null when it shows none. */
const read = async (tx: Tx, actor: Actor, id: string): Promise<CodPayoutOut | null> => {
  const head = (
    await tx.execute(
      sql`select ${COLUMNS} from ${FROM} where k.id = ${id}::uuid and ${ownOnly(actor)}`,
    )
  ).rows[0] as Raw | undefined;
  if (!head) return null;
  const lines = (
    await tx.execute(
      // P05: the recipient's name, for the merchant who gave it only.
      sql`select l.parcel_id, l.barcode, l.tracking_number, l.delivered_at, l.cod_millimes, l.collected_millimes, l.fee_millimes,
                 ${
                   actor.role === "merchant"
                     ? sql`(select r.name from core.parcels p join core.orders o on o.id = p.order_id
                              join core.recipients r on r.id = o.recipient_id where p.id = l.parcel_id)`
                     : sql`null`
                 } as recipient_name
            from gestion.cod_payout_lines l where l.payout_id = ${id}::uuid order by l.delivered_at, l.tracking_number, l.parcel_id`,
    )
  ).rows as Raw[];
  const deductions = (
    await tx.execute(
      sql`select invoice_id, invoice_number, to_char(due_on, 'YYYY-MM-DD') as due_on, amount_millimes
            from gestion.cod_payout_deductions d where payout_id = ${id}::uuid order by d.due_on, invoice_number`,
    )
  ).rows as Raw[];
  return {
    ...summary(head),
    lines: lines.map((l) => ({
      parcel_id: l.parcel_id as string,
      barcode: l.barcode as string,
      tracking_number: l.tracking_number as string,
      ...(actor.role === "merchant"
        ? { recipient_name: (l.recipient_name as string | null) || null }
        : {}),
      delivered_at: iso(l.delivered_at),
      cod_millimes: Number(l.cod_millimes),
      collected_millimes: Number(l.collected_millimes),
      fee_millimes: Number(l.fee_millimes),
    })),
    deductions: deductions.map((d) => ({
      invoice_id: d.invoice_id as string,
      invoice_number: d.invoice_number as string,
      due_on: d.due_on as string,
      amount_millimes: Number(d.amount_millimes),
    })),
  };
};

/** EX11: a merchant's own company, written in the query as well as in the RLS. */
const ownOnly = (actor: Actor): SQL =>
  actor.role === "merchant" ? sql`k.company_id = ${actor.accountId}::uuid` : sql`true`;

/** MER4: reads under the actor (RLS of 0075); every step runs with its definer and the read of its result in one transaction. */
export class CodPayoutsRepo implements CodPayoutsPort {
  constructor(private readonly db: Db) {}

  async list(actor: Actor, q: CodPayoutListQuery): Promise<CodPayoutListOut | "badCursor"> {
    const conds: SQL[] = [ownOnly(actor)];
    if (q.status) conds.push(sql`k.status = ${q.status}`);
    if (q.payoutOn) conds.push(sql`k.payout_on = ${q.payoutOn}::date`);
    if (q.companyId) conds.push(sql`k.company_id = ${q.companyId}::uuid`);
    if (q.cursor) {
      const after = readCursor(q.cursor);
      if (!after) return "badCursor";
      const [day, name, id] = after;
      conds.push(
        sql`(k.payout_on < ${day}::date or (k.payout_on = ${day}::date and (co.legal_name, k.id) > (${name}, ${id}::uuid)))`,
      );
    }
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select ${COLUMNS} from ${FROM} where ${sql.join(conds, sql` and `)}
              order by k.payout_on desc, co.legal_name, k.id limit ${q.limit + 1}`,
        )
      ).rows as Raw[];
      const items = found.slice(0, q.limit).map(summary);
      const last = items[items.length - 1];
      return { items, next_cursor: found.length > q.limit && last ? cursorOf(last) : null };
    });
  }

  get(actor: Actor, id: string): Promise<CodPayoutOut | null> {
    return this.db.withActor(actor, (tx) => read(tx, actor, id));
  }

  create(actor: Actor, at: Date, body: CodPayoutCreateIn) {
    return this.step(
      actor,
      sql`select gestion.create_cod_payout(${body.company_id}::uuid, ${body.payout_on}::date, ${at.toISOString()}::timestamptz) as id`,
    );
  }

  transfer(actor: Actor, at: Date, id: string, body: CodPayoutTransferIn) {
    return this.step(
      actor,
      sql`select gestion.transfer_cod_payout(${id}::uuid, ${body.reference}, ${body.transferred_on}::date, ${at.toISOString()}::timestamptz) as id`,
    );
  }

  private async step(actor: Actor, call: SQL): Promise<CodPayoutOut> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const { id } = (await tx.execute(call)).rows[0] as { id: string };
        return (await read(tx, actor, id))!;
      });
    } catch (error) {
      throw codPayoutErrorOf(error) ?? error;
    }
  }
}
