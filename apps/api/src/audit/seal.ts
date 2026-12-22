import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";

/** PROVISIONAL (ADM1, not in the cahier): the worker links the new audit entries every minute. */
export const AUDIT_SEAL_EVERY_MS = 60 * 1000;
/** PROVISIONAL: entries linked per transaction. */
export const AUDIT_SEAL_BATCH = 1000;
/** PROVISIONAL: batches per pass, so a pass ends even when entries arrive as fast as they are linked; the next pass goes on. */
export const AUDIT_SEAL_MAX_BATCHES = 100;

const logger = new Logger("worker");

/**
 * R805: links the audit entries that have no link yet (login `fastgo_worker`, `gestion.seal_audit_events` of 0080), batch by batch until
 * nothing is left. After a pass that linked something it logs the head of the chain, and nothing of any entry: that line is the copy of
 * the head kept outside the database, also when a later batch of the pass fails.
 */
export async function runAuditSeal(db: Db): Promise<void> {
  let head: { seq: number; chain: string } | undefined;
  try {
    for (let batch = 0; batch < AUDIT_SEAL_MAX_BATCHES; batch++) {
      const row = await db.withWorker(
        async (tx) =>
          (
            await tx.execute(
              sql`select seq, chain from gestion.seal_audit_events(${AUDIT_SEAL_BATCH}::int)`,
            )
          ).rows[0] as { seq: string; chain: string } | undefined,
      );
      if (!row) break;
      head = { seq: Number(row.seq), chain: row.chain };
    }
  } finally {
    if (head)
      logger.log(JSON.stringify({ event: "audit_sealed", seq: head.seq, head: head.chain }));
  }
}
