import type { components } from "@fastgo/contract";
import { weightPriceOf } from "../orders/orders.repo.ts";
import { agentValidationOf } from "./agent-validation.ts";
import {
  exceedsWeightTolerance,
  isStorableTimestamp,
  normalizeTrackingCode,
  weightToleranceG,
} from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import { declarationOf } from "./dispatch.repo.ts";
import type { Actor } from "../http/session.ts";
import { UUID_PATTERN } from "../http/cursor.ts";
import { toleranceRuleOf } from "./weight-price.ts";

type Schemas = components["schemas"];
type Row = Record<string, unknown>;
const iso = (v: unknown): string => new Date(v as string | Date).toISOString();
const encode = (text: string): string => Buffer.from(text, "utf8").toString("base64url");
/** The groups of a cursor, or 400. */
function decode(cursor: string, pattern: RegExp): string[] {
  const m = pattern.exec(Buffer.from(cursor, "base64url").toString("utf8"));
  if (!m) throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
  return m.slice(1) as string[];
}
function assertStorable(...times: string[]): void {
  if (times.some((t) => t !== "infinity" && !isStorableTimestamp(t)))
    throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
}
const timeOrNull = (v: unknown): string | null => (v == null ? null : iso(v));

function parcelItem(r: Row): Schemas["ParcelQueueItem"] {
  return {
    parcel_id: r.parcel_id as string,
    barcode: r.barcode as string,
    order_id: r.order_id as string,
    tracking_number: r.tracking_number as string,
    status: r.status as Schemas["ParcelQueueItem"]["status"],
    attempts: Number(r.attempts),
    attempts_max: Number(r.attempts_max),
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
    sender_name: (r.sender_name as string | null) ?? null,
    next_action: (r.next_action as Schemas["ParcelNextAction"]) ?? null,
    deadline_at: timeOrNull(r.deadline_at),
    claim_ref: (r.claim_ref as string | null) ?? null,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR = new RegExp(
  `^(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z)\\|(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z)\\|(${UUID_PATTERN})$`,
);

const rowsOf = async (tx: Tx, query: ReturnType<typeof sql>): Promise<Row[]> =>
  (await tx.execute(query)).rows as Row[];
/** One page of `limit + 1` rows: the extra row says there is a next page. */
function pageOf<T>(
  rows: Row[],
  limit: number,
  item: (r: Row) => T,
  cursorOf: (last: Row) => string,
): { items: T[]; next_cursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(item),
    next_cursor: rows.length > limit && last ? cursorOf(last) : null,
  };
}

/** R304: the cash of a driver for the order (`gestion.cash_offer`); null when nothing is collected, or for a role that does not read it. */
function cashOf(v: unknown): Schemas["DispatchDriver"]["cash"] {
  if (v == null) return null;
  const c = v as Row;
  return {
    segment: c.segment as "b2b" | "b2c",
    held_millimes: Number(c.held_millimes),
    committed_millimes: Number(c.committed_millimes),
    to_collect_millimes: Number(c.to_collect_millimes),
    ceiling_millimes: Number(c.ceiling_millimes),
  };
}

/** What blocks an offer in the app and not a call (R305): the two reasons a phone assignment leaves out. */
export const APP_ONLY_REASONS: readonly string[] = ["positionLost", "callOnly"];

const TIME = "\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z";
/** One cursor per mode of `GET /v1/parcels`: the list by state, one tab (its name is in it) and the search. */
const STATUS_CURSOR = new RegExp(`^([01])\\|(${TIME})\\|(${UUID_PATTERN})$`);
const TAB_CURSOR = new RegExp(
  `^q\\|([a-z_]+)\\|(${TIME}|infinity)\\|(${TIME})\\|(${UUID_PATTERN})$`,
);
const SEARCH_CURSOR = new RegExp(`^s\\|(\\d{1,6})\\|(${UUID_PATTERN})$`);
const OFFER_CURSOR = new RegExp(`^o\\|(${TIME})\\|(${UUID_PATTERN})$`);
/** A scanned barcode or a typed tracking number, dashes and spaces optional; the parcel is `-<n>`. */
const PARCEL_CODE = /^FG([A-Z0-9]{4})([A-Z0-9]{4})(\d{0,3})$/;

export type ParcelTab = Schemas["ParcelQueueName"];
export type ParcelQueueQuery = {
  status?: string[];
  queue?: ParcelTab;
  q?: string;
  cursor?: string;
  limit: number;
};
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
      const { rows, counts, lead, rounds, pause } = await this.db.withActor(actor, async (tx) => {
        const rows = (
          await tx.execute(
            sql`select * from core.dispatch_queue(${q.zone ?? null}::uuid, ${q.service ?? null}::text, ${after?.[0] ?? null}::timestamptz, ${after?.[1] ?? null}::timestamptz, ${after?.[2] ?? null}::uuid, ${q.limit + 1}, ${at}::timestamptz)`,
          )
        ).rows as Row[];
        const ids = `{${rows.map((r) => r.order_id as string).join(",")}}`;
        // BO-15 (A07): the open round where each leg is still waiting
        const rounds = await tx.execute(
          sql`select * from core.round_labels(${ids}::uuid[], ${at}::timestamptz)`,
        );
        return {
          rows,
          rounds: rounds.rows as Row[],
          // BO-15 (ZA6): the pause in force, whatever the setting
          pause: (await tx.execute(sql`select core.auto_dispatch_pause() as p`)).rows[0] as Row,
          lead: (
            await tx.execute(sql`select auto_dispatch_lead_minutes as m from core.pricing_settings`)
          ).rows[0] as Row,
          counts: (
            await tx.execute(
              sql`select waiting, drivers_on_run, drivers_available, refusals_alert_after from core.dispatch_counts(${at}::timestamptz)`,
            )
          ).rows[0] as Row,
        };
      });
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      const labels = new Map(
        rounds.map((r) => [
          `${r.order_id as string} ${r.leg as string}`,
          { id: r.id as string, name: r.name as string, start_at: iso(r.start_at) },
        ]),
      );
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
          held_by: (r.held_by as Schemas["DispatchQueueItem"]["held_by"]) ?? null,
          auto_dispatch: (r.auto_dispatch as Schemas["DispatchQueueItem"]["auto_dispatch"]) ?? null,
          round: labels.get(`${r.order_id as string} ${r.leg as string}`) ?? null,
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
        auto_dispatch_lead_minutes: lead.m === null ? null : Number(lead.m),
        auto_dispatch_pause: (pause.p as Schemas["DispatchQueue"]["auto_dispatch_pause"]) ?? null,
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
      // Assignable first, then on duty, then off duty; a stable sort keeps the definer's rank inside each group.
      const group = (r: Row) => (r.eligible ? 0 : r.on_duty ? 1 : 2);
      rows.sort((a, b) => group(a) - group(b));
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
          cash: cashOf(r.cash),
          eligible: r.eligible as boolean,
          reasons: r.reasons as Schemas["DispatchDriver"]["reasons"],
          distance_m: r.distance_m == null ? null : Number(r.distance_m),
          distance_precision: (r.distance_precision as "pin" | "zone" | null) ?? null,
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
   * `GET /v1/parcels` (BO-08, BO-09, DR09): exactly one of `status`, `queue` and `q`. The definers check the stored role of the caller (403 for
   * any other). The next step and its deadline are computed by the database, with the hours of R503 and D2.
   */
  async parcels(actor: Actor, q: ParcelQueueQuery): Promise<Schemas["ParcelQueueList"]> {
    if ([q.status, q.queue, q.q].filter((v) => v !== undefined).length !== 1)
      throw new ApiError("VALIDATION_FAILED", [{ name: "queue", reason: "exactlyOne" }]);
    if (q.queue !== undefined) return this.parcelTab(actor, q.queue, q.cursor, q.limit);
    if (q.q !== undefined) return this.parcelSearch(actor, q.q, q.cursor, q.limit);
    return this.parcelsByState(actor, q.status!, q.cursor, q.limit);
  }

  /** The list by state: the newest failure first, then the parcels that never failed (newest order first). */
  private async parcelsByState(
    actor: Actor,
    status: string[],
    cursor: string | undefined,
    limit: number,
  ): Promise<Schemas["ParcelQueueList"]> {
    let after: [number, string, string] | null = null;
    if (cursor) {
      const [g, t, id] = decode(cursor, STATUS_CURSOR);
      assertStorable(t!);
      after = [Number(g), t!, id!];
    }
    const rows = await this.read(actor, async (tx) =>
      rowsOf(
        tx,
        sql`select * from core.parcel_queue(${`{${status.join(",")}}`}::text[], ${after?.[0] ?? null}::integer, ${after?.[1] ?? null}::timestamptz, ${after?.[2] ?? null}::uuid, ${limit + 1})`,
      ),
    );
    return pageOf(rows, limit, parcelItem, (last) =>
      encode(`${Number(last.cursor_g)}|${last.cursor_t as string}|${last.parcel_id as string}`),
    );
  }

  /** One tab of A08: soonest deadline first, with the counts of every tab. */
  private async parcelTab(
    actor: Actor,
    tab: ParcelTab,
    cursor: string | undefined,
    limit: number,
  ): Promise<Schemas["ParcelQueueList"]> {
    let after: [string, string, string] | null = null;
    if (cursor) {
      const [of, deadline, created, id] = decode(cursor, TAB_CURSOR);
      if (of !== tab)
        throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
      assertStorable(deadline!, created!);
      after = [deadline!, created!, id!];
    }
    const { rows, tabs } = await this.read(actor, async (tx) => ({
      rows: await rowsOf(
        tx,
        sql`select * from core.parcel_tab(${tab}, ${after?.[0] ?? null}::timestamptz, ${after?.[1] ?? null}::timestamptz, ${after?.[2] ?? null}::uuid, ${limit + 1})`,
      ),
      tabs: await rowsOf(tx, sql`select * from core.parcel_tab_counts()`),
    }));
    const counts = {
      undelivered: 0,
      returning: 0,
      at_depot: 0,
      lost_damaged: 0,
      agent_validation: 0,
      price_answer: 0,
      to_recover: 0,
    };
    for (const r of tabs) counts[r.tab as ParcelTab] = Number(r.n);
    return {
      ...pageOf(rows, limit, parcelItem, (last) =>
        encode(
          `q|${tab}|${last.cursor_deadline as string}|${last.cursor_created as string}|${last.parcel_id as string}`,
        ),
      ),
      counts,
    };
  }

  /** What a hand scanner reads or a person types; anything that is not a barcode or a tracking number finds nothing. */
  private async parcelSearch(
    actor: Actor,
    q: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<Schemas["ParcelQueueList"]> {
    let after: [number, string] | null = null;
    if (cursor) {
      const [position, id] = decode(cursor, SEARCH_CURSOR);
      after = [Number(position), id!];
    }
    const m = PARCEL_CODE.exec(normalizeTrackingCode(q).replace(/[\s-]/g, ""));
    const tracking = m ? `FG-${m[1]}-${m[2]}` : null;
    const barcode = m && m[3] ? `${tracking}-${m[3]}` : null;
    const rows = await this.read(actor, (tx) =>
      rowsOf(
        tx,
        sql`select * from core.parcel_search(${barcode}::text, ${barcode ? null : tracking}::text, ${after?.[0] ?? null}::integer, ${after?.[1] ?? null}::uuid, ${limit + 1})`,
      ),
    );
    return pageOf(rows, limit, parcelItem, (last) =>
      encode(`s|${Number(last.cursor_position)}|${last.parcel_id as string}`),
    );
  }

  /** `GET /v1/parcels/{id}` (BO-08, DR09): one parcel with its moves (`core.parcel_detail`); 404 unknown. */
  async parcel(actor: Actor, id: string): Promise<Schemas["ParcelDetail"]> {
    const { p, rule } = await this.read(actor, async (tx) => {
      const p = (await rowsOf(tx, sql`select core.parcel_detail(${id}::uuid) as p`))[0]!.p as Row;
      // R208: the rule of the parcel's order
      const rules = await rowsOf(
        tx,
        sql`select weight_tolerance_flat_g, weight_tolerance_flat_up_to_g, weight_tolerance_percent from core.orders where id = ${p.order_id as string}::uuid`,
      );
      return { p, rule: toleranceRuleOf(rules[0]!) };
    });
    const declared = Number(p.weight_declared_g);
    const measured = p.weight_measured_g == null ? null : Number(p.weight_measured_g);
    const declaration = p.loss_declaration as Row | null;
    return {
      parcel_id: p.parcel_id as string,
      barcode: p.barcode as string,
      order_id: p.order_id as string,
      tracking_number: p.tracking_number as string,
      order_status: p.order_status as Schemas["ParcelDetail"]["order_status"],
      status: p.status as Schemas["ParcelDetail"]["status"],
      position: Number(p.position),
      parcel_count: Number(p.parcel_count),
      attempts: Number(p.attempts),
      attempts_max: Number(p.attempts_max),
      last_failure:
        p.failure_at == null
          ? null
          : {
              reason_code: p.failure_reason as Schemas["ParcelFailure"]["reason_code"],
              reason_note: (p.failure_note as string | null) ?? null,
              at: iso(p.failure_at),
              photo_id: (p.failure_photo as string | null) ?? null,
            },
      recipient_slot:
        p.slot_start == null
          ? null
          : {
              start_at: iso(p.slot_start),
              end_at: iso(p.slot_end),
              chosen_at: iso(p.slot_chosen_at),
            },
      sender_name: (p.sender_name as string | null) ?? null,
      recipient_name: (p.recipient_name as string | null) ?? null,
      recover_from: (p.recover_from as Schemas["ParcelDetail"]["recover_from"]) ?? null,
      next_action: (p.next_action as Schemas["ParcelNextAction"]) ?? null,
      deadline_at: timeOrNull(p.deadline_at),
      claim_ref: (p.claim_ref as string | null) ?? null,
      weight_declared_g: declared,
      weight_measured_g: measured,
      weight_over_tolerance: exceedsWeightTolerance(
        declared,
        measured,
        weightToleranceG(declared, rule),
      ),
      return_fee_millimes: Number(p.return_fee_millimes),
      weight_price: weightPriceOf(p.weight_price),
      loss_declaration: declaration ? declarationOf(declaration) : null,
      delivery_mission: (p.delivery_mission as Schemas["ParcelDeliveryMission"] | null) ?? null,
      agent_validation:
        p.agent_validation == null ? null : agentValidationOf(p.agent_validation as Row),
      moves: (p.moves as Row[]).map((m) => ({
        from: (m.from as Schemas["ParcelMoveEvent"]["from"]) ?? null,
        to: m.to as Schemas["ParcelMoveEvent"]["to"],
        at: iso(m.at),
        actor_role: (m.actor_role as string | null) ?? null,
        actor_name: (m.actor_name as string | null) ?? null,
        reason_code: (m.reason_code as string | null) ?? null,
        reason_note: (m.reason_note as string | null) ?? null,
      })),
    };
  }

  /** `GET /v1/dispatch/choices` (BO-15): why automatic dispatch chose, or found nobody; 404 unknown order. */
  async choices(actor: Actor, orderId: string): Promise<Schemas["AutoDispatchChoiceList"]> {
    const rows = await this.read(actor, (tx) =>
      rowsOf(tx, sql`select core.dispatch_choices(${orderId}::uuid) as items`),
    );
    return { items: rows[0]!.items as Schemas["AutoDispatchChoiceList"]["items"] };
  }

  /** `GET /v1/dispatch/offers` (#443, DR07): the offers nobody answered and not over, oldest first. */
  async offers(
    actor: Actor,
    q: { cursor?: string; limit: number },
  ): Promise<Schemas["DispatchOfferList"]> {
    let after: [string, string] | null = null;
    if (q.cursor) {
      const [at, id] = decode(q.cursor, OFFER_CURSOR);
      assertStorable(at!);
      after = [at!, id!];
    }
    const at = this.now().toISOString();
    const rows = await this.read(actor, (tx) =>
      rowsOf(
        tx,
        sql`select * from core.dispatch_offers(${at}::timestamptz, ${after?.[0] ?? null}::timestamptz, ${after?.[1] ?? null}::uuid, ${q.limit + 1})`,
      ),
    );
    return pageOf(
      rows,
      q.limit,
      (r) => ({
        mission_id: r.mission_id as string,
        order_id: r.order_id as string,
        tracking_number: r.tracking_number as string,
        kind: r.kind as Schemas["DispatchOffer"]["kind"],
        driver_name: (r.driver_name as string | null) ?? null,
        offered_at: iso(r.offered_at),
        expires_at: timeOrNull(r.expires_at),
        automatic: r.automatic as boolean,
      }),
      (last) => encode(`o|${last.cursor_offered as string}|${last.mission_id as string}`),
    );
  }

  /** One read under the actor; a definer's refusal of the role is 403, an unknown parcel 404. */
  private async read<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.db.withActor(actor, fn);
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      if (pgCode(error) === "P0002") throw new ApiError("NOT_FOUND");
      throw error;
    }
  }
}
