import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";

/** PROVISIONAL (BOR4): the worker looks for waiting orders every minute, the unit of the two delays. */
export const CONFIRMATION_ALERT_EVERY_MS = 60_000;

export type ConfirmationAlertCounts = {
  alerts: number;
  /** Orders whose alert failed in this pass and was skipped (their own savepoint); present only when there were some. */
  skipped?: number;
};

/**
 * R210: one pass of the worker (login `fastgo_worker`, which may only execute `core.run_confirmation_alerts`). Every order still `received`
 * after the delay of its service (`confirm_alert_express_minutes`, else `confirm_alert_standard_minutes`) raises one alert for the agents.
 * The clock is the worker's, passed to the definer (RV-08). A second pass writes nothing new.
 */
export async function runConfirmationAlerts(
  db: Db,
  now: () => Date = () => new Date(),
): Promise<ConfirmationAlertCounts> {
  return db.withWorker(async (tx) => {
    const r = await tx.execute(
      sql`select core.run_confirmation_alerts(${now().toISOString()}::timestamptz) as r`,
    );
    const c = (r.rows as { r: Record<string, unknown> }[])[0]!.r;
    return {
      alerts: Number(c.alerts),
      ...(Number(c.skipped) > 0 ? { skipped: Number(c.skipped) } : {}),
    };
  });
}
