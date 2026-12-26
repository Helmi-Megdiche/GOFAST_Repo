import pg from "pg";
import { afterAll, expect } from "vitest";

// #679: pg 9 refuses a query on a connection that is already running one. pg 8 queues it, and warns only from the third query on, so the
// check is made here: every integration file fails when a query is sent while the connection still runs another. A query that failed no
// longer counts as running (pg clears it before it reports the error), so the rollback after it is fine.
type Internals = { _getActiveQuery: () => unknown; _queryQueue: unknown[] };

/** What was found in this file, emptied by the guard's own test only. */
export const overlaps: string[] = [];

const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
pg.Client.prototype.query = function (this: pg.Client & Internals, ...args: unknown[]) {
  if (this._getActiveQuery() || this._queryQueue.length > 0) {
    const first = args[0] as string | { text?: string } | undefined;
    // the query often starts from a promise job, so the stack can hold no frame of ours: the test name and the SQL say who called
    overlaps.push(
      `test: ${expect.getState().currentTestName ?? "(a hook)"}\nSQL: ${typeof first === "string" ? first : first?.text}\n${new Error("called here").stack}`,
    );
  }
  return query.apply(this, args);
} as unknown as typeof pg.Client.prototype.query;

afterAll(() => {
  if (overlaps.length > 0)
    throw new Error(
      `#679: ${overlaps.length} queries sent while the connection ran another, await them in order. The first ones:\n${overlaps.slice(0, 5).join("\n")}`,
    );
});
