import { sql } from "drizzle-orm";
import type { Redis } from "../auth/redis.ts";
import type { Db } from "../db/index.ts";
import { LIVE_TOPIC, type Audience } from "./publish.ts";

export const LIVE_CHANNEL = "fastgo:live";
export const LIVE_ENDED_CHANNEL = "fastgo:live:ended";

type Row = {
  id: string;
  created_at: Date | string;
  payload: { name?: string; data?: Record<string, unknown>; audience?: Audience };
};

/**
 * One pass over the pending live rows of the outbox: publish each to Redis (`fastgo:live`), then mark it processed and empty its
 * payload (0006). A publish that fails throws: the transaction rolls back and the rows stay pending (at least once).
 * Returns how many rows were published.
 */
export async function runLiveOutbox(db: Db, redis: Pick<Redis, "publish">): Promise<number> {
  return db.withWorker(async (tx) => {
    const rows = (
      await tx.execute(sql`
        select id, created_at, payload from core.outbox
         where topic = ${LIVE_TOPIC} and processed_at is null
         order by created_at, id limit 100 for update skip locked`)
    ).rows as Row[];
    for (const row of rows) {
      await redis.publish(
        LIVE_CHANNEL,
        JSON.stringify({
          id: row.id,
          name: row.payload.name,
          at: new Date(row.created_at).toISOString(),
          data: row.payload.data ?? {},
          audience: row.payload.audience ?? {},
        }),
      );
      await tx.execute(
        sql`update core.outbox set attempts = attempts + 1, processed_at = now(), payload = '{}'::jsonb where id = ${row.id}`,
      );
    }
    return rows.length;
  });
}
