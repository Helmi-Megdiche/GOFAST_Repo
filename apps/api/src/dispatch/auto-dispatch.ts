import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { PROVISIONAL } from "../provisional.ts";

export type AutoDispatchCounts = {
  offered: number;
  /** Waiting orders the pass found no driver for. */
  nobody: number;
  alerts: number;
  closed: number;
  skipped: number;
};

/**
 * BO-15 (XA6): one pass of the worker (`core.run_auto_dispatch`, login `fastgo_worker`): the first offer of each waiting order the setting
 * `auto_dispatch_lead_minutes` lets the server take, the `noDriverFound` alert, and the closing of those alerts. The offers after a refusal or
 * a timeout are `runOfferTimeouts`'s. The clock is the worker's (RV-08).
 */
export async function runAutoDispatch(
  db: Db,
  now: () => Date = () => new Date(),
): Promise<AutoDispatchCounts> {
  return db.withWorker(async (tx) => {
    const r = await tx.execute(
      sql`select core.run_auto_dispatch(${now().toISOString()}::timestamptz, ${PROVISIONAL.noDriverAlertMinutes * 60}) as r`,
    );
    return (r.rows as { r: AutoDispatchCounts }[])[0]!.r;
  });
}
