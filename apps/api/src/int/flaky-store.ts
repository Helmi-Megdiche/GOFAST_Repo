import type pg from "pg";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import type { Answer } from "../http/idempotency.ts";

/**
 * R202: the database store, whose `complete` can be made to fail after the handler committed (a lost connection), and whose
 * `abort` can be made to fail (a process that dies before it frees the key).
 */
export class FlakyStore extends DbIdempotencyStore {
  failComplete = false;
  failAbort = false;
  override async complete(scope: string, token: string, answer: Answer, owner?: string) {
    if (this.failComplete) throw new Error("connection lost");
    return super.complete(scope, token, answer, owner);
  }
  override async abort(scope: string, token: string) {
    if (this.failAbort) throw new Error("connection lost");
    return super.abort(scope, token);
  }
}

/** What a process that died after its write leaves behind: the key is marked, holds no answer, and its lock has ended. */
export const loseAnswer = async (client: pg.Client, key: string) => {
  const r = await client.query(
    `update core.idempotency_keys set status = 'running', response_status = null, body = null, locked_until = 'epoch'
      where scope like '%|' || $1 and applied`,
    [key],
  );
  if (r.rowCount !== 1)
    throw new Error("no marked key: the call wrote nothing, or the store is not the database's");
};
