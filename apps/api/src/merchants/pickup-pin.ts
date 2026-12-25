import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { type Pin, PIN_COLUMNS, pinOut } from "../me/me.repo.ts";
import { ownPoint } from "./team.repo.ts";

/**
 * CMD-02 (PROVISIONAL): the map pin of the company's pickup point an import or a partner order leaves from, told by its exact text and
 * landmark. Null when points with that address disagree (another pin, or none), or when the pin is not in `zoneId`: a pin decides the
 * zone of an address, so it never changes the zone or the price the caller asked for.
 */
export async function pickupPin(
  db: Db,
  actor: Actor,
  from: { text: string; landmark: string; zoneId: string },
): Promise<Pin | null> {
  const r = await db.withActor(actor, (tx) =>
    tx.execute(
      sql`select ${PIN_COLUMNS},
                 core.zone_at(public.ST_X(a.location::public.geometry), public.ST_Y(a.location::public.geometry)) as zone_id
            from core.addresses a
           where ${ownPoint(actor)} and a.archived_at is null
             and a.line = ${from.text.trim()} and a.landmark = ${from.landmark.trim()}`,
    ),
  );
  const rows = r.rows as Record<string, unknown>[];
  const pins = rows.map(pinOut);
  const [pin] = pins;
  if (!pin || rows[0]!.zone_id !== from.zoneId) return null;
  return pins.every((p) => p?.x === pin.x && p.y === pin.y) ? pin : null;
}
