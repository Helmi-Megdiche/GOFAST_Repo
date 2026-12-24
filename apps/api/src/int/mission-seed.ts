import { randomUUID } from "node:crypto";
import type { Env } from "./driver-delivery-setup.ts";

// RB4, XB3: what a driver did, written as rows (the figures of A13 and of the drivers report). `env` is read at each call: the tests set it late.

const HOUR = 3_600_000;
export const at = (ms: number) => new Date(ms).toISOString();

export function missionSeed(env: () => Env) {
  return {
    picked: (order: string, ms: number) =>
      env().q(
        `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, occurred_at)
         values ($1, 'order', $1, 'confirmed', 'picked_up', $2)`,
        [order, at(ms)],
      ),
    finish: (
      mission: string,
      o: { kind?: string; from?: number; to: number; endReason?: string | null },
    ) =>
      env().q(
        `update core.missions set kind = $2, status = 'finished', accepted_at = $3, finished_at = $4, end_reason = $5 where id = $1`,
        [mission, o.kind ?? "delivery", at(o.from ?? o.to - HOUR), at(o.to), o.endReason ?? null],
      ),
    handed: (order: string, parcel: string, driver: string, ms: number) =>
      env().q(
        `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
         values ($1, 'parcel', $2, 'in_transit', 'handed_over', $3, $4)`,
        [order, parcel, driver, at(ms)],
      ),
    failed: async (
      m: { order: string; mission: string; parcels: string[] },
      driver: string,
      ms: number,
      /** `parcel` null: a failed pickup. */
      o: { reason?: string; parcel?: string | null } = {},
    ) =>
      env().q(
        `insert into core.mission_failures (order_id, mission_id, parcel_id, driver_id, client_event_id, reason_code, reason_note, photo_id,
                                            occurred_at, received_at)
         values ($1, $2, $3, $4, $5, $8, case when $8 = 'other' then 'note' end, $6, $7, $7)`,
        [
          m.order,
          m.mission,
          o.parcel === undefined ? m.parcels[0] : o.parcel,
          driver,
          randomUUID(),
          await env().photo(driver, m.mission),
          at(ms),
          o.reason ?? "recipientAbsent",
        ],
      ),
    /** A second delivery mission of an order whose first one is finished. */
    mission: async (order: string, driver: string) =>
      (
        await env().one(
          `insert into core.missions (order_id, driver_id, kind, status, offered_at) values ($1, $2, 'delivery', 'proposed', now()) returning id`,
          [order, driver],
        )
      ).id as string,
  };
}
