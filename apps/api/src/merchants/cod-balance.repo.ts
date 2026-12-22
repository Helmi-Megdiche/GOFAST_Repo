import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { codPayoutErrorOf } from "./cod-payouts.repo.ts";
import type { CodBalanceOut, CodBalancePort, CodBalanceQuery } from "./cod-balance.service.ts";
import { nameCursorOf, readNameCursor } from "./name-cursor.ts";

type Item = CodBalanceOut["items"][number];
type Raw = Omit<CodBalanceOut, "payout_on" | "next_cursor">;

/** MER9: one call of `gestion.cod_balance` (0077) under the actor, which gives up to one company more than the page. */
export class CodBalanceRepo implements CodBalancePort {
  constructor(private readonly db: Db) {}

  async get(actor: Actor, at: Date, q: CodBalanceQuery): Promise<CodBalanceOut | "badCursor"> {
    const after = q.cursor ? readNameCursor(q.cursor) : null;
    if (q.cursor && !after) return "badCursor";
    try {
      const raw = await this.db.withActor(actor, async (tx) => {
        const call = sql`select gestion.cod_balance(${q.payoutOn}::date, ${at.toISOString()}::timestamptz,
          ${q.companyId ?? null}::uuid, ${after?.[0] ?? null}, ${after?.[1] ?? null}::uuid, ${q.limit}) as balance`;
        return (await tx.execute(call)).rows[0]!.balance as Raw;
      });
      const items: Item[] = raw.items.slice(0, q.limit);
      const last = items[items.length - 1];
      return {
        payout_on: q.payoutOn,
        ...raw,
        items,
        next_cursor:
          raw.items.length > q.limit && last
            ? nameCursorOf(last.company_name, last.company_id)
            : null,
      };
    } catch (error) {
      throw codPayoutErrorOf(error) ?? error;
    }
  }
}
