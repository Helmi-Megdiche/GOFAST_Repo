/**
 * #139: the ONE place that says which calls get one retry after a deadlock (40P01). The retry happens at the boundary of
 * `Db.run`: it re-runs the transaction's own function on a fresh transaction, never the service method around it. So a
 * write outside the database that comes before the transaction (the phone proof spent in Redis by createOrder,
 * orders.service.ts) or after its commit (closeMe ends the sessions in Redis) runs once.
 *
 * A call is listed only if (a test checks the first point):
 * - its operation has replay `key` or `state` in the contract, so a second try gives the same result as one;
 * - its transaction writes nothing outside the database (no Redis, no SMS, no HTTP call). Its definers (cancel_order,
 *   confirm_order, close_account, ...) only write tables, so a deadlock rolls all of it back, savepoints included
 *   (createOrder's tracking-number retry is one), and the second try starts clean. A call whose transaction ever writes
 *   outside the database must leave this list.
 * - The retry also follows a failure caught inside the transaction (a 23505 rolled back to its savepoint, then a
 *   deadlock): safe for the same reason, the whole transaction is rolled back.
 */
export const DEADLOCK_RETRY = [
  "createOrder",
  "cancelOrder",
  "confirmOrder",
  "answerWeightPrice",
  "editOrder",
  "rateOrder",
  "createOrderNote",
  "sendOrderChatMessage",
  "sendMissionChatMessage",
  // SUI-08: the transaction only writes the row; the provider is asked after its commit
  "createOrderCall",
  "createMissionCall",
  "closeMe",
  "deleteAddress",
  "deleteRecipient",
  // GH-537: a round write bumps the revision of the rounds it takes a stop from, after it locked the order
  "createRound",
  "updateRound",
  "cancelRound",
  "assignRound",
] as const;
export type DeadlockRetryOp = (typeof DEADLOCK_RETRY)[number];

/** The Postgres code of an error, on the error itself or on its cause (Drizzle wraps the driver's error). */
export function pgCode(error: unknown): string | undefined {
  for (let e: unknown = error, depth = 0; e && typeof e === "object" && depth < 4; depth++) {
    const { code, cause } = e as { code?: unknown; cause?: unknown };
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    e = cause;
  }
  return undefined;
}

/** The `hint` a definer put on its error (`raise ... using hint = ...`), on the error itself or on its cause. */
export function pgHint(error: unknown): string | undefined {
  for (let e: unknown = error, depth = 0; e && typeof e === "object" && depth < 4; depth++) {
    const { hint, cause } = e as { hint?: unknown; cause?: unknown };
    if (typeof hint === "string") return hint;
    e = cause;
  }
  return undefined;
}

/** 55P03 (a lock not given in time) and 40P01 (a deadlock): the answer is "busy, ask again" (409). */
export const BUSY_CODES: ReadonlySet<string> = new Set(["55P03", "40P01"]);
