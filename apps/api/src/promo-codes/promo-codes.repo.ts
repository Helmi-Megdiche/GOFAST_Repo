import { isStorableTimestamp } from "@fastgo/domain";
import { sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { TIMED_CURSOR } from "../http/cursor.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type { PromoCodeCreateIn, PromoCodeRow, PromoCodesPort } from "./promo-codes.service.ts";

type Raw = Record<string, unknown>;

const pgDetail = (error: unknown): string | undefined => {
  const e = error as { detail?: string; cause?: { detail?: string } };
  return e.cause?.detail ?? e.detail;
};

/** What the definers of 0131 raise, as the API's own error (the contract's table). */
export const promoCodeErrorOf = (error: unknown): ApiError | undefined => {
  const code = pgCode(error);
  const hint = pgHint(error);
  if (code === "CN001")
    return new ApiError("SAME_ACTOR", [{ name: "status", reason: hint ?? "preparedBySelf" }]);
  if (code === "55000")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: hint ?? "stale" }]);
  if (code === "22023" && (hint === "codeTaken" || hint === "pastDate" || hint === "invalid"))
    return new ApiError("RULE_REFUSED", [{ name: pgDetail(error) ?? "code", reason: hint }]);
  return definerErrorOf(error);
};

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());
const text = (v: unknown): string | null => (v as string | null) ?? null;
/** bigint comes back as a string: millimes stay integers. */
const intOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

const COLUMNS = sql`c.id, c.code, c.kind, c.percent, c.amount_millimes, c.max_discount_millimes, c.status,
  to_char(c.starts_on, 'YYYY-MM-DD') as starts_on, to_char(c.ends_on, 'YYYY-MM-DD') as ends_on, c.max_uses, c.max_uses_per_customer,
  c.created_by, cb.full_name as created_by_name, c.created_at, c.approved_by, ap.full_name as approved_by_name, c.approved_at,
  c.stopped_by, st.full_name as stopped_by_name, c.stopped_at,
  to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_cursor`;
// The names are those of the accounts today. Every role that reads a code reads every account (RLS of 0001).
const FROM = sql`core.promo_codes c left join core.accounts cb on cb.id = c.created_by
  left join core.accounts ap on ap.id = c.approved_by left join core.accounts st on st.id = c.stopped_by`;

/** The rows with their uses (`core.promo_code_usage`, over every order), in the same transaction. */
async function withUsage(tx: Tx, found: Raw[]): Promise<PromoCodeRow[]> {
  const usage = new Map<string, Raw>();
  if (found.length > 0) {
    const r = await tx.execute(
      sql`select * from core.promo_code_usage(${`{${found.map((f) => f.id as string).join(",")}}`}::uuid[])`,
    );
    for (const u of r.rows as Raw[]) usage.set(u.id as string, u);
  }
  return found.map((r) => ({
    id: r.id as string,
    code: r.code as string,
    kind: r.kind as PromoCodeRow["kind"],
    percent: intOrNull(r.percent),
    amount_millimes: intOrNull(r.amount_millimes),
    max_discount_millimes: intOrNull(r.max_discount_millimes),
    status: r.status as PromoCodeRow["status"],
    starts_on: r.starts_on as string,
    ends_on: r.ends_on as string,
    max_uses: Number(r.max_uses),
    max_uses_per_customer: Number(r.max_uses_per_customer),
    uses: Number(usage.get(r.id as string)?.uses ?? 0),
    discounted_millimes: Number(usage.get(r.id as string)?.discounted_millimes ?? 0),
    created_by: r.created_by as string,
    created_by_name: text(r.created_by_name),
    created_at: iso(r.created_at)!,
    approved_by: text(r.approved_by),
    approved_by_name: text(r.approved_by_name),
    approved_at: iso(r.approved_at),
    stopped_by: text(r.stopped_by),
    stopped_by_name: text(r.stopped_by_name),
    stopped_at: iso(r.stopped_at),
  }));
}

/** CMD-10: reads under the actor (RLS); every step runs its definer (0131) and the read of its result in one transaction. */
export class PromoCodesRepo implements PromoCodesPort {
  constructor(private readonly db: Db) {}

  async list(actor: Actor, q: { cursor?: string; limit: number }) {
    const conds: SQL[] = [sql`true`];
    if (q.cursor) {
      const m = TIMED_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor" as const;
      conds.push(sql`(c.created_at, c.id) < (${m[1]}::timestamptz, ${m[2]}::uuid)`);
    }
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select ${COLUMNS} from ${FROM} where ${sql.join(conds, sql` and `)}
              order by c.created_at desc, c.id desc limit ${q.limit + 1}`,
        )
      ).rows as Raw[];
      const page = found.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: await withUsage(tx, page),
        next_cursor:
          found.length > q.limit && last
            ? Buffer.from(`${last.created_cursor as string}|${last.id as string}`, "utf8").toString(
                "base64url",
              )
            : null,
      };
    });
  }

  create(actor: Actor, at: Date, body: PromoCodeCreateIn) {
    const percent = body.kind === "percent" ? body.percent : null;
    const amount = body.kind === "amount" ? body.amount_millimes : null;
    const ceiling = body.kind === "percent" ? body.max_discount_millimes : null;
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select core.create_promo_code(${body.code}, ${body.kind}, ${percent}::integer, ${amount}::bigint, ${ceiling}::bigint,
              ${body.starts_on}::date, ${body.ends_on}::date, ${body.max_uses}::integer, ${body.max_uses_per_customer}::integer,
              ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  approve(actor: Actor, at: Date, id: string) {
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select core.approve_promo_code(${id}::uuid, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  stop(actor: Actor, at: Date, id: string) {
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select core.stop_promo_code(${id}::uuid, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  private async step(
    actor: Actor,
    call: (tx: Tx) => Promise<{ rows: unknown[] }>,
  ): Promise<PromoCodeRow> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const { id } = (await call(tx)).rows[0] as { id: string };
        const r = await tx.execute(sql`select ${COLUMNS} from ${FROM} where c.id = ${id}::uuid`);
        return (await withUsage(tx, r.rows as Raw[]))[0]!;
      });
    } catch (error) {
      throw promoCodeErrorOf(error) ?? error;
    }
  }
}
