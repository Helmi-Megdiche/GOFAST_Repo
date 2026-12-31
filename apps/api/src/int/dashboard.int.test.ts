import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { dashboardOptions } from "../dashboard/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { runConfirmationAlerts } from "../orders/confirmation-alerts.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { expectDbError, seedMerchants, startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-26 (26d, BO-01): the dashboard over HTTP and at the database level, against a real database and Redis (needs Docker).
// The clock is fixed: 2026-12-15 11:00 UTC = 12:00 in Tunis.

const ORIGIN = "https://gofast.example";
const NOW = new Date("2026-12-15T11:00:00.000Z");

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
let ids: Awaited<ReturnType<typeof seedMerchants>>;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

beforeAll(async () => {
  testDb = await startTestDb();
  ids = await seedMerchants(testDb);
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, dashboardOptions({ db: appDb, now: () => NOW }));
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb),
    },
  );
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Res = { statusCode: number; json: () => Json };
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
const deref = (node: Json): Json =>
  typeof node.$ref === "string"
    ? deref(
        (node.$ref as string)
          .split("/")
          .slice(1)
          .reduce((n: Json, k: string) => n[k], spec),
      )
    : node;
const matchesContract = (body: unknown) =>
  ajv.compile({
    ...deref(spec.paths["/v1/dashboard"].get.responses["200"]).content["application/json"].schema,
    components: spec.components,
  })(body);

const get = (url: string, cookie?: string): Promise<Res> =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.26.0.4",
    headers: cookie ? { cookie: `session=${cookie}` } : {},
  }) as unknown as Promise<Res>;

let phoneSeq = 0;
async function person(role: string): Promise<{ id: string; cookie: string }> {
  const customer = role === "individual" || role === "merchant";
  phoneSeq += 1;
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164) values ($1, $2, 'Test', $3) returning id`,
      [
        customer ? (role === "merchant" ? "merchant" : "customer") : "staff",
        role,
        customer ? `+2162277${String(1000 + phoneSeq)}` : null,
      ],
    )
  ).rows[0].id as string;
  // A merchant acts for a company: with no membership the session resolves to no actor (401), not to a 403.
  if (role === "merchant")
    await q(
      `insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')`,
      [ids.companyA, id],
    );
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  const driver =
    role === "driver"
      ? {
          deviceId: (
            await q(
              `insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id`,
              [id, randomUUID().replace(/-/g, "").padEnd(43, "A")],
            )
          ).rows[0].id as string,
          bearer: false,
        }
      : undefined;
  return { id, cookie: await new SessionStore(redis).create(id, !customer, validFrom, driver) };
}

// ---- the data -------------------------------------------------------------------------------------------------------------------
let seq = 0;
async function order(
  service: "express" | "standard" | "scheduled",
  status: string,
  createdAt: string,
  slotEnd: string | null = null,
): Promise<string> {
  seq += 1;
  const id = randomUUID();
  const recipient = randomUUID();
  await q(
    `insert into core.recipients (id, owner_company_id, name, phone_e164) values ($1, $2, 'D', '+21620000099')`,
    [recipient, ids.companyA],
  );
  await q(
    `insert into core.orders (id, tracking_number, owner_company_id, created_by, service, payment_mode, freight_payer, total_millimes,
                              pickup_address_id, recipient_id, status, created_at, delivery_slot_end)
     values ($1, $2, $3, $4, $5, 'cashPickup', 'sender', 5000, $6, $7, $8, $9, $10)`,
    [
      id,
      `FG-K${String(seq).padStart(3, "0")}-0000`,
      ids.companyA,
      ids.userA,
      service,
      ids.addressA,
      recipient,
      status,
      createdAt,
      slotEnd,
    ],
  );
  return id;
}
const event = (
  orderId: string,
  subject: "order" | "parcel",
  to: string,
  at: string,
  subjectId = orderId,
) =>
  q(
    `insert into core.status_events (order_id, subject_type, subject_id, to_status, occurred_at) values ($1, $2, $3, $4, $5)`,
    [orderId, subject, subjectId, to, at],
  );
// The checks of 0033: accepted and arrived carry `accepted_at`; a refusal carries its reason (and only a refusal does).
const mission = (
  orderId: string,
  driver: string,
  kind: string,
  status: string,
  endReason: string | null = null,
) =>
  q(
    `insert into core.missions (order_id, driver_id, kind, status, end_reason, accepted_at, refusal_reason)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      orderId,
      driver,
      kind,
      status,
      endReason,
      status === "accepted" || status === "arrived" ? "2026-12-15T09:00:00Z" : null,
      status === "refused" ? "Too far" : null,
    ],
  );

const ALL_STAFF = ["management", "operations", "agent", "logistics", "customer_service", "admin"];
const NOT_STAFF = ["accountant", "cashier", "driver", "individual", "merchant"];
const cookies: Record<string, string> = {};

describe("BO-01 DR01: the dashboard of an empty platform", () => {
  it("DR01: every count is 0, the ratios and `oldest_waiting_since` are null, by_hour has 24 hours, and the answer fits the contract", async () => {
    cookies.operations = (await person("operations")).cookie;
    const res = await get("/v1/dashboard", cookies.operations);
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect(matchesContract(b), JSON.stringify(b)).toBe(true);
    expect(b).toMatchObject({
      period: "today",
      period_start: "2026-12-14T23:00:00.000Z",
      period_end: "2026-12-15T11:00:00.000Z",
      generated_at: "2026-12-15T11:00:00.000Z",
      counts: {
        orders_created: { current: 0, previous: 0 },
        late: 0,
        in_progress: 0,
        failed_pickups: 0,
        failed_deliveries: 0,
        on_time_delivery: null,
        delivery_success: null,
      },
      drivers: { available: 0, on_run: 0, offline: 0 },
      to_handle: {
        unconfirmed_too_long: 0,
        unassigned: { count: 0, oldest_waiting_since: null },
        open_incidents: 0,
        critical_claims: 0,
      },
      at_risk: [],
    });
    expect(b.by_hour).toHaveLength(24);
  });
});

describe("BO-01: one scenario, block by block", () => {
  let o: Record<string, string>;
  beforeAll(async () => {
    const d1 = (await person("driver")).id;
    const d2 = (await person("driver")).id;
    const d3 = (await person("driver")).id;
    await q("update core.accounts set full_name = 'Sami Test' where id = $1", [d1]);
    await q("update core.accounts set full_name = 'Lina Test' where id = $1", [d3]);
    o = {
      // Express, picked up 22:00Z yesterday: promise 10:00Z today, past: late. Its driver is on the run.
      express_late: await order("express", "in_transit", "2026-12-15T08:00:00Z"),
      // Standard, picked up 09:00Z yesterday: promise = Tunis midnight = 2026-12-14T23:00Z, past: late. The first pickup mission was withdrawn.
      standard_late: await order("standard", "picked_up", "2026-12-14T08:00:00Z"),
      // Programmée, slot ended 09:00Z today: late, whatever the state. Its pickup mission is finished with no end reason.
      scheduled_late: await order(
        "scheduled",
        "assigned",
        "2026-12-10T08:00:00Z",
        "2026-12-15T09:00:00Z",
      ),
      // Confirmed at 10:30Z, no driver: unassigned, no promise (not picked up).
      unassigned: await order("express", "confirmed", "2026-12-15T10:00:00Z"),
      // Delivered 05:00Z, picked up 01:00Z: promise 13:00Z, on time.
      on_time: await order("express", "delivered", "2026-12-15T00:30:00Z"),
      // Delivered 02:00Z today after the promise of 2026-12-14T23:00Z: not on time.
      not_on_time: await order("standard", "delivered", "2026-12-14T07:00:00Z"),
      // Programmée delivered with no slot end: no promise, left out of both sides.
      no_promise: await order("scheduled", "delivered", "2026-12-13T07:00:00Z"),
      // A failed pickup this morning.
      pickup_failed: await order("express", "pickup_failed", "2026-12-12T07:00:00Z"),
      // A week ago, same weekday: 2026-12-08 10:00 Tunis (counted) and 12:30 Tunis (after the cut at 12:00, hour 12 of last week).
      week_before: await order("standard", "delivered", "2026-12-08T09:00:00Z"),
      week_before_later: await order("standard", "delivered", "2026-12-08T11:30:00Z"),
    };
    await event(o.express_late!, "order", "picked_up", "2026-12-14T22:00:00Z");
    await event(o.standard_late!, "order", "picked_up", "2026-12-14T09:00:00Z");
    await event(o.unassigned!, "order", "confirmed", "2026-12-15T10:30:00Z");
    await event(o.on_time!, "order", "picked_up", "2026-12-15T01:00:00Z");
    await event(o.on_time!, "order", "delivered", "2026-12-15T05:00:00Z");
    await event(o.not_on_time!, "order", "picked_up", "2026-12-14T08:00:00Z");
    await event(o.not_on_time!, "order", "delivered", "2026-12-15T02:00:00Z");
    await event(o.no_promise!, "order", "delivered", "2026-12-15T03:00:00Z");
    await event(o.pickup_failed!, "order", "pickup_failed", "2026-12-15T06:00:00Z");
    // a parcel that fails twice counts twice, and is an open incident now
    await q(
      `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, status) values ($1, 'small', 800, 'codeOrPhotoWithPosition', 1, 'delivery_failed')`,
      [o.express_late],
    );
    const parcel = (await q("select id from core.parcels where order_id = $1", [o.express_late]))
      .rows[0].id as string;
    await event(o.express_late!, "parcel", "delivery_failed", "2026-12-15T07:00:00Z", parcel);
    await event(o.express_late!, "parcel", "delivery_failed", "2026-12-15T08:00:00Z", parcel);
    await mission(o.express_late!, d1, "pickup", "accepted");
    await mission(o.scheduled_late!, d1, "delivery", "arrived"); // the same driver again: counted once
    await mission(o.standard_late!, d2, "pickup", "finished", "driverRemoved"); // ended early: no name
    await mission(o.scheduled_late!, d3, "pickup", "finished");
    await mission(o.unassigned!, d2, "pickup", "refused"); // not an active pickup mission: still unassigned
  });

  it("DR01 counts.orders_created: this period, and the same weekday last week up to the same clock time", async () => {
    const b = (await get("/v1/dashboard?period=today", cookies.operations)).json();
    expect(matchesContract(b), JSON.stringify(b)).toBe(true);
    expect(b.counts.orders_created).toEqual({ current: 3, previous: 1 });
  });

  it("DR01 counts.late and in_progress: promises of Express, Standard and Programmée; an order before pickup is not late", async () => {
    const { counts } = (await get("/v1/dashboard", cookies.operations)).json();
    expect(counts.late).toBe(3);
    expect(counts.in_progress).toBe(5); // express_late, standard_late, scheduled_late, unassigned, pickup_failed
  });

  it("DR01 counts.failed_pickups and failed_deliveries: each failure counts", async () => {
    const { counts } = (await get("/v1/dashboard", cookies.operations)).json();
    expect(counts.failed_pickups).toBe(1);
    expect(counts.failed_deliveries).toBe(2);
  });

  it("DR01 counts.on_time_delivery: one on time of two with a promise; delivery_success: three delivered of three", async () => {
    const { counts } = (await get("/v1/dashboard", cookies.operations)).json();
    expect(counts.on_time_delivery).toEqual({ part: 1, whole: 2 });
    expect(counts.delivery_success).toEqual({ part: 3, whole: 3 });
  });

  it("DR01 by_hour: Tunis hours, null for the hours to come, the current hour of last week in full", async () => {
    const { by_hour } = (await get("/v1/dashboard", cookies.operations)).json();
    const at = (h: number) => by_hour[h];
    expect(by_hour.map((x: { hour: number }) => x.hour)).toEqual([...Array(24).keys()]);
    expect(at(1).current).toBe(1); // 00:30Z is 01:30 in Tunis
    expect(at(9).current).toBe(1); // 08:00Z
    expect(at(11).current).toBe(1); // 10:00Z
    expect(at(10).last_week).toBe(1); // 09:00Z a week ago
    expect(at(12)).toEqual({ hour: 12, current: 0, last_week: 1 }); // 11:30Z a week ago: after the cut, still in the full hour
    expect(at(13)).toEqual({ hour: 13, current: null, last_week: null });
  });

  it("DR01 by_hour is null for 7d and 30d, and the spans follow the contract", async () => {
    const week = (await get("/v1/dashboard?period=7d", cookies.operations)).json();
    expect(matchesContract(week), JSON.stringify(week)).toBe(true);
    expect(week.by_hour).toBeNull();
    expect(week.period_start).toBe("2026-12-08T23:00:00.000Z");
    expect(week.counts.orders_created).toEqual({ current: 8, previous: 2 });
    const month = (await get("/v1/dashboard?period=30d", cookies.operations)).json();
    expect(month.period_start).toBe("2026-11-15T23:00:00.000Z");
    expect(month.by_hour).toBeNull();
  });

  it("DR01 drivers: on_run counts distinct drivers with an accepted or arrived mission, on duty or not", async () => {
    const { drivers } = (await get("/v1/dashboard", cookies.operations)).json();
    // d1 is on the run; d2 and d3 are off duty.
    expect(drivers).toEqual({ available: 0, on_run: 1, offline: 2 });
  });

  it("DR01 to_handle: unassigned with its oldest wait, incidents now (an order and a parcel), nothing received and no claim", async () => {
    const { to_handle } = (await get("/v1/dashboard", cookies.operations)).json();
    expect(to_handle).toEqual({
      unconfirmed_too_long: 0,
      unassigned: { count: 1, oldest_waiting_since: "2026-12-15T10:30:00.000Z" },
      open_incidents: 2,
      critical_claims: 0,
    });
  });

  it("DR01 at_risk: late or unassigned, the most late first, nulls last, the driver of a live or fully done pickup only", async () => {
    const { at_risk } = (await get("/v1/dashboard", cookies.operations)).json();
    expect(at_risk).toEqual([
      expect.objectContaining({
        order_id: o.standard_late,
        eta_at: "2026-12-14T23:00:00.000Z",
        minutes_left: -720,
        driver_name: null,
      }),
      expect.objectContaining({
        order_id: o.scheduled_late,
        eta_at: "2026-12-15T09:00:00.000Z",
        minutes_left: -120,
        driver_name: "Lina Test",
      }),
      expect.objectContaining({
        order_id: o.express_late,
        eta_at: "2026-12-15T10:00:00.000Z",
        minutes_left: -60,
        driver_name: "Sami Test",
      }),
      expect.objectContaining({
        order_id: o.unassigned,
        eta_at: null,
        minutes_left: null,
        driver_name: null,
      }),
    ]);
    // no address, phone or amount
    expect(Object.keys(at_risk[0]).sort()).toEqual([
      "driver_name",
      "eta_at",
      "minutes_left",
      "order_id",
      "service",
      "status",
      "tracking_number",
    ]);
  });

  it("BO-01: management reads the counts although core.staff_reads_orders() leaves its role out of the orders policy (Helmi, 15 Dec)", async () => {
    const management = await person("management");
    const direct = await appDb.withActor(
      { userId: management.id, accountId: management.id, role: "management" },
      async (tx) => (await tx.execute(sql`select count(*)::int as n from core.orders`)).rows[0],
    );
    expect(direct).toEqual({ n: 0 });
    cookies.management = management.cookie;
    const b = (await get("/v1/dashboard", management.cookie)).json();
    expect(b.counts.in_progress).toBe(5);
  });
});

describe("BO-01 DR01: boundaries of the promise, of the period and of the lists", () => {
  let base: Json;
  let id: Record<string, string>;
  const dash = async () => (await get("/v1/dashboard?period=today", cookies.operations)).json();
  beforeAll(async () => {
    base = await dash();
    const d = (await person("driver")).id;
    const old = "2026-12-01T08:00:00Z"; // created before every period: orders_created does not move
    id = {
      // Express picked up exactly 12 h before now: the promise is now, not past (`<`, not `<=`).
      at_now: await order("express", "in_transit", old),
      // Express, promise 10:00Z, delivered exactly at 10:00Z: on time (`<=`).
      at_promise: await order("express", "delivered", old),
      // Events before period_start (2026-12-14T23:00Z): a failed pickup, a failed delivery and a last delivery.
      before: await order("express", "delivered", old),
      // A `proposed` pickup mission: not unassigned, not at risk.
      proposed: await order("express", "confirmed", old),
      // Two `confirmed` events: the wait runs from the last one.
      twice: await order("express", "confirmed", old),
      // Two `picked_up` events: the promise runs from the first one (10:00Z), so it is late.
      first_late: await order("express", "in_transit", old),
      // First picked_up 21:00Z the day before (promise 09:00Z), a later one at 09:00Z, delivered 10:00Z: late by the first.
      first_done: await order("express", "delivered", old),
    };
    await event(id.at_now!, "order", "picked_up", "2026-12-14T23:00:00Z");
    await event(id.at_promise!, "order", "picked_up", "2026-12-14T22:00:00Z");
    await event(id.at_promise!, "order", "delivered", "2026-12-15T10:00:00Z");
    await event(id.before!, "order", "picked_up", "2026-12-13T08:00:00Z");
    await event(id.before!, "order", "pickup_failed", "2026-12-14T22:59:59Z");
    await event(id.before!, "parcel", "delivery_failed", "2026-12-14T22:59:59Z");
    await event(id.before!, "order", "delivered", "2026-12-14T22:30:00Z");
    await event(id.proposed!, "order", "confirmed", "2026-12-15T10:45:00Z");
    await mission(id.proposed!, d, "pickup", "proposed");
    await event(id.twice!, "order", "confirmed", "2026-12-15T09:00:00Z");
    await event(id.twice!, "order", "confirmed", "2026-12-15T10:40:00Z");
    await event(id.first_late!, "order", "picked_up", "2026-12-14T22:00:00Z");
    await event(id.first_late!, "order", "picked_up", "2026-12-15T10:30:00Z");
    await event(id.first_done!, "order", "picked_up", "2026-12-14T21:00:00Z");
    await event(id.first_done!, "order", "picked_up", "2026-12-15T09:00:00Z");
    await event(id.first_done!, "order", "delivered", "2026-12-15T10:00:00Z");
  });

  it("DR01 counts.late: a promise equal to generated_at is not late; the first picked_up gives the promise, not a later one", async () => {
    const b = await dash();
    // open: at_now, proposed, twice, first_late (4 more); late: only first_late
    expect(b.counts.in_progress).toBe(base.counts.in_progress + 4);
    expect(b.counts.late).toBe(base.counts.late + 1);
    const ids = b.at_risk.map((r: { order_id: string }) => r.order_id);
    expect(ids).toContain(id.first_late);
    expect(ids).not.toContain(id.at_now);
    expect(b.at_risk.find((r: { order_id: string }) => r.order_id === id.first_late)).toMatchObject(
      {
        eta_at: "2026-12-15T10:00:00.000Z",
        minutes_left: -60,
      },
    );
  });

  it("DR01 counts.on_time_delivery: a delivery exactly at the promise is on time; the first picked_up gives the promise", async () => {
    const b = await dash();
    // at_promise on time; first_done late by its first pickup; `before` is outside the period
    expect(b.counts.on_time_delivery).toEqual({
      part: base.counts.on_time_delivery.part + 1,
      whole: base.counts.on_time_delivery.whole + 2,
    });
  });

  it("DR01 failed_pickups and failed_deliveries: an event before period_start is not counted", async () => {
    const { counts } = await dash();
    expect(counts.failed_pickups).toBe(base.counts.failed_pickups);
    expect(counts.failed_deliveries).toBe(base.counts.failed_deliveries);
  });

  it("DR01 to_handle.unassigned: a proposed pickup mission removes the order, from the list and from at_risk; the wait runs from the last confirmed event", async () => {
    const b = await dash();
    expect(b.to_handle.unassigned).toEqual({
      count: base.to_handle.unassigned.count + 1, // `twice` only
      oldest_waiting_since: "2026-12-15T10:30:00.000Z", // not 09:00Z, the first event of `twice`
    });
    const ids = b.at_risk.map((r: { order_id: string }) => r.order_id);
    expect(ids).toContain(id.twice);
    expect(ids).not.toContain(id.proposed);
  });

  it("DR01 drivers: a closed (non-active) driver account with an accepted mission does not raise on_run", async () => {
    const before = (await dash()).drivers.on_run;
    const closed = (await person("driver")).id;
    // accounts_closed_erased (0016): a closed account holds no identity.
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
         google_sub = null, password_hash = null, phone_verified_at = null where id = $1`,
      [closed],
    );
    const o2 = await order("express", "assigned", "2026-12-01T08:00:00Z");
    await mission(o2, closed, "pickup", "accepted");
    expect((await dash()).drivers.on_run).toBe(before);
  });

  it("DR01 at_risk: at most 10 rows, the most late first", async () => {
    for (let i = 0; i < 8; i += 1) {
      const extra = await order("express", "confirmed", "2026-12-01T08:00:00Z");
      await event(extra, "order", "confirmed", "2026-12-15T10:50:00Z");
    }
    const { at_risk } = await dash();
    expect(at_risk).toHaveLength(10);
    expect(at_risk[0].minutes_left).toBeLessThan(0);
    // the most late first: minutes_left never decreases down the list (nulls last)
    const left = at_risk.map((r: { minutes_left: number | null }) => r.minutes_left);
    const known = left.filter((m: number | null): m is number => m !== null);
    expect(known).toEqual([...known].sort((a: number, b: number) => a - b));
    expect(left.slice(0, known.length)).toEqual(known);
  });

  it("BO-01 drivers: available and offline follow the presence rule of the dispatch", async () => {
    const driver = async (seenAt: string | null, onDuty: boolean, platform = "android") => {
      const { id } = await person("driver");
      await q(
        "update core.driver_devices set last_seen_at = $2, platform = $3, enrolled_at = '2026-12-01T00:00:00Z' where driver_id = $1",
        [id, seenAt, platform],
      );
      await q("insert into core.driver_duty (driver_id, on_duty, since) values ($1, $2, $3)", [
        id,
        onDuty,
        "2026-12-15T06:00:00Z",
      ]);
    };
    const before = (await get("/v1/dashboard", cookies.operations)).json().drivers;
    await driver("2026-12-15T10:59:00Z", true); // seen a minute ago: available
    await driver("2026-12-15T10:50:00Z", true); // on duty, silent for more than 300 s: offline
    await driver("2026-12-15T10:59:00Z", false); // off duty: offline
    await driver("2026-12-15T10:59:00Z", true, "ios"); // iPhone with no recent position: the dispatch refuses it, neither
    const { drivers } = (await get("/v1/dashboard", cookies.operations)).json();
    expect(drivers).toEqual({
      available: before.available + 1,
      on_run: before.on_run,
      offline: before.offline + 2,
    });
  });

  it("BO-01 delivery_success: a return counts against, a recipient's refusal is left out", async () => {
    const ended = async (reasons: string[]) => {
      const id = await order("express", "returned", "2026-10-01T08:00:00Z");
      await q(
        `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, status) values ($1, 'small', 800, 'codeOrPhotoWithPosition', 1, 'returned')`,
        [id],
      );
      const parcel = (await q("select id from core.parcels where order_id = $1", [id])).rows[0]
        .id as string;
      for (const [n, reason] of reasons.entries())
        await q(
          `insert into core.status_events (order_id, subject_type, subject_id, to_status, reason_code, occurred_at) values ($1, 'parcel', $2, 'delivery_failed', $3, $4)`,
          [id, parcel, reason, `2026-12-15T0${n + 4}:00:00Z`],
        );
      await event(id, "order", "returned", "2026-12-15T09:00:00Z");
    };
    const success = async () =>
      (await get("/v1/dashboard", cookies.operations)).json().counts.delivery_success;
    const { part, whole } = await success(); // the other tests of this scenario delivered some
    await ended(["recipientAbsent"]);
    expect(await success()).toEqual({ part, whole: whole + 1 });
    await ended(["recipientAbsent", "recipientRefused"]); // the last failure is a refusal
    expect(await success()).toEqual({ part, whole: whole + 1 });
    await ended(["recipientRefused", "recipientAbsent"]);
    expect(await success()).toEqual({ part, whole: whole + 2 });
  });
});

describe("BO-01 DR01: who may call it", () => {
  it.each(ALL_STAFF)("DR01: %s gets 200 and an answer that fits the contract", async (role) => {
    const who = await person(role);
    const res = await get("/v1/dashboard?period=7d", who.cookie);
    expect([role, res.statusCode]).toEqual([role, 200]);
    expect(matchesContract(res.json())).toBe(true);
  });

  it.each(NOT_STAFF)("DR01: %s gets 403", async (role) => {
    const who = await person(role);
    expect([role, (await get("/v1/dashboard", who.cookie)).statusCode]).toEqual([role, 403]);
  });

  it("DR01: no session gets 401, an unknown period 400", async () => {
    expect((await get("/v1/dashboard")).statusCode).toBe(401);
    expect((await get("/v1/dashboard?period=90d", cookies.operations)).statusCode).toBe(400);
  });
});

describe("BO-01 DR02: the money of the dashboard", () => {
  it.each(["management", "operations", "accountant", "admin"])(
    "DR02: %s gets the money, zeros on a platform with no amount, for the month of the clock",
    async (role) => {
      const who = await person(role);
      const res = await get("/v1/dashboard/money", who.cookie);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        month: "2026-12",
        revenue_millimes: 0,
        cod_with_drivers_millimes: 0,
        cod_to_pay_out_millimes: 0,
        read_at: NOW.toISOString(),
      });
    },
  );

  it.each(["management", "operations", "admin", "agent", "logistics", "customer_service"])(
    "DR02: the dashboard of %s has no `money` key",
    async (role) => {
      const who = await person(role);
      const b = (await get("/v1/dashboard", who.cookie)).json();
      expect("money" in b).toBe(false);
      expect(matchesContract(b)).toBe(true);
    },
  );
});

describe("BO-01: the definer core.dashboard", () => {
  it("only fastgo_app may execute it; PUBLIC, the worker and the read-only login may not", async () => {
    const r = (
      await q(
        `select has_function_privilege('fastgo_app', p.oid, 'execute') as app,
                has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
                has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro,
                coalesce((select bool_or(a.grantee = 0) from aclexplode(p.proacl) a), false) as public_grant,
                pg_get_userbyid(p.proowner) as owner, p.prosecdef as definer, p.proconfig as config
           from pg_proc p where p.oid = 'core.dashboard(text, timestamptz)'::regprocedure`,
      )
    ).rows[0];
    expect(r).toEqual({
      app: true,
      worker: false,
      ro: false,
      public_grant: false,
      owner: "fastgo_order_writer",
      definer: true,
      config: ["search_path=pg_catalog, core, pg_temp"],
    });
  });

  it("DR01: a caller whose role is not one of the six is refused in the database too (42501), a customer included", async () => {
    for (const role of ["accountant", "cashier", "driver", "individual", "merchant"] as const) {
      const id = (await person(role)).id;
      await expectDbError(
        appDb.withActor(
          { userId: id, accountId: role === "merchant" ? ids.companyA : id, role },
          (tx) =>
            tx.execute(sql`select core.dashboard('today', ${NOW.toISOString()}::timestamptz)`),
        ),
        /forbidden/,
      );
    }
  });
});

// ---- to_handle: what waits too long, and the critical claims ----------------------------------------------------------------------
const toHandle = async (cookie = cookies.operations) =>
  (await get("/v1/dashboard", cookie)).json().to_handle as Json;
/** `seconds` before the API's clock. */
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000).toISOString();

describe("BO-01 R210: to_handle.unconfirmed_too_long", () => {
  let worker: Db;
  beforeAll(() => {
    worker = new Db(testDb.url("fastgo_worker"), 2);
  });
  afterAll(async () => {
    await worker?.close();
  });
  const quiet = () => q("update core.orders set status = 'confirmed' where status = 'received'");
  const received = (service: "express" | "standard" | "scheduled", seconds: number) =>
    order(service, "received", ago(seconds));
  /** One pass of the worker at the dashboard's clock: the ids of `among` it raises an alert for. */
  const alerted = async (among: string[]) => {
    const result = await runConfirmationAlerts(worker, () => NOW);
    const rows = (
      await q(
        `select entity_id from gestion.staff_alerts where kind = 'confirmationWaiting' and entity_id = any ($1)`,
        [among],
      )
    ).rows;
    expect(result).toEqual({ alerts: rows.length });
    return rows.map((r) => r.entity_id as string).sort();
  };

  it("R210 DR01: each service counts from the exact minute of its delay, as the alert pass does; other states never", async () => {
    await quiet();
    const due = [
      await received("express", 15 * 60),
      await received("express", 3 * 3600),
      await received("standard", 60 * 60),
      await received("scheduled", 60 * 60),
    ];
    const early = [
      await received("express", 15 * 60 - 1),
      await received("standard", 60 * 60 - 1),
      await received("scheduled", 60 * 60 - 1),
      // past the delay of Express, not the delay of the other services
      await received("standard", 15 * 60),
    ];
    for (const status of [
      "confirmed",
      "assigned",
      "picked_up",
      "in_transit",
      "pickup_failed",
      "delivered",
      "partially_delivered",
      "returned",
      "lost",
      "canceled",
    ])
      early.push(await order("express", status, ago(24 * 3600)));
    expect((await toHandle()).unconfirmed_too_long).toBe(due.length);
    expect(await alerted([...due, ...early])).toEqual([...due].sort());
  });

  it("R210 DR01: the delays in force are the ones used, and agree with the alert pass", async () => {
    await quiet();
    await q(
      "update core.pricing_settings set confirm_alert_express_minutes = 5, confirm_alert_standard_minutes = 120",
    );
    try {
      const due = [await received("express", 5 * 60), await received("standard", 120 * 60)];
      const early = [
        await received("express", 5 * 60 - 1),
        await received("standard", 120 * 60 - 1),
        await received("scheduled", 60 * 60),
      ];
      expect((await toHandle()).unconfirmed_too_long).toBe(2);
      expect(await alerted([...due, ...early])).toEqual([...due].sort());
    } finally {
      await q(
        "update core.pricing_settings set confirm_alert_express_minutes = 15, confirm_alert_standard_minutes = 60",
      );
      await quiet();
    }
  });
});

describe("BO-01 DR01 DR21: to_handle.critical_claims", () => {
  async function claim(category: string, priority: string, status = "open"): Promise<void> {
    const contact = category === "contact";
    const orderId = contact ? null : await order("express", "delivered", "2026-12-01T08:00:00Z");
    const ref = (
      await q(
        `insert into core.tickets (order_id, opened_by, category, created_at, updated_at) values ($1, $2, $3, $4, $4) returning ref`,
        [orderId, contact ? null : ids.userA, category, "2026-12-01T09:00:00Z"],
      )
    ).rows[0].ref as string;
    await q(
      `update core.tickets set priority = $2, status = $3::text, closed_at = case when $3::text = 'resolved' then $4::timestamptz end
        where ref = $1`,
      [ref, priority, status, "2026-12-14T09:00:00Z"],
    );
  }
  beforeAll(async () => {
    await claim("delay", "critical");
    await claim("damage", "critical", "to_complete");
    await claim("contact", "critical");
    await claim("contact", "critical");
    await claim("delay", "high");
    await claim("delay", "normal");
    await claim("contact", "normal");
    await claim("delay", "critical", "resolved");
    await claim("contact", "critical", "resolved");
  });

  it.each(ALL_STAFF)(
    "DR01 DR21: %s gets as many as the claim list of critical priority shows that role",
    async (role) => {
      const who = await person(role);
      const listed = await appDb.withActor(
        { userId: who.id, accountId: who.id, role: role as "agent" },
        async (tx) => {
          const r = await tx.execute(
            sql`select jsonb_array_length(core.claim_queue('open', null, 'critical', ${NOW.toISOString()}::timestamptz, null, 100,
                                                           ${NOW.toISOString()}::timestamptz) -> 'items') as n`,
          );
          return (r.rows[0] as { n: number }).n;
        },
      );
      // PROVISIONAL (cahier silent): management and logistics do not see the contact requests in that list, so not in the count.
      const expected = ["management", "logistics"].includes(role) ? 2 : 4;
      expect(listed).toBe(expected);
      expect((await toHandle(who.cookie)).critical_claims).toBe(expected);
    },
  );
});
