import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { PROVISIONAL } from "../provisional.ts";

/** ESP-07: deletes the chat messages sent `chatKeepDays` ago or more (login `fastgo_worker`, 0157). Returns how many; no text is read. */
export async function purgeChatMessages(
  db: Db,
  now: () => Date = () => new Date(),
): Promise<number> {
  return db.withWorker(async (tx) => {
    const r = await tx.execute(
      sql`select core.purge_delivery_messages(${now().toISOString()}::timestamptz, ${PROVISIONAL.chatKeepDays}::integer) as n`,
    );
    return (r.rows[0] as { n: number }).n;
  });
}

/** SUI-08: deletes the masked calls asked `callKeepDays` ago or more (login `fastgo_worker`, 0205). Returns how many. */
export async function purgeMaskedCalls(
  db: Db,
  now: () => Date = () => new Date(),
): Promise<number> {
  return db.withWorker(async (tx) => {
    const r = await tx.execute(
      sql`select core.purge_masked_calls(${now().toISOString()}::timestamptz, ${PROVISIONAL.callKeepDays}::integer) as n`,
    );
    return (r.rows[0] as { n: number }).n;
  });
}
