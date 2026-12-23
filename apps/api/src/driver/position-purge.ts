import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";

/** PROVISIONAL (not in the cahier): the worker purges the old positions every hour. */
export const POSITION_PURGE_EVERY_MS = 60 * 60 * 1000;
/**
 * D9 (`reponses-gofast.md`, PROVISIONAL): a position is kept 90 days from the time the phone took it, then deleted. The policy of 0046 holds
 * the same bound: the worker sees and deletes a point older than that and nothing else.
 */
export const POSITION_KEEP_DAYS = 90;

/**
 * Deletes the positions taken more than `POSITION_KEEP_DAYS` ago (login `fastgo_worker`). Returns how many. Nothing of a position is read or logged.
 * The choices of automatic dispatch of that age go too (BO-15, 0132: a distance says where a driver was).
 */
export async function purgeOldPositions(
  db: Db,
  now: () => Date = () => new Date(),
): Promise<number> {
  return db.withWorker(async (tx) => {
    const cutoff = new Date(now().getTime() - POSITION_KEEP_DAYS * 24 * 60 * 60 * 1000);
    const r = await tx.execute(
      sql`delete from core.driver_positions where occurred_at < ${cutoff.toISOString()}::timestamptz returning id`,
    );
    await tx.execute(
      sql`delete from core.auto_dispatch_choices where decided_at < ${cutoff.toISOString()}::timestamptz`,
    );
    return r.rows.length;
  });
}
