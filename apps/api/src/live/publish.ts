import { sql } from "drizzle-orm";
import type { Tx } from "../db/index.ts";
import type { Role } from "../http/spec.ts";

export const LIVE_TOPIC = "live";
/** `LiveEvent.name` of packages/contract/schemas/live.yaml. */
export const LIVE_NAME = /^[a-z][a-z_]*(\.[a-z][a-z_]*)+$/;

/** Who may receive an event. Server side only, never sent to a client. An account id may be a merchant's company id. */
export type Audience = { roles?: Role[]; accounts?: string[] };
export type LiveEventInput = { name: string; data: Record<string, unknown>; audience: Audience };

/**
 * Writes one live event into the outbox, inside the caller's transaction: if the change rolls back, nothing is published.
 * The worker (`runLiveOutbox`) sends it to Redis, the `ws` process fans it out.
 */
export async function enqueueLive(tx: Tx, event: LiveEventInput): Promise<void> {
  if (!LIVE_NAME.test(event.name)) throw new Error("Invalid live event name");
  const payload = { name: event.name, data: event.data, audience: event.audience };
  await tx.execute(
    sql`insert into core.outbox (topic, payload) values (${LIVE_TOPIC}, ${JSON.stringify(payload)}::jsonb)`,
  );
}
