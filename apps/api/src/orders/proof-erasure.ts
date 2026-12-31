import { recordJobError } from "../errors/app-errors.ts";
import { Logger } from "@nestjs/common";
import { sql, type SQL } from "drizzle-orm";
import { type Db, pgCode } from "../db/index.ts";
import type { FileStore } from "../files/file-store.ts";

/** PROVISIONAL (not in the cahier): the worker erases the old proof images once a day. */
export const PROOF_ERASURE_EVERY_MS = 24 * 60 * 60 * 1000;
/** PROVISIONAL: the first pass after a start, so that a worker restarted by every deploy still runs it. */
export const PROOF_ERASURE_FIRST_MS = 5 * 60 * 1000;
/** PROVISIONAL (SEC8, security pass 31 Dec 2026, cahier silent): how often a driver application never sent is looked for (it lives 2 hours). */
export const DRIVER_APPLICATION_ERASURE_EVERY_MS = 15 * 60 * 1000;
/** PROVISIONAL: proofs detached per transaction, and objects read from the outbox at a time. */
export const PROOF_ERASURE_BATCH = 50;

const logger = new Logger("worker");

const APPLICATIONS = [
  "driver_application_expiry_failed",
  sql`select core.expire_driver_applications(${PROOF_ERASURE_BATCH}::integer) as n`,
] as const;

/**
 * CLX8 (D9, 0104, login `fastgo_worker`): erases the images of the proofs older than `core.proof_file_keep()`. First the rows go and each
 * object key waits in the outbox; then each object is deleted, with no database transaction open, and its erasure is written in the audit
 * log. When the rows cannot go, one line says so and the queued objects are still deleted. When the store fails the pass stops and the next
 * one retries: nothing is lost. A key is never logged. GH-413 (0110): the claim uploads never sent within 24 hours go the same way, and
 * neither step's failure stops the other or the deletions. GH-62 (0121): driver applications past their retention go the same way.
 * GES-02 (0133): so do the uploads of the documents library past the period of their kind.
 * Returns how many files were erased.
 */
export function runProofFileErasure(
  db: Db,
  files: Pick<FileStore, "delete">,
  isStopping?: () => boolean,
): Promise<number> {
  const steps = [
    [
      "proof_file_detach_failed",
      sql`select core.expire_proof_files(${PROOF_ERASURE_BATCH}::integer) as n`,
    ],
    [
      "claim_upload_expiry_failed",
      sql`select core.expire_claim_uploads(${PROOF_ERASURE_BATCH}::integer) as n`,
    ],
    APPLICATIONS,
    [
      "document_expiry_failed",
      sql`select core.expire_documents(${PROOF_ERASURE_BATCH}::integer) as n`,
    ],
  ] as const;
  return erase(db, files, steps, isStopping);
}

/**
 * SEC8 (FE-05): the same pass for the driver applications alone, run more often than the daily one: an application never sent goes with
 * its files soon after its 2 hours, and so does a file replaced by another. The two passes may meet: an object is deleted once or twice,
 * and its erasure is written once.
 */
export function runDriverApplicationErasure(
  db: Db,
  files: Pick<FileStore, "delete">,
  isStopping?: () => boolean,
): Promise<number> {
  return erase(db, files, [APPLICATIONS], isStopping);
}

async function erase(
  db: Db,
  files: Pick<FileStore, "delete">,
  steps: readonly (readonly [event: string, step: SQL])[],
  isStopping: () => boolean = () => false,
): Promise<number> {
  for (const [event, step] of steps) {
    try {
      while (!isStopping()) {
        const handled = await db.withWorker(async (tx) => {
          const r = await tx.execute(step);
          return Number((r.rows[0] as { n: number }).n);
        });
        if (handled === 0) break;
      }
    } catch (error) {
      // The batch is rolled back and tried again by the next pass; what is already queued below must still go.
      logger.warn(JSON.stringify({ event, code: pgCode(error) ?? "unknown" }));
    }
  }

  let count = 0;
  const report = () => {
    if (count > 0) logger.log(JSON.stringify({ event: "proof_files_erased", count }));
    return count;
  };
  // A row read once in this pass is not tried again: the loop ends even if a row were to stay pending.
  const seen = new Set<string>();
  for (;;) {
    const pending = await db.withWorker(async (tx) => {
      const r = await tx.execute(
        sql`select id, payload ->> 'storage_key' as key from core.outbox
             where topic = 'file.erase' and processed_at is null
             order by attempts, created_at, id limit ${PROOF_ERASURE_BATCH}`,
      );
      return r.rows as { id: string; key: string }[];
    });
    const batch = pending.filter((row) => !seen.has(row.id));
    if (batch.length === 0) return report();
    for (const row of batch) {
      if (isStopping()) return report();
      seen.add(row.id);
      try {
        await files.delete(row.key);
      } catch (error) {
        // the error of the store may hold the key: nothing of it is logged. The error tracker writes no message (#32).
        recordJobError(error, "proof_files");
        await db.withWorker((tx) =>
          tx.execute(sql`update core.outbox set attempts = attempts + 1 where id = ${row.id}`),
        );
        logger.warn(JSON.stringify({ event: "proof_file_erase_failed" }));
        return report();
      }
      const finished = await db.withWorker(async (tx) => {
        const r = await tx.execute(sql`select core.finish_file_erasure(${row.id}::uuid) as done`);
        return (r.rows[0] as { done: boolean }).done;
      });
      if (finished) count += 1;
    }
  }
}
