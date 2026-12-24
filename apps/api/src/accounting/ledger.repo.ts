import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { pgCode } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { LedgerPort } from "./ledger.service.ts";

/** XA9: one call of a definer of 0137, which checks the role itself (42501 = 403). One statement, so one snapshot. */
export class LedgerRepo implements LedgerPort {
  constructor(private readonly db: Db) {}

  journal(actor: Actor, q: Parameters<LedgerPort["journal"]>[1]) {
    return this.call<Awaited<ReturnType<LedgerPort["journal"]>>>(
      actor,
      sql`select gestion.accounting_journal(${q.from}::date, ${q.to}::date, ${q.journal}::text, ${q.after?.day ?? null}::date,
            ${q.after?.seq ?? null}::bigint, ${q.after?.entry ?? null}::text, ${q.limit}::integer) as body`,
    );
  }

  ledger(actor: Actor, q: Parameters<LedgerPort["ledger"]>[1]) {
    return this.call<Awaited<ReturnType<LedgerPort["ledger"]>>>(
      actor,
      sql`select gestion.accounting_ledger(${q.account}::text, ${q.from}::date, ${q.to}::date, ${q.after?.day ?? null}::date,
            ${q.after?.seq ?? null}::bigint, ${q.after?.entry ?? null}::text, ${q.limit}::integer) as body`,
    );
  }

  private async call<T>(actor: Actor, query: SQL): Promise<T> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = await tx.execute(query);
        return (r.rows[0] as { body: T }).body;
      });
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }
}
