import { randomUUID } from "node:crypto";

type Query = (text: string, values?: unknown[]) => Promise<unknown>;

export type Ready = {
  /** The time the phone was last seen (R302 presence). `null`: never. Default: now. */
  seen?: Date | string | null;
  /** LIVE3: the last time the phone had the live channel open (`callOnly` when stale). Default: the same as `seen`. */
  live?: Date | string | null;
  onDuty?: boolean;
  /** `all`: every active zone (default); or the zone ids to cover. */
  zones?: "all" | string[];
  /** The last valid day, `YYYY-MM-DD`; `null` is missing. Default: far in the future. */
  insuranceUntil?: string | null;
  inspectionUntil?: string | null;
  vehicle?: string | null;
};

/**
 * GH-290 (R302): what a driver needs to be assigned a pickup: on duty, a phone seen just now, zones and papers up to date. A fixture of the
 * integration tests (fake data, made as superuser); every option can be set to the wrong value to test one reason alone.
 */
export async function readyDriver(q: Query, driverId: string, o: Ready = {}): Promise<void> {
  const seen = o.seen === undefined ? new Date() : o.seen;
  const live = o.live === undefined ? seen : o.live;
  await q(
    `insert into core.driver_duty (driver_id, on_duty, since) values ($1, $2, case when $2 then '2020-01-01T00:00:00Z'::timestamptz end)
     on conflict (driver_id) do update set on_duty = excluded.on_duty, since = excluded.since`,
    [driverId, o.onDuty ?? true],
  );
  // One live phone, enrolled long ago so `last_seen_at` may be any time.
  await q(
    `insert into core.driver_devices (driver_id, device_hash, pin_hash, enrolled_at)
     select $1, $2, 'x', '2020-01-01T00:00:00Z' where not exists (select 1 from core.driver_devices where driver_id = $1 and removed_at is null)`,
    [driverId, randomUUID().replace(/-/g, "").padEnd(43, "A")],
  );
  await q(
    `update core.driver_devices set enrolled_at = '2020-01-01T00:00:00Z', last_seen_at = $2, live_seen_at = $3
      where driver_id = $1 and removed_at is null`,
    [
      driverId,
      seen === null ? null : new Date(seen).toISOString(),
      live === null ? null : new Date(live).toISOString(),
    ],
  );
  await q(
    `insert into core.vehicles (driver_id, kind, insurance_until, inspection_until, created_at) values ($1, $2, $3, $4, '2020-01-01T00:00:00Z')
     on conflict (driver_id) do update set kind = excluded.kind, insurance_until = excluded.insurance_until,
       inspection_until = excluded.inspection_until`,
    [
      driverId,
      o.vehicle === undefined ? "moto" : o.vehicle,
      o.insuranceUntil === undefined ? "2099-12-31" : o.insuranceUntil,
      o.inspectionUntil === undefined ? "2099-12-31" : o.inspectionUntil,
    ],
  );
  await q(`delete from core.driver_zones where driver_id = $1`, [driverId]);
  if (o.zones === undefined || o.zones === "all")
    await q(
      `insert into core.driver_zones (driver_id, zone_id) select $1, id from core.zones where active`,
      [driverId],
    );
  else
    for (const zone of o.zones)
      await q(`insert into core.driver_zones (driver_id, zone_id) values ($1, $2)`, [
        driverId,
        zone,
      ]);
}
