import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";

type Due = { order_id: string; leg: string };

/**
 * R303, BO-15: the orders due for an offer (`again`: after a refusal or a timeout; else the first one), each in its own short transaction
 * (`core.dispatch_offer_order`), so that no order is held while the others are worked. An order that fails is counted and the others go on.
 */
export async function offerDueOrders(
  db: Db,
  again: boolean,
  now: () => Date,
): Promise<{ offered: number; nobody: number; skipped: number }> {
  const due = await db.withWorker(async (tx) => {
    const r = await tx.execute(
      sql`select order_id, leg from core.dispatch_offers_due(${now().toISOString()}::timestamptz) where again = ${again}`,
    );
    return r.rows as Due[];
  });
  const counts = { offered: 0, nobody: 0, skipped: 0 };
  for (const o of due) {
    try {
      const done = await db.withWorker(async (tx) => {
        const r = await tx.execute(
          sql`select core.dispatch_offer_order(${o.order_id}::uuid, ${o.leg}, ${again}, ${now().toISOString()}::timestamptz) as r`,
        );
        return (r.rows as { r: "offered" | "nobody" | "skipped" }[])[0]!.r;
      });
      // `skipped` here is not a failure: the order is no longer due, or somebody else holds it
      if (done !== "skipped") counts[done] += 1;
    } catch {
      counts.skipped += 1;
    }
  }
  return counts;
}
