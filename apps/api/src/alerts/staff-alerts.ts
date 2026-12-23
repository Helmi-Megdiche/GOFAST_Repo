import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { PROVISIONAL } from "../provisional.ts";

/** PROVISIONAL (RA7): the worker raises and closes the alerts of staff every minute, the unit of the delay of R407. */
export const STAFF_ALERTS_EVERY_MS = 60_000;

export type StaffAlertCounts = {
  alerts: number;
  closed: number;
  /** Missions whose alert failed in this pass and was skipped (their own savepoint); present only when there were some. */
  skipped?: number;
};

/**
 * RA7 (R407, BO-01): one pass of the worker (login `fastgo_worker`, which may only execute `core.run_staff_alerts`). It raises
 * `proofMissing` for the deliveries whose proof never came and closes the alerts whose subject is settled. The clock is the worker's (RV-08).
 */
export async function runStaffAlerts(
  db: Db,
  now: () => Date = () => new Date(),
): Promise<StaffAlertCounts> {
  return db.withWorker(async (tx) => {
    const r = await tx.execute(
      sql`select core.run_staff_alerts(${now().toISOString()}::timestamptz, ${PROVISIONAL.proofMissingMinutes * 60}::integer,
                                       ${PROVISIONAL.offlineCheckHours * 3600}::integer) as r`,
    );
    const c = (r.rows as { r: Record<string, unknown> }[])[0]!.r;
    return {
      alerts: Number(c.alerts),
      closed: Number(c.closed),
      ...(Number(c.skipped) > 0 ? { skipped: Number(c.skipped) } : {}),
    };
  });
}
