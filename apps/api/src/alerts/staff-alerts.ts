import { CLAIM_REPLY_DELAY_HOURS, VEHICLE_PAPER_ALERT_DAYS } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { PROVISIONAL } from "../provisional.ts";

/** PROVISIONAL (RA7): the worker raises and closes the alerts of staff every minute, the unit of the delay of R407. */
export const STAFF_ALERTS_EVERY_MS = 60_000;

export type StaffAlertCounts = {
  alerts: number;
  closed: number;
  /** Missions, price questions, claims or vehicle papers whose alert failed in this pass and was skipped (their own savepoint); present only when there were some. */
  skipped?: number;
};

/**
 * RA7 (R407, BO-01), R208, BO-16 (R804), GES-03: one pass of the worker (login `fastgo_worker`, which may only execute `core.run_staff_alerts`,
 * `core.run_weight_price_alerts`, `core.run_claim_answer_alerts` and `core.run_vehicle_paper_alerts`). It raises `proofMissing` for the deliveries whose proof never came,
 * `weightPriceWaiting` for the prices after weighing that hold a delivery and `claimAnswerLate` for the claims that wait too long for an
 * answer and `vehiclePaperEnding` (GES-03) for the insurance or inspection of a vehicle that ends soon, and closes the alerts whose subject is settled. The clock is the worker's (RV-08).
 */
export async function runStaffAlerts(
  db: Db,
  now: () => Date = () => new Date(),
): Promise<StaffAlertCounts> {
  return db.withWorker(async (tx) => {
    const at = now().toISOString();
    const r = await tx.execute(
      sql`select core.run_staff_alerts(${at}::timestamptz, ${PROVISIONAL.proofMissingMinutes * 60}::integer,
                                       ${PROVISIONAL.offlineCheckHours * 3600}::integer) as r`,
    );
    const w = await tx.execute(
      sql`select core.run_weight_price_alerts(${at}::timestamptz, ${PROVISIONAL.weightPriceSilenceHours * 3600}::integer) as r`,
    );
    const c = await tx.execute(
      sql`select core.run_claim_answer_alerts(${at}::timestamptz, ${CLAIM_REPLY_DELAY_HOURS * 3600}::integer) as r`,
    );
    const v = await tx.execute(
      sql`select core.run_vehicle_paper_alerts(${at}::timestamptz, ${VEHICLE_PAPER_ALERT_DAYS.first}::integer,
                                               ${VEHICLE_PAPER_ALERT_DAYS.last}::integer) as r`,
    );
    const passes = [r, w, c, v].map((x) => (x.rows as { r: Record<string, unknown> }[])[0]!.r);
    const sum = (key: keyof StaffAlertCounts) => passes.reduce((n, c) => n + Number(c[key]), 0);
    const skipped = sum("skipped");
    return { alerts: sum("alerts"), closed: sum("closed"), ...(skipped > 0 ? { skipped } : {}) };
  });
}
