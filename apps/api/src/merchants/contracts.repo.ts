import { isStorableTimestamp } from "@fastgo/domain";
import { sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type {
  ContractCreateIn,
  ContractListOut,
  ContractListQuery,
  ContractOut,
  ContractsPort,
} from "./contracts.service.ts";

type Raw = Record<string, unknown>;

/** `created_at|id`, the timestamp with microseconds in UTC so no precision is lost. */
const CURSOR = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)\|([0-9a-f-]{36})$/;

/**
 * What the definers of 0068 raise, as the API's own error: P0002 unknown company or contract, 55000 a state that does not allow the step
 * (hint notDraft / companyClosed, 409), 22023 an input the service let through.
 */
export const contractErrorOf = (error: unknown): ApiError | undefined => {
  const code = pgCode(error);
  const hint = pgHint(error);
  if (code === "55000")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: hint ?? "stale" }]);
  if (code === "22023" && hint === "invalid")
    return new ApiError("VALIDATION_FAILED", [
      { name: "credit_limit_millimes", reason: "invalid" },
    ]);
  return definerErrorOf(error);
};

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());

const COLUMNS = sql`k.id, k.company_id, co.legal_name as company_name, k.status, k.credit_limit_millimes, k.payment_terms_days, k.cod_cycle, k.cod_offsets_overdue,
  k.created_by, k.created_at, k.approved_by, k.approved_at, k.ended_at,
  to_char(k.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_cursor`;
const FROM = sql`core.contracts k join core.companies co on co.id = k.company_id`;

const contract = (r: Raw): ContractOut => ({
  id: r.id as string,
  company_id: r.company_id as string,
  company_name: r.company_name as string,
  status: r.status as ContractOut["status"],
  credit_limit_millimes: Number(r.credit_limit_millimes),
  payment_terms_days: Number(r.payment_terms_days),
  cod_cycle: r.cod_cycle as ContractOut["cod_cycle"],
  cod_offsets_overdue: r.cod_offsets_overdue as boolean,
  created_by: r.created_by as string,
  created_at: iso(r.created_at)!,
  approved_by: (r.approved_by as string | null) ?? null,
  approved_at: iso(r.approved_at),
  ended_at: iso(r.ended_at),
});

const read = async (tx: Tx, id: string): Promise<ContractOut> =>
  contract(
    (await tx.execute(sql`select ${COLUMNS} from ${FROM} where k.id = ${id}::uuid`)).rows[0] as Raw,
  );

/** MER1: reads under the actor (RLS, and the company written in the query too); every step runs with its definer (0068) and the read of its result in one transaction. */
export class ContractsRepo implements ContractsPort {
  constructor(private readonly db: Db) {}

  async list(actor: Actor, q: ContractListQuery): Promise<ContractListOut | "badCursor"> {
    const conds: SQL[] = [
      actor.role === "merchant" ? sql`k.company_id = ${actor.accountId}::uuid` : sql`true`,
    ];
    if (q.status?.length)
      conds.push(
        sql`k.status in (${sql.join(
          q.status.map((s) => sql`${s}`),
          sql`, `,
        )})`,
      );
    if (q.companyId) conds.push(sql`k.company_id = ${q.companyId}::uuid`);
    if (q.cursor) {
      const m = CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor";
      conds.push(sql`(k.created_at, k.id) < (${m[1]}::timestamptz, ${m[2]}::uuid)`);
    }
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select ${COLUMNS} from ${FROM} where ${sql.join(conds, sql` and `)}
              order by k.created_at desc, k.id desc limit ${q.limit + 1}`,
        )
      ).rows as Raw[];
      const page = found.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map(contract),
        next_cursor:
          found.length > q.limit && last
            ? Buffer.from(`${last.created_cursor as string}|${last.id as string}`, "utf8").toString(
                "base64url",
              )
            : null,
      };
    });
  }

  create(actor: Actor, at: Date, body: ContractCreateIn) {
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select core.create_contract(${body.company_id}::uuid, ${body.credit_limit_millimes}::bigint, ${body.payment_terms_days}::integer,
                                        ${body.cod_cycle}, ${body.cod_offsets_overdue ?? false}::boolean, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  approve(actor: Actor, at: Date, id: string) {
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select core.approve_contract(${id}::uuid, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  private async step(
    actor: Actor,
    call: (tx: Tx) => Promise<{ rows: unknown[] }>,
  ): Promise<ContractOut> {
    try {
      return await this.db.withActor(actor, async (tx) =>
        read(tx, ((await call(tx)).rows[0] as { id: string }).id),
      );
    } catch (error) {
      throw contractErrorOf(error) ?? error;
    }
  }
}
