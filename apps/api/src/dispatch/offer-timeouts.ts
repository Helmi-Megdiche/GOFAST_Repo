import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";

/** PROVISIONAL (GH-296, slice 5): the worker looks at the offers every 10 s, well below the delay of an offer (G-32, 120 s). */
export const OFFER_TIMEOUT_EVERY_MS = 10_000;

export type OfferTimeoutCounts = {
  expired: number;
  reoffered: number;
  alerts: number;
  /** Orders whose work failed in this pass and was skipped (their own savepoint); present only when there were some. */
  skipped?: number;
};

/**
 * R303: one pass of the worker (login `fastgo_worker`, which may only execute `core.run_offer_timeouts`). Every pickup offer past its end
 * expires, an order whose last offer was refused or expired goes to the next eligible driver, and an order with `mission_refusals_alert`
 * refusals raises one alert for logistics. The clock is the worker's, passed to the definer (RV-08). A second pass writes nothing new.
 */
export async function runOfferTimeouts(
  db: Db,
  now: () => Date = () => new Date(),
): Promise<OfferTimeoutCounts> {
  return db.withWorker(async (tx) => {
    const r = await tx.execute(
      sql`select core.run_offer_timeouts(${now().toISOString()}::timestamptz) as r`,
    );
    const c = (r.rows as { r: Record<string, unknown> }[])[0]!.r;
    return {
      expired: Number(c.expired),
      reoffered: Number(c.reoffered),
      alerts: Number(c.alerts),
      ...(Number(c.skipped) > 0 ? { skipped: Number(c.skipped) } : {}),
    };
  });
}
