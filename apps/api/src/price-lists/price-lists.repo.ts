import { isStorableTimestamp } from "@fastgo/domain";
import { sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type {
  PriceListCreateIn,
  PriceListOut,
  PriceListPageOut,
  PriceListQuery,
  PriceListsPort,
} from "./price-lists.service.ts";
import { TIMED_CURSOR } from "../http/cursor.ts";

type Raw = Record<string, unknown>;

const pgDetail = (error: unknown): string | undefined => {
  const e = error as { detail?: string; cause?: { detail?: string } };
  return e.cause?.detail ?? e.detail;
};

/** What the definers of 0083 raise, as the API's own error (the contract's table). */
export const priceListErrorOf = (error: unknown): ApiError | undefined => {
  const code = pgCode(error);
  const hint = pgHint(error);
  if (code === "CN001")
    return new ApiError("SAME_ACTOR", [{ name: "status", reason: hint ?? "preparedBySelf" }]);
  if (code === "55000")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: hint ?? "stale" }]);
  if (code === "22023" && hint === "pastDate")
    return new ApiError("RULE_REFUSED", [{ name: "effective_on", reason: "pastDate" }]);
  if (code === "22023" && hint === "unknownZone")
    return new ApiError("RULE_REFUSED", [
      { name: `prices.${pgDetail(error) ?? 0}.zone_id`, reason: "unknownZone" },
    ]);
  if (code === "22023" && (hint === "duplicate" || hint === "invalid"))
    return new ApiError("VALIDATION_FAILED", [{ name: "prices", reason: hint }]);
  return definerErrorOf(error);
};

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());

const columns = (
  at: Date,
) => sql`l.id, l.contract_id, k.company_id, co.legal_name as company_name, l.version, l.status,
  coalesce(l.id = core.price_scope_current(l.contract_id, ${at.toISOString()}::timestamptz), false) as in_force,
  to_char(l.effective_on, 'YYYY-MM-DD') as effective_on, l.valid_from, core.price_list_content(l.id) as content,
  l.created_by, cb.full_name as created_by_name, l.created_at, l.approved_by, ap.full_name as approved_by_name, l.approved_at,
  to_char(l.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_cursor`;
// The names are those of the accounts today. Every role that reads a grid reads every account (RLS of 0001).
const FROM = sql`core.price_lists l left join core.contracts k on k.id = l.contract_id left join core.companies co on co.id = k.company_id
  left join core.accounts cb on cb.id = l.created_by left join core.accounts ap on ap.id = l.approved_by`;

const priceList = (r: Raw): PriceListOut => {
  const content = r.content as Pick<PriceListOut, "prices" | "fees">;
  return {
    id: r.id as string,
    contract_id: (r.contract_id as string | null) ?? null,
    company_id: (r.company_id as string | null) ?? null,
    company_name: (r.company_name as string | null) ?? null,
    version: Number(r.version),
    status: r.status as PriceListOut["status"],
    in_force: r.in_force as boolean,
    effective_on: r.effective_on as string,
    valid_from: iso(r.valid_from),
    prices: content.prices,
    fees: content.fees,
    created_by: (r.created_by as string | null) ?? null,
    created_by_name: (r.created_by_name as string | null) ?? null,
    created_at: iso(r.created_at)!,
    approved_by: (r.approved_by as string | null) ?? null,
    approved_by_name: (r.approved_by_name as string | null) ?? null,
    approved_at: iso(r.approved_at),
  };
};

/** ADM2: reads under the actor (RLS); every step runs its definer (0083) and the read of its result in one transaction. */
export class PriceListsRepo implements PriceListsPort {
  constructor(private readonly db: Db) {}

  async list(actor: Actor, at: Date, q: PriceListQuery): Promise<PriceListPageOut | "badCursor"> {
    const conds: SQL[] = [sql`true`];
    if (q.status?.length)
      conds.push(
        sql`l.status in (${sql.join(
          q.status.map((s) => sql`${s}`),
          sql`, `,
        )})`,
      );
    if (q.scope)
      conds.push(
        q.scope === "general" ? sql`l.contract_id is null` : sql`l.contract_id is not null`,
      );
    if (q.contractId) conds.push(sql`l.contract_id = ${q.contractId}::uuid`);
    if (q.inForce !== undefined)
      conds.push(
        sql`coalesce(l.id = core.price_scope_current(l.contract_id, ${at.toISOString()}::timestamptz), false) = ${q.inForce}::boolean`,
      );
    if (q.cursor) {
      const m = TIMED_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor";
      conds.push(sql`(l.created_at, l.id) < (${m[1]}::timestamptz, ${m[2]}::uuid)`);
    }
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select ${columns(at)} from ${FROM} where ${sql.join(conds, sql` and `)}
              order by l.created_at desc, l.id desc limit ${q.limit + 1}`,
        )
      ).rows as Raw[];
      const page = found.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map(priceList),
        next_cursor:
          found.length > q.limit && last
            ? Buffer.from(`${last.created_cursor as string}|${last.id as string}`, "utf8").toString(
                "base64url",
              )
            : null,
      };
    });
  }

  create(actor: Actor, at: Date, body: PriceListCreateIn) {
    return this.step(actor, at, (tx) =>
      tx.execute(
        sql`select core.create_price_list(${body.contract_id ?? null}::uuid, ${body.effective_on}::date,
              ${JSON.stringify(body.prices)}::jsonb, ${JSON.stringify(body.fees ?? {})}::jsonb, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  approve(actor: Actor, at: Date, id: string) {
    return this.step(actor, at, (tx) =>
      tx.execute(
        sql`select core.approve_price_list(${id}::uuid, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  private async step(
    actor: Actor,
    at: Date,
    call: (tx: Tx) => Promise<{ rows: unknown[] }>,
  ): Promise<PriceListOut> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const { id } = (await call(tx)).rows[0] as { id: string };
        const r = await tx.execute(
          sql`select ${columns(at)} from ${FROM} where l.id = ${id}::uuid`,
        );
        return priceList(r.rows[0] as Raw);
      });
    } catch (error) {
      throw priceListErrorOf(error) ?? error;
    }
  }
}
