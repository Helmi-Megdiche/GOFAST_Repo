import { isStorableTimestamp } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Db } from "../../db/index.ts";
import { TIMED_CURSOR } from "../../http/cursor.ts";
import type { Actor } from "../../http/session.ts";
import { definerErrorOf } from "../../orders/orders.repo.ts";
import { PROVISIONAL } from "../../provisional.ts";
import type {
  PartnerOrderList,
  PartnerOrderOut,
  TestOrdersPort,
} from "./partner-orders.service.ts";

type Raw = Record<string, unknown>;

/** The test orders (`core.partner_test_orders`): read under RLS (the company's own), written by `core.record_test_order` only. */
export class PartnerOrdersRepo implements TestOrdersPort {
  constructor(private readonly db: Db) {}

  private async first(
    actor: Actor,
    where: ReturnType<typeof sql>,
  ): Promise<PartnerOrderOut | null> {
    const r = await this.db.withActor(actor, (tx) =>
      tx.execute(sql`select answer from core.partner_test_orders where ${where}`),
    );
    return ((r.rows[0] as Raw | undefined)?.answer as PartnerOrderOut | undefined) ?? null;
  }

  byScope(actor: Actor, scope: string) {
    return this.first(actor, sql`scope = ${scope}`);
  }

  get(actor: Actor, id: string) {
    return this.first(actor, sql`id = ${id}::uuid`);
  }

  async record(actor: Actor, scope: string, order: PartnerOrderOut, at: Date) {
    try {
      const r = await this.db.withActor(actor, (tx) =>
        tx.execute(
          sql`select core.record_test_order(${scope}, ${order.id}::uuid, ${JSON.stringify(order)}::jsonb,
                ${at.toISOString()}::timestamptz, ${PROVISIONAL.testOrdersKept}::integer) as answer`,
        ),
      );
      return (r.rows[0] as { answer: PartnerOrderOut }).answer;
    } catch (error) {
      throw definerErrorOf(error) ?? error;
    }
  }

  /** `listTestOrders` (the merchant space): the latest ones. */
  async latest(actor: Actor): Promise<PartnerOrderOut[]> {
    const page = await this.list(actor, { limit: PROVISIONAL.testOrdersListed });
    return page === "badCursor" ? [] : page.items;
  }

  async list(
    actor: Actor,
    q: { cursor?: string; limit: number },
  ): Promise<PartnerOrderList | "badCursor"> {
    let after = sql`true`;
    if (q.cursor) {
      const m = TIMED_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor";
      after = sql`(created_at, id) < (${m[1]!}::timestamptz, ${m[2]!}::uuid)`;
    }
    const rows = (
      await this.db.withActor(actor, (tx) =>
        tx.execute(sql`
          select answer, id, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
            from core.partner_test_orders where ${after}
           order by created_at desc, id desc limit ${q.limit + 1}`),
      )
    ).rows as Raw[];
    const items = rows.slice(0, q.limit);
    const last = items.at(-1);
    return {
      items: items.map((r) => r.answer as PartnerOrderOut),
      next_cursor:
        rows.length > q.limit && last
          ? Buffer.from(`${last.at as string}|${last.id as string}`, "utf8").toString("base64url")
          : null,
    };
  }
}
