import { sql } from "drizzle-orm";
import type { Db } from "./db.ts";
import { BUSY_CODES, pgCode } from "./retry.ts";

const MAX_ROWS = 20;
const MAX_ATTEMPTS = 3;
/** A database limit (#139): the pass stops and the next one retries. 57014 is a statement that ran too long. */
const LIMIT_CODES = new Set<string>([...BUSY_CODES, "57014"]);

export type OutboxRow<P> = { id: string; topic: string; attempts: number; payload: P };
/** Sends one message; null = nothing to send, the row is closed and emptied. */
export type Send = (() => Promise<void>) | null;

/**
 * One pass over the outbox rows of `topics`, at most 20, oldest first, each tried once. Each row has its own transaction,
 * which holds its lock until the send is recorded (GH-335): a second worker skips it, and a crash resends one message at
 * most. `prepare` reads in a transaction of its own (`db.withWorker`), committed before the send, so a lock it takes on
 * an order does not last through the send. A database error is logged and counts a try (#188), except a database limit,
 * which stops the pass without counting one. After a send, or the third failed try, the payload is emptied.
 * A pass uses two connections of the pool at once. Returns how many rows were closed.
 */
export async function runOutboxPass<P>(
  db: Db,
  options: {
    topics: readonly string[];
    /** The job's name in the log lines. */
    job: string;
    now: () => Date;
    warn: (line: string) => void;
  },
  prepare: (row: OutboxRow<P>) => Promise<Send>,
): Promise<number> {
  const { topics, job, now, warn } = options;
  // the rows of this pass, listed once: a row queued meanwhile waits for the next pass, a failed one is not tried twice
  const ids = await db.withWorker(async (tx) =>
    (
      await tx.execute(sql`
        select id from core.outbox
         where topic = any(${sql.param(topics)}::text[]) and processed_at is null
         order by created_at limit ${MAX_ROWS}`)
    ).rows.map((r) => r.id as string),
  );
  let closed = 0;
  for (const id of ids) {
    const goOn = await db.withWorker(async (tx) => {
      // gone meanwhile: another worker holds the row or has closed it
      const row = (
        await tx.execute(sql`
          select id, topic, attempts, payload from core.outbox
           where id = ${id} and processed_at is null for update skip locked`)
      ).rows[0] as OutboxRow<P> | undefined;
      if (!row) return true;
      let send: Send | undefined;
      try {
        send = await prepare(row);
      } catch (error) {
        const code = pgCode(error) ?? "unknown";
        if (LIMIT_CODES.has(code)) {
          warn(JSON.stringify({ event: "worker_db_limit", job, code }));
          return false;
        }
        // the message is not logged: it could hold a phone or an address
        warn(JSON.stringify({ event: "worker_row_error", job, row: row.id, code }));
      }
      let done = send === null;
      if (send) {
        try {
          await send();
          done = true;
        } catch {
          // the reason is not logged: it could hold a phone, an address or a code
        }
      }
      const attempts = row.attempts + 1;
      if (done || attempts >= MAX_ATTEMPTS) {
        await tx.execute(
          sql`update core.outbox set attempts = ${attempts}, processed_at = ${now()}, payload = '{}'::jsonb where id = ${row.id}`,
        );
        closed += 1;
      } else {
        await tx.execute(sql`update core.outbox set attempts = ${attempts} where id = ${row.id}`);
      }
      return true;
    });
    if (!goOn) break;
  }
  return closed;
}
