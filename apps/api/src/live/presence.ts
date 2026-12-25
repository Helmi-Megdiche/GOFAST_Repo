import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";

/**
 * LIVE3 (R305 `callOnly`, provisional): a driver's phone with the live channel open can receive an offer in the app. The gateway calls this
 * when the socket opens and at each heartbeat; `core.touch_driver_live` (0061) stamps `driver_devices.live_seen_at` at most every 20 s, only
 * while the phone is enrolled to this driver. Any other session has no phone and writes nothing.
 */
export function stampLivePresence(db: Db, now: () => Date = () => new Date()) {
  return async (actor: Actor): Promise<void> => {
    if (!actor.deviceId) return;
    await db.withNoActor((tx) =>
      tx.execute(
        sql`select core.touch_driver_live(${actor.deviceId}::uuid, ${actor.userId}::uuid, ${now().toISOString()}::timestamptz)`,
      ),
    );
  };
}
