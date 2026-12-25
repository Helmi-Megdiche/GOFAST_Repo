/* eslint-disable @typescript-eslint/no-explicit-any -- the driver's query has many shapes */
import pg from "pg";
import { vi } from "vitest";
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

/**
 * The COMMIT of the transaction that ran a statement holding `marker` reaches the server; its answer never comes back. `after`: how many such
 * transactions pass first (an upload runs its definer dry before the scan). Undo with `vi.restoreAllMocks()`.
 */
export function loseCommitAnswer(marker: string, after = 0) {
  let left = after;
  const real = pg.Client.prototype.query;
  const marked = new WeakSet<object>();
  vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args) {
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text;
    const run = () => (real as any).apply(this, args);
    if (text?.includes(marker)) marked.add(this);
    if (text === "commit" && marked.delete(this) && left-- === 0)
      return run().then(() => {
        throw new Error("Connection terminated unexpectedly");
      }) as never;
    return run() as never;
  });
}
