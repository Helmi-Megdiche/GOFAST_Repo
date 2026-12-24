import { sql, type SQL } from "drizzle-orm";
import { pgCode, pgHint } from "../db/retry.ts";
import { isStorableTimestamp, type CashSessionStatus } from "@fastgo/domain";
import type { Db, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type {
  CashListQuery,
  CashPort,
  CashSessionDetailOut,
  CashSessionListOut,
  CashSessionOut,
  CashWrite,
  LockedCash,
  MissionCashEntry,
  MissionCashOut,
} from "./cash.service.ts";
import { TIMED_CURSOR } from "../http/cursor.ts";

type Json = Record<string, unknown>;

/** The state a stale `from` names, per step: the reason the contract gives for that step's 409. */
const STALE_REASON: Record<CashWrite["action"], string> = {
  declare: "notOpen",
  count: "notDeclared",
  confirm: "notCounted",
  resolve: "notPending",
};

/**
 * What a definer or a constraint of 0035 raises, as the API's own error (RV-22: the service answers first, this is the net).
 * 40001 is a wrong `from` (a lost race); the other codes are `definerErrorOf`'s.
 */
export const cashErrorOf = (error: unknown, action?: CashWrite["action"]): ApiError | undefined => {
  const e = error as {
    code?: string;
    constraint?: string;
    cause?: { code?: string; constraint?: string };
  };
  const code = e.cause?.code ?? e.code;
  const constraint = e.cause?.constraint ?? e.constraint;
  if (code === "23505" && constraint === "cash_sessions_one_open")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: "alreadyOpen" }]);
  // R705, CC2: the table refuses a resolver who counted, for any writer; the service answers SAME_ACTOR first.
  if (code === "23514" && constraint === "cash_sessions_other_resolver")
    return new ApiError("SAME_ACTOR");
  if (code === "40001")
    return new ApiError("STATE_CONFLICT", [
      { name: "status", reason: action ? STALE_REASON[action] : "stale" },
    ]);
  // 22023: the definer's own input check (a gap without a reason, a blank reason, a negative amount) after the service's.
  if (code === "22023")
    return new ApiError("RULE_REFUSED", [{ name: "reason", reason: "invalid" }]);
  return definerErrorOf(error);
};

/**
 * What `gestion.enter_mission_cash` (0054) refuses, by the hint it puts on the error: the states are 409, the missing amount or reason 422, the
 * missing note 400 (the contract's table). Anything else is `definerErrorOf`'s (P0002: unknown or another driver's mission, 404).
 */
export const missionCashErrorOf = (error: unknown): ApiError | undefined => {
  const hint = pgHint(error);
  const code = pgCode(error);
  if (code === "55000" && hint === "notFinished")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: "notFinished" }]);
  if (code === "40001" && (hint === "notOpen" || hint === "alreadyEntered"))
    return new ApiError("STATE_CONFLICT", [
      { name: hint === "notOpen" ? "status" : "mission_id", reason: hint },
    ]);
  // XA10: the cash was collected in a closed month; the driver reads it as a session that is no longer open.
  if (code === "22023" && hint === "monthClosed")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: "notOpen" }]);
  if (code === "22023" && hint === "noCash")
    return new ApiError("RULE_REFUSED", [{ name: "collected_millimes", reason: "noCash" }]);
  if (code === "22023" && hint === "reasonRequired")
    return new ApiError("RULE_REFUSED", [{ name: "reason", reason: "reasonRequired" }]);
  if (code === "22023" && hint === "noteRequired")
    return new ApiError("VALIDATION_FAILED", [{ name: "reason_note", reason: "required" }]);
  if (code === "22023" && hint === "invalid")
    return new ApiError("VALIDATION_FAILED", [{ name: "collected_millimes", reason: "invalid" }]);
  return definerErrorOf(error);
};

const lockedOf = (j: Json): LockedCash => {
  const totals = j.totals as Json;
  return {
    id: j.id as string,
    status: j.status as CashSessionStatus,
    driverId: j.driver_id as string,
    countedBy: (j.counted_by as string | null) ?? null,
    expectedMillimes: Number(j.expected_millimes),
    gapMillimes: j.gap_millimes == null ? null : Number(j.gap_millimes),
    totalMillimes: Number(totals.total_millimes),
    driverAnswerDueAt:
      j.driver_answer_due_at == null ? null : Date.parse(j.driver_answer_due_at as string),
    driverConfirmedAt: (j.driver_confirmed_at as string | null) ?? null,
    settledWithoutDriver: j.settled_without_driver === true,
  };
};

const first = async (tx: Tx, query: SQL): Promise<Json> =>
  ((await tx.execute(query)).rows as { r: Json }[])[0]!.r;

/** The cash routes' storage. Every call runs under the actor; the rights and the locks are the definers' (0034), the decisions the service's. */
export class CashRepo implements CashPort {
  constructor(private readonly db: Db) {}

  async list(
    actor: Actor,
    q: CashListQuery,
    now: () => Date,
  ): Promise<CashSessionListOut | "badCursor"> {
    const conds: SQL[] = [sql`true`];
    if (q.status?.length)
      conds.push(
        sql`s.status in (${sql.join(
          q.status.map((s) => sql`${s}`),
          sql`, `,
        )})`,
      );
    if (q.driverId) conds.push(sql`s.driver_id = ${q.driverId}::uuid`);
    if (q.late !== undefined) {
      // The expression of `gestion.cash_session_json` (`late`): open or declared, and `at` is past the due time of the oldest entry (R304, D8).
      // `cash_due_at` is not the app's to call, so the same arithmetic is written here (the int test compares both); the per-row read of the
      // entries is kept on purpose: a page is at most maxPageSize rows, so a join or a view would add no speed.
      const late = sql`(s.status in ('open', 'declared') and exists (
          select 1 from gestion.cash_entries e where e.session_id = s.id
           having ${now().toISOString()}::timestamptz >= ((date(min(e.collected_at) at time zone 'Africa/Tunis') + 1)
                    + make_interval(hours => (select ps.cash_handover_cutoff_hour from core.pricing_settings ps))) at time zone 'Africa/Tunis'))`;
      conds.push(q.late ? late : sql`not ${late}`);
    }
    if (q.settledUnanswered !== undefined)
      conds.push(
        sql`(s.settled_without_driver and s.driver_confirmed_at is null) = ${q.settledUnanswered}`,
      );
    if (q.cursor) {
      const m = TIMED_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor";
      conds.push(sql`(s.opened_at, s.id) < (${m[1]}::timestamptz, ${m[2]}::uuid)`);
    }
    return this.run(actor, undefined, async (tx) => {
      // The RLS decides which sessions the caller sees; `read_cash_session` checks again and builds the answer (RV-15).
      const ids = (
        await tx.execute(
          sql`select s.id, to_char(s.opened_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_ts
                from gestion.cash_sessions s where ${sql.join(conds, sql` and `)}
               order by s.opened_at desc, s.id desc limit ${q.limit + 1}`,
        )
      ).rows as { id: string; cursor_ts: string }[];
      const page = ids.slice(0, q.limit);
      const items: CashSessionOut[] = [];
      for (const row of page) {
        // the list's items have no `entries` (CashSession, not CashSessionDetail)
        const session = await first(
          tx,
          sql`select gestion.read_cash_session(${row.id}::uuid, ${now().toISOString()}::timestamptz) as r`,
        );
        delete session.entries;
        items.push(session as CashSessionOut);
      }
      const last = page[page.length - 1];
      return {
        items,
        next_cursor:
          ids.length > q.limit && last
            ? Buffer.from(`${last.cursor_ts}|${last.id}`, "utf8").toString("base64url")
            : null,
      };
    });
  }

  read(actor: Actor, id: string, now: () => Date): Promise<CashSessionDetailOut | null> {
    return this.run(actor, undefined, async (tx) => {
      // A session the caller may not see is invisible to the RLS: null, so 404, the same as an unknown id (EX17).
      const seen = (
        await tx.execute(sql`select 1 as one from gestion.cash_sessions s where s.id = ${id}::uuid`)
      ).rows;
      if (seen.length === 0) return null;
      return (await first(
        tx,
        sql`select gestion.read_cash_session(${id}::uuid, ${now().toISOString()}::timestamptz) as r`,
      )) as CashSessionDetailOut;
    });
  }

  async enter(
    actor: Actor,
    mission: string,
    now: () => Date,
    entry: MissionCashEntry,
  ): Promise<MissionCashOut> {
    try {
      return await this.db.withActor(
        actor,
        async (tx) =>
          (await first(
            tx,
            sql`select gestion.enter_mission_cash(${mission}::uuid, ${now().toISOString()}::timestamptz, ${entry.collected}::bigint, ${entry.reason}, ${entry.note}) as r`,
          )) as MissionCashOut,
      );
    } catch (error) {
      throw missionCashErrorOf(error) ?? error;
    }
  }

  move(
    actor: Actor,
    id: string,
    now: () => Date,
    decide: (f: LockedCash, at: Date) => CashWrite,
  ): Promise<CashSessionOut> {
    let action: CashWrite["action"] | undefined;
    return this.run(
      actor,
      () => action,
      async (tx) => {
        // The lock first, the clock after it (R406); `decide` throws before the first write.
        const facts = lockedOf(
          await first(tx, sql`select gestion.lock_cash_session(${id}::uuid) as r`),
        );
        // ONE instant for the rule and the write: at the delay's boundary they cannot disagree.
        const instant = now();
        const w = decide(facts, instant);
        action = w.action;
        const at = sql`${instant.toISOString()}::timestamptz`;
        const from = w.from;
        const call =
          w.action === "declare"
            ? sql`gestion.declare_cash_handover(${id}::uuid, ${from}, ${w.declared}::bigint, ${at})`
            : w.action === "count"
              ? sql`gestion.count_cash_session(${id}::uuid, ${from}, ${w.counted}::bigint, ${w.reason}, ${at})`
              : w.action === "confirm"
                ? sql`gestion.confirm_cash_count(${id}::uuid, ${from}, ${w.agree}::boolean, ${w.reason}, ${at})`
                : sql`gestion.resolve_cash_gap(${id}::uuid, ${from}, ${w.decision}, ${w.reason}, ${at}, ${w.withoutDriver}::boolean)`;
        return (await first(tx, sql`select ${call} as r`)) as CashSessionOut;
      },
    );
  }

  private async run<T>(
    actor: Actor,
    action: (() => CashWrite["action"] | undefined) | undefined,
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.db.withActor(actor, fn);
    } catch (error) {
      throw cashErrorOf(error, action?.()) ?? error;
    }
  }
}
