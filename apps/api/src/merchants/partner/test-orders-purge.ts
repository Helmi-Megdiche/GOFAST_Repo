import { sql } from "drizzle-orm";
import type { Db } from "../../db/index.ts";
import { PROVISIONAL } from "../../provisional.ts";

/** XA3 (PRO-07): erases the test orders older than `testOrderDays` (login `fastgo_worker`). Returns how many. */
export async function purgeTestOrders(db: Db, now: () => Date = () => new Date()): Promise<number> {
  const before = new Date(now().getTime() - PROVISIONAL.testOrderDays * 86_400_000);
  return db.withWorker(async (tx) => {
    const r = await tx.execute(
      sql`delete from core.partner_test_orders where created_at < ${before.toISOString()}::timestamptz returning id`,
    );
    return r.rows.length;
  });
}
