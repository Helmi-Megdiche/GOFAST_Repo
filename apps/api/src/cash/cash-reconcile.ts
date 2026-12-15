import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";

/** PROVISIONAL (plan #234, approved by Helmi 15 Dec 2026): the worker looks for late handovers every hour. */
export const CASH_RECONCILE_EVERY_MS = 60 * 60 * 1000;

/**
 * R304: one pass of the worker (login `fastgo_worker`, which may only execute `gestion.reconcile_cash`): every `open` or `declared` session past its
 * handover time gets one `cashNotRemitted` alert for logistics. The clock is the worker's, passed to the definer (RV-08). A second pass writes
 * nothing new (the alert's dedupe key). Returns how many alerts it raised.
 */
export async function runCashReconcile(
  db: Db,
  now: () => Date = () => new Date(),
): Promise<number> {
  return db.withWorker(async (tx) => {
    const r = await tx.execute(
      sql`select gestion.reconcile_cash(${now().toISOString()}::timestamptz) as n`,
    );
    return Number((r.rows as { n: unknown }[])[0]!.n);
  });
}
