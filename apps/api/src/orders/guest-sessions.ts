import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";

/**
 * #181: what the order route needs to sign a guest in after the light account is made: open a customer session (the
 * same store and lifetime as a sign-in), the cookie's name, and the origins a guest order may come from. Absent (tests
 * that do not wire it, or a process without sign-in) means no guest order: no session answers 401 as before.
 */
export const GUEST_SESSIONS = Symbol("fastgo:guest-sessions");
export type GuestSessions = {
  cookieName: string;
  allowedOrigins: string[];
  open(accountId: string): Promise<string>;
};

export function guestSessions(deps: {
  db: Db;
  redis: Redis;
  cookieName: string;
  allowedOrigins: string[];
  now?: () => Date;
}): GuestSessions {
  const store = new SessionStore(deps.redis, deps.now ? () => deps.now!().getTime() : undefined);
  return {
    cookieName: deps.cookieName,
    allowedOrigins: deps.allowedOrigins,
    async open(accountId) {
      const row = (
        await deps.db.withNoActor((tx) =>
          tx.execute(sql`select valid_from from core.session_account(${accountId}::uuid)`),
        )
      ).rows[0] as { valid_from: string } | undefined;
      if (!row) throw new Error("the light account has no session row");
      return store.create(accountId, false, row.valid_from);
    },
  };
}
