import type { components } from "@fastgo/contract";
import { isStorableTimestamp } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { UUID_PATTERN } from "../http/cursor.ts";

type Schemas = components["schemas"];
type Row = Record<string, unknown>;
const iso = (v: unknown): string => new Date(v as string | Date).toISOString();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR = new RegExp(
  `^(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z)\\|(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z)\\|(${UUID_PATTERN})$`,
);

/** What blocks an offer in the app and not a call (R305): the two reasons a phone assignment leaves out. */
export const APP_ONLY_REASONS: readonly string[] = ["positionLost", "callOnly"];

const PARCEL_CURSOR = new RegExp(
  `^([01])\\|(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z)\\|(${UUID_PATTERN})$`,
);

export type ParcelQueueQuery = { status: string[]; cursor?: string; limit: number };
export type FailedPickupQuery = {
  fee: Schemas["PickupFeeStatus"];
  cursor?: string;
  limit: number;
};
export type QueueQuery = { zone?: string; service?: string; cursor?: string; limit: number };

/**
 * BO-06, DR07, DR08. The two reads of the dispatch screen, answered by the definers of 0046 (they check the stored role of the caller, RV-19:
 * the queue is Agent, Logistique, Opérations and Admin; the drivers list is Logistique, Opérations and Admin, it carries phones). The clock is
 * read once per request (RV-08).
 */
export class DispatchReads {
  private readonly now: () => Date;
  constructor(
    private readonly db: Db,
    now?: () => Date,
  ) {
    this.now = now ?? (() => new Date());
  }

  /** `GET /v1/dispatch/queue`: one page of the waiting orders and the counts of the header. */
  async queue(actor: Actor, q: QueueQuery): Promise<Schemas["DispatchQueue"]> {
    let after: [string, string, string] | null = null;
    if (q.cursor) {
      const m = CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!) || !isStorableTimestamp(m[2]!) || !UUID.test(m[3]!))
        throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
      after = [m[1]!, m[2]!, m[3]!];
    }
    const at = this.now().toISOString();
    try {
      const { rows, counts } = await this.db.withActor(actor, async (tx) => ({
        rows: (
          await tx.execute(
            sql`select * from core.dispatch_queue(${q.zone ?? null}::uuid, ${q.service ?? null}::text, ${after?.[0] ?? null}::timestamptz, ${after?.[1] ?? null}::timestamptz, ${after?.[2] ?? null}::uuid, ${q.limit + 1})`,
          )
        ).rows as Row[],
        counts: (
          await tx.execute(
            sql`select waiting, drivers_on_run, drivers_available, refusals_alert_after from core.dispatch_counts(${at}::timestamptz)`,
          )
        ).rows[0] as Row,
      }));
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({
          order_id: r.order_id as string,
          tracking_number: r.tracking_number as string,
          service: r.service as Schemas["DispatchQueueItem"]["service"],
          leg: r.leg as Schemas["DispatchQueueItem"]["leg"],
          pickup_slot: { start_at: iso(r.slot_start), end_at: iso(r.slot_end) },
          delivery_slot:
            r.delivery_start == null
              ? null
              : { start_at: iso(r.delivery_start), end_at: iso(r.delivery_end) },
          departure: {
            zone_id: r.departure_zone_id as string,
            zone_name: r.departure_zone_name as string,
          },
          arrival: {
            zone_id: r.arrival_zone_id as string,
            zone_name: r.arrival_zone_name as string,
          },
          parcel_count: Number(r.parcel_count),
          cod_total_millimes: Number(r.cod_total),
          payment_mode: r.payment_mode as Schemas["DispatchQueueItem"]["payment_mode"],
          fragile: r.fragile as boolean,
          bulky: r.bulky as boolean,
          waiting_since: iso(r.waiting_since),
          refusals: Number(r.refusals),
        })),
        next_cursor:
          rows.length > q.limit && last
            ? Buffer.from(
                `${last.cursor_slot as string}|${last.cursor_wait as string}|${last.order_id as string}`,
                "utf8",
              ).toString("base64url")
            : null,
        counts: {
          waiting: Number(counts.waiting),
          drivers_on_run: Number(counts.drivers_on_run),
          drivers_available: Number(counts.drivers_available),
        },
        refusals_alert_after:
          counts.refusals_alert_after === null ? null : Number(counts.refusals_alert_after),
      };
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }

  /** `GET /v1/dispatch/map` (BO-02, DR07): the drivers on duty with their latest point, and the rides in progress, in one snapshot of 0081. */
  async map(actor: Actor): Promise<Schemas["DispatchMap"]> {
    const at = this.now().toISOString();
    try {
      const { rows } = await this.db.withActor(actor, (tx) =>
        tx.execute(sql`select core.dispatch_map(${at}::timestamptz) as map`),
      );
      return { at, ...(rows[0]!.map as Omit<Schemas["DispatchMap"], "at">) };
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }

  /** `GET /v1/dispatch/zones` (BO-02, DR07): the background of the map. */
  async zones(actor: Actor): Promise<Schemas["DispatchZoneList"]> {
    try {
      const rows = (
        await this.db.withActor(actor, (tx) => tx.execute(sql`select * from core.dispatch_zones()`))
      ).rows as Row[];
      return {
        items: rows.map((r) => ({
          zone_id: r.zone_id as string,
          name: r.name as string,
          name_ar: r.name_ar as string,
          name_en: r.name_en as string,
          center: { lat: Number(r.lat), lng: Number(r.lng) },
          outline: r.outline as Schemas["DispatchZone"]["outline"],
        })),
      };
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }

  /** `GET /v1/dispatch/drivers`: every active driver account judged for one order; 404 unknown order, 409 `alreadyAssigned` or `notAssignable`. */
  async drivers(actor: Actor, orderId: string): Promise<Schemas["DispatchDriverList"]> {
    const at = this.now().toISOString();
    try {
      const rows = (
        await this.db.withActor(actor, (tx) =>
          tx.execute(
            sql`select * from core.dispatch_drivers(${orderId}::uuid, ${at}::timestamptz)`,
          ),
        )
      ).rows as Row[];
      return {
        items: rows.map((r) => ({
          driver_id: r.driver_id as string,
          name: r.name as string,
          phone: r.phone as string,
          on_duty: r.on_duty as boolean,
          last_seen_at: r.last_seen_at == null ? null : iso(r.last_seen_at),
          device_platform: (r.device_platform as "android" | "ios" | null) ?? null,
          active_missions: Number(r.active_missions),
          vehicle_kind: (r.vehicle_kind as Schemas["DispatchDriver"]["vehicle_kind"]) ?? null,
          position_at: r.position_at == null ? null : iso(r.position_at),
          cash: null,
          eligible: r.eligible as boolean,
          reasons: r.reasons as Schemas["DispatchDriver"]["reasons"],
        })),
      };
    } catch (error) {
      const code = pgCode(error);
      if (code === "42501") throw new ApiError("ACCESS_DENIED");
      if (code === "P0002") throw new ApiError("NOT_FOUND");
      const hint = pgHint(error);
      if (code === "55000" && (hint === "alreadyAssigned" || hint === "notAssignable"))
        throw new ApiError("STATE_CONFLICT", [{ name: "order", reason: hint }]);
      throw error;
    }
  }

  /** BOR5 (R505, BO-09, DR09): the failed pickups by the state of their fee, newest failure first (`core.failed_pickups`). */
  async failedPickups(actor: Actor, q: FailedPickupQuery): Promise<Schemas["FailedPickupList"]> {
    let after: [string, string] | null = null;
    if (q.cursor) {
      const [at, id, ...rest] = Buffer.from(q.cursor, "base64url").toString("utf8").split("|");
      if (rest.length || !at || !id || !isStorableTimestamp(at) || !UUID.test(id))
        throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
      after = [at, id];
    }
    try {
      const rows = (
        await this.db.withActor(actor, (tx) =>
          tx.execute(
            sql`select * from core.failed_pickups(${q.fee}, ${after?.[0] ?? null}::timestamptz, ${after?.[1] ?? null}::uuid, ${q.limit + 1})`,
          ),
        )
      ).rows as Row[];
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({
          id: r.id as string,
          order_id: r.order_id as string,
          tracking_number: r.tracking_number as string,
          order_status: r.order_status as Schemas["FailedPickup"]["order_status"],
          sender_name: (r.sender_name as string | null) ?? null,
          driver_name: (r.driver_name as string | null) ?? null,
          failure: {
            reason_code: r.failure_reason as Schemas["ParcelFailure"]["reason_code"],
            reason_note: (r.failure_note as string | null) ?? null,
            at: iso(r.failure_at),
            photo_id: (r.failure_photo as string | null) ?? null,
          },
          fee: r.fee as Schemas["PickupFeeStatus"],
          fee_millimes: Number(r.fee_millimes),
        })),
        next_cursor:
          rows.length > q.limit && last
            ? Buffer.from(`${last.cursor_t as string}|${last.id as string}`, "utf8").toString(
                "base64url",
              )
            : null,
      };
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }

  /**
   * `GET /v1/parcels` (BO-09, DR09): the parcels in any of the states asked, the newest failure first, then the parcels that never failed
   * (newest order first). The definer `core.parcel_queue` checks the stored role of the caller (403 for any other).
   */
  async parcels(actor: Actor, q: ParcelQueueQuery): Promise<Schemas["ParcelQueueList"]> {
    let after: [number, string, string] | null = null;
    if (q.cursor) {
      const m = PARCEL_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[2]!) || !UUID.test(m[3]!))
        throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
      after = [Number(m[1]), m[2]!, m[3]!];
    }
    try {
      const rows = (
        await this.db.withActor(actor, (tx) =>
          tx.execute(
            sql`select * from core.parcel_queue(${`{${q.status.join(",")}}`}::text[], ${after?.[0] ?? null}::integer, ${after?.[1] ?? null}::timestamptz, ${after?.[2] ?? null}::uuid, ${q.limit + 1})`,
          ),
        )
      ).rows as Row[];
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({
          parcel_id: r.parcel_id as string,
          barcode: r.barcode as string,
          order_id: r.order_id as string,
          tracking_number: r.tracking_number as string,
          status: r.status as Schemas["ParcelQueueItem"]["status"],
          attempts: Number(r.attempts),
          last_failure:
            r.failure_at == null
              ? null
              : {
                  reason_code: r.failure_reason as Schemas["ParcelFailure"]["reason_code"],
                  reason_note: (r.failure_note as string | null) ?? null,
                  at: iso(r.failure_at),
                  photo_id: (r.failure_photo as string | null) ?? null,
                },
          // SUI-03 (T12): the window the recipient picked after the latest failure; null once the parcel moved on
          recipient_slot:
            r.recipient_slot_start == null
              ? null
              : {
                  start_at: iso(r.recipient_slot_start),
                  end_at: iso(r.recipient_slot_end),
                  chosen_at: iso(r.recipient_slot_chosen_at),
                },
        })),
        next_cursor:
          rows.length > q.limit && last
            ? Buffer.from(
                `${Number(last.cursor_g)}|${last.cursor_t as string}|${last.parcel_id as string}`,
                "utf8",
              ).toString("base64url")
            : null,
      };
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }
}
