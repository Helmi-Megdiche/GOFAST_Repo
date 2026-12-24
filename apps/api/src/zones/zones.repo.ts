import { sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { nameCursorOf, readNameCursor } from "../merchants/name-cursor.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import { fold } from "../text/fold.ts";
import type {
  ZoneCreateIn,
  ZoneLoadRows,
  ZoneOnMapRow,
  ZoneRow,
  ZoneSavedRow,
  ZonesPort,
  ZoneUpdateIn,
} from "./zones.service.ts";

/** What the definers of 0084 raise, as the API's own error: a taken name (422, RV-22), an outline that is not a surface (400). */
export const zoneErrorOf = (error: unknown): ApiError | undefined => {
  const code = pgCode(error);
  const hint = pgHint(error);
  if (code === "55000" && hint === "zoneNameTaken")
    return new ApiError("RULE_REFUSED", [{ name: "name", reason: hint }]);
  if (code === "22023" && hint === "badOutline")
    return new ApiError("VALIDATION_FAILED", [{ name: "points", reason: hint }]);
  return definerErrorOf(error);
};

const NAMES = ["name", "name_ar", "name_en"] as const;
const takenError = (fields: readonly string[]) =>
  new ApiError(
    "RULE_REFUSED",
    fields.map((name) => ({ name, reason: "zoneNameTaken" })),
  );

/**
 * The names sent that another zone, active or not, already has in one of its three, as the merchant import reads them. Only a name that
 * changes is looked at. The lock holds until the end of the transaction, so two writes cannot both pass.
 */
async function takenNames(tx: Tx, sent: ZoneUpdateIn, id: string | null) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('zoneNames', 0))`);
  const zones = (
    await tx.execute(
      sql`select id, name, coalesce(name_ar, name) as name_ar, coalesce(name_en, name) as name_en from core.zones`,
    )
  ).rows as Pick<ZoneRow, "id" | "name" | "name_ar" | "name_en">[];
  const own = zones.find((z) => z.id === id?.toLowerCase());
  const others = new Set(
    zones.filter((z) => z !== own).flatMap((z) => NAMES.map((k) => fold(z[k]))),
  );
  return NAMES.filter((k) => {
    const name = sent[k];
    if (name === undefined) return false;
    return (!own || fold(name) !== fold(own[k])) && others.has(fold(name));
  });
}

/** ADM6: the list reads `core.zones` (a reference table, the contract roles decide); the map and the writes are the definers of 0084. */
export class ZonesRepo implements ZonesPort {
  constructor(private readonly db: Db) {}

  async list(actor: Actor, q: { cursor?: string; limit: number }) {
    let after = sql`true`;
    if (q.cursor !== undefined) {
      const c = readNameCursor(q.cursor);
      if (!c) return "badCursor" as const;
      after = sql`(name, id) > (${c[0]}, ${c[1]}::uuid)`;
    }
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select id, name, coalesce(name_ar, name) as name_ar, coalesce(name_en, name) as name_en,
                     coalesce(governorate, '') as governorate, active
                from core.zones where ${after} order by name, id limit ${q.limit + 1}`,
        )
      ).rows as ZoneRow[];
      const items = found.slice(0, q.limit);
      const last = items[items.length - 1];
      return {
        items,
        next_cursor: found.length > q.limit && last ? nameCursorOf(last.name, last.id) : null,
      };
    });
  }

  async map(actor: Actor, at: Date) {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const query = sql`select core.zones_map(${at.toISOString()}::timestamptz, null) as out`;
        return (await tx.execute(query)).rows[0]!.out as ZoneOnMapRow[];
      });
    } catch (error) {
      throw zoneErrorOf(error) ?? error;
    }
  }

  async load(actor: Actor, at: Date, day: string | null) {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const query = sql`select core.zone_load_read(${day}::date, ${at.toISOString()}::timestamptz) as out`;
        return (await tx.execute(query)).rows[0]!.out as ZoneLoadRows;
      });
    } catch (error) {
      throw zoneErrorOf(error) ?? error;
    }
  }

  create(actor: Actor, at: Date, b: ZoneCreateIn) {
    return this.write(
      actor,
      b,
      null,
      sql`select core.create_zone(${b.name}, ${b.name_ar}, ${b.name_en}, ${b.governorate}, ${JSON.stringify(b.points)}::jsonb,
                                  ${b.active ?? true}::boolean, ${at.toISOString()}::timestamptz,
                                  ${b.daily_capacity ?? null}::integer) as out`,
    );
  }

  update(actor: Actor, at: Date, id: string, b: ZoneUpdateIn) {
    return this.write(
      actor,
      b,
      id,
      sql`select core.update_zone(${id}::uuid, ${JSON.stringify(b)}::jsonb, ${at.toISOString()}::timestamptz) as out`,
    );
  }

  /** A taken name is told only once the definer has accepted the caller's role; the throw rolls the write back. */
  private async write(actor: Actor, sent: ZoneUpdateIn, id: string | null, query: SQL) {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const taken = await takenNames(tx, sent, id);
        let saved: ZoneSavedRow;
        try {
          saved = (await tx.execute(query)).rows[0]!.out as ZoneSavedRow;
        } catch (error) {
          // The unique index answered first: the list found above says every colliding field.
          if (taken.length && pgHint(error) === "zoneNameTaken") throw takenError(taken);
          throw error;
        }
        if (taken.length) throw takenError(taken);
        return saved;
      });
    } catch (error) {
      throw zoneErrorOf(error) ?? error;
    }
  }
}
