import { bankNormalize, isStorableTimestamp } from "@fastgo/domain";
import { sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { TIMED_CURSOR } from "../http/cursor.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type {
  BankCandidateListOut,
  BankEntry,
  BankLineListOut,
  BankLineOut,
  BankLineQuery,
  BankPort,
  BankStatementImportedOut,
  BankStatementListOut,
  BankStatementOut,
} from "./bank.service.ts";

type Json = Record<string, unknown>;

/** The field each state conflict of 0176 is answered on. */
const CONFLICT_FIELDS: Record<string, string> = {
  alreadyImported: "file",
  notLast: "statement",
  linesDecided: "statement",
  notToMatch: "line",
  notDecided: "line",
};

/** What the definers of 0176 raise, as the API's own error; the rest is `definerErrorOf`'s. */
const bankErrorOf = (error: unknown): ApiError | undefined => {
  const code = pgCode(error);
  const hint = pgHint(error) ?? "";
  if (code === "40001" && Object.hasOwn(CONFLICT_FIELDS, hint))
    return new ApiError("STATE_CONFLICT", [{ name: CONFLICT_FIELDS[hint]!, reason: hint }]);
  if (code === "22023" && (hint === "notMatchable" || hint === "sumDiffers"))
    return new ApiError("RULE_REFUSED", [{ name: "payment_ids", reason: hint }]);
  return definerErrorOf(error);
};

const encode = (text: string): string => Buffer.from(text, "utf8").toString("base64url");
const decode = (cursor: string): string => Buffer.from(cursor, "base64url").toString("utf8");
const DAY_CURSOR = /^(\d{4}-\d{2}-\d{2})\|(\d{1,18})$/;

/**
 * R-I: the references the import may match with, reduced by `bankNormalize`, read under RLS in the import's transaction. Only payments of
 * an amount and a day the file can reach; the definer judges again that each one can be matched.
 */
async function referencesFor(tx: Tx, e: BankEntry): Promise<Record<string, string>> {
  const amounts = [...new Set(e.lines.map((l) => l.amount_millimes).filter((a) => a > 0))];
  const days = e.lines.map((l) => l.day).sort();
  const r = await tx.execute(
    sql`select p.id, p.reference from gestion.payments p
         where p.source = 'manual' and p.method in ('transfer', 'check') and p.canceled_at is null
           and p.amount_millimes in (select value::bigint from jsonb_array_elements_text(${JSON.stringify(amounts)}::jsonb))
           and p.paid_on between ${days[0]}::date - 45 and ${days[days.length - 1]}::date + 7
           and not exists (select 1 from gestion.bank_line_payments b where b.payment_id = p.id)`,
  );
  const refs: Record<string, string> = {};
  for (const row of r.rows as { id: string; reference: string }[]) {
    const key = bankNormalize(row.reference);
    if (key.length >= 5 && /\d/.test(key)) refs[row.id] = key;
  }
  return refs;
}

/** Every write is a definer of 0176 under the actor (RV-21); the app login writes nothing in the tables. */
export class BankRepo implements BankPort {
  constructor(private readonly db: Db) {}

  private async call<T>(actor: Actor, run: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.db.withActor(actor, run);
    } catch (error) {
      throw bankErrorOf(error) ?? error;
    }
  }

  private async value<T>(tx: Tx, query: SQL): Promise<T> {
    return ((await tx.execute(query)).rows[0] as { r: T }).r;
  }

  private one<T>(actor: Actor, query: SQL): Promise<T> {
    return this.call(actor, (tx) => this.value<T>(tx, query));
  }

  import(actor: Actor, e: BankEntry): Promise<BankStatementImportedOut> {
    return this.call(actor, async (tx) => {
      const refs = await referencesFor(tx, e);
      return this.value<BankStatementImportedOut>(
        tx,
        sql`select gestion.import_bank_statement(${e.account}, ${e.accountKey}, ${e.fileName}, ${e.sha256}, ${JSON.stringify(e.columns)}::jsonb,
              ${JSON.stringify(e.lines)}::jsonb, ${JSON.stringify(e.skipped)}::jsonb, ${JSON.stringify(refs)}::jsonb,
              ${e.at.toISOString()}::timestamptz) as r`,
      );
    });
  }

  remove(actor: Actor, id: string, at: Date): Promise<boolean> {
    return this.one(
      actor,
      sql`select gestion.remove_bank_statement(${id}::uuid, ${at.toISOString()}::timestamptz) as r`,
    );
  }

  async statements(
    actor: Actor,
    q: { cursor?: string; limit: number },
  ): Promise<BankStatementListOut | "badCursor"> {
    let afterAt: string | null = null;
    let afterId: string | null = null;
    if (q.cursor) {
      const m = TIMED_CURSOR.exec(decode(q.cursor));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor";
      [afterAt, afterId] = [m[1]!, m[2]!];
    }
    const rows = await this.one<Json[]>(
      actor,
      sql`select gestion.list_bank_statements(${afterAt}::timestamptz, ${afterId}::uuid, ${q.limit + 1}::integer) as r`,
    );
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(({ _c, ...item }) => {
        void _c;
        return item as BankStatementOut;
      }),
      next_cursor:
        rows.length > q.limit && last ? encode(`${last._c as string}|${last.id as string}`) : null,
    };
  }

  async lines(actor: Actor, q: BankLineQuery): Promise<BankLineListOut | "badCursor"> {
    let afterDay: string | null = null;
    let afterSeq: string | null = null;
    if (q.cursor) {
      const m = DAY_CURSOR.exec(decode(q.cursor));
      if (!m || !isStorableTimestamp(`${m[1]}T00:00:00Z`)) return "badCursor";
      [afterDay, afterSeq] = [m[1]!, m[2]!];
    }
    const found = await this.one<{ items: Json[]; counts: BankLineListOut["counts"] }>(
      actor,
      sql`select gestion.list_bank_lines(${q.state ?? null}, ${q.statement_id ?? null}::uuid, ${q.account ?? null}, ${q.from ?? null}::date,
            ${q.to ?? null}::date, ${afterDay}::date, ${afterSeq}::bigint, ${q.limit + 1}::integer) as r`,
    );
    const page = found.items.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(({ _day, _seq, ...item }) => {
        void _day;
        void _seq;
        return item as BankLineOut;
      }),
      next_cursor:
        found.items.length > q.limit && last
          ? encode(`${last._day as string}|${last._seq as string}`)
          : null,
      counts: found.counts,
    };
  }

  async candidates(
    actor: Actor,
    id: string,
    q: string | null,
  ): Promise<BankCandidateListOut | null> {
    const rows = await this.one<BankCandidateListOut["items"] | null>(
      actor,
      sql`select gestion.bank_line_candidates(${id}::uuid, ${q}, 101) as r`,
    );
    return rows === null ? null : { items: rows.slice(0, 100), truncated: rows.length > 100 };
  }

  match(actor: Actor, id: string, payments: string[], at: Date): Promise<BankLineOut | null> {
    return this.one(
      actor,
      sql`select gestion.match_bank_line(${id}::uuid, array(select jsonb_array_elements_text(${JSON.stringify(payments)}::jsonb))::uuid[],
            ${at.toISOString()}::timestamptz) as r`,
    );
  }

  setAside(actor: Actor, id: string, reason: string, at: Date): Promise<BankLineOut | null> {
    return this.one(
      actor,
      sql`select gestion.set_aside_bank_line(${id}::uuid, ${reason}, ${at.toISOString()}::timestamptz) as r`,
    );
  }

  reopen(actor: Actor, id: string, at: Date): Promise<BankLineOut | null> {
    return this.one(
      actor,
      sql`select gestion.reopen_bank_line(${id}::uuid, ${at.toISOString()}::timestamptz) as r`,
    );
  }
}
