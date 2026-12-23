import { sql } from "drizzle-orm";
import type { components } from "@fastgo/contract";
import type { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";

export type DriverProfileOut = components["schemas"]["DriverProfile"];
export type DriverProfileChangeIn = components["schemas"]["DriverProfileChange"];

type Row = {
  vehicle_kind: DriverProfileOut["vehicle_kind"];
  licence_until: string | null;
  insurance_until: string | null;
  inspection_until: string | null;
  zones: string[] | null;
};

/**
 * GH-290 (R302, DR19): the zones, the vehicle and the papers of a driver. The rights are the database's: the RLS of `driver_profiles` and
 * `driver_zones` (Direction and Opérations read, Logistique and Admin write), `core.driver_account_exists` for the 404. A driver never set up
 * has no row: the read answers empty zones and null fields, and every assignment is refused for them (R302).
 */
export class DriverProfileService {
  constructor(private readonly db: Db) {}

  get(actor: Actor, id: string): Promise<DriverProfileOut> {
    return this.run(actor, async (tx) => {
      await this.mustExist(tx, id);
      return this.read(tx, id);
    });
  }

  /**
   * Replay by state: the values the profile already has change nothing and answer 200. `zones` replaces the whole list; a switched-off zone
   * (ADM6) may stay with the driver who holds it, never be added.
   */
  update(actor: Actor, id: string, body: DriverProfileChangeIn): Promise<DriverProfileOut> {
    return this.run(actor, async (tx) => {
      await this.mustExist(tx, id);
      const zones = body.zones === undefined ? undefined : [...new Set(body.zones)];
      if (zones) {
        const known = (
          (
            await tx.execute(
              sql`select count(*)::int as n from core.zones z
                 where (z.active or exists (select 1 from core.driver_zones d where d.driver_id = ${id}::uuid and d.zone_id = z.id))
                   and z.id in (select (e)::uuid from jsonb_array_elements_text(${JSON.stringify(zones)}::jsonb) e)`,
            )
          ).rows as { n: number }[]
        )[0]!.n;
        if (known !== zones.length)
          throw new ApiError("VALIDATION_FAILED", [{ name: "zones", reason: "unknownZone" }]);
      }
      // The row exists and is locked: two changes of one driver run one after the other.
      await tx.execute(
        sql`insert into core.driver_profiles (driver_id) values (${id}::uuid) on conflict (driver_id) do nothing`,
      );
      await tx.execute(
        sql`select 1 from core.driver_profiles where driver_id = ${id}::uuid for update`,
      );
      if (body.vehicle_kind !== undefined)
        await tx.execute(
          sql`update core.driver_profiles set vehicle_kind = ${body.vehicle_kind} where driver_id = ${id}::uuid`,
        );
      if (body.licence_until !== undefined)
        await tx.execute(
          sql`update core.driver_profiles set licence_until = ${body.licence_until}::date where driver_id = ${id}::uuid`,
        );
      if (body.insurance_until !== undefined)
        await tx.execute(
          sql`update core.driver_profiles set insurance_until = ${body.insurance_until}::date where driver_id = ${id}::uuid`,
        );
      if (body.inspection_until !== undefined)
        await tx.execute(
          sql`update core.driver_profiles set inspection_until = ${body.inspection_until}::date where driver_id = ${id}::uuid`,
        );
      if (zones) {
        const list = JSON.stringify(zones);
        await tx.execute(
          sql`delete from core.driver_zones where driver_id = ${id}::uuid
                and zone_id not in (select (e)::uuid from jsonb_array_elements_text(${list}::jsonb) e)`,
        );
        await tx.execute(
          sql`insert into core.driver_zones (driver_id, zone_id)
              select ${id}::uuid, (e)::uuid from jsonb_array_elements_text(${list}::jsonb) e
              on conflict do nothing`,
        );
      }
      return this.read(tx, id);
    });
  }

  private async run<T>(
    actor: Actor,
    work: (tx: Parameters<Parameters<Db["withActor"]>[1]>[0]) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.db.withActor(actor, work);
    } catch (error) {
      throw definerErrorOf(error) ?? error;
    }
  }

  private async mustExist(
    tx: Parameters<Parameters<Db["withActor"]>[1]>[0],
    id: string,
  ): Promise<void> {
    const r = (await tx.execute(sql`select core.driver_account_exists(${id}::uuid) as ok`))
      .rows as { ok: boolean }[];
    if (!r[0]?.ok) throw new ApiError("NOT_FOUND");
  }

  private async read(
    tx: Parameters<Parameters<Db["withActor"]>[1]>[0],
    id: string,
  ): Promise<DriverProfileOut> {
    const r = (
      await tx.execute(
        sql`select p.vehicle_kind, to_char(p.licence_until, 'YYYY-MM-DD') as licence_until,
                   to_char(p.insurance_until, 'YYYY-MM-DD') as insurance_until,
                   to_char(p.inspection_until, 'YYYY-MM-DD') as inspection_until,
                   (select coalesce(array_agg(z.zone_id::text order by z.zone_id), '{}') from core.driver_zones z where z.driver_id = ${id}::uuid) as zones
              from (select 1) x left join core.driver_profiles p on p.driver_id = ${id}::uuid`,
      )
    ).rows as Row[];
    const row = r[0]!;
    return {
      driver_id: id,
      zones: row.zones ?? [],
      vehicle_kind: row.vehicle_kind ?? null,
      licence_until: row.licence_until ?? null,
      insurance_until: row.insurance_until ?? null,
      inspection_until: row.inspection_until ?? null,
    };
  }
}
