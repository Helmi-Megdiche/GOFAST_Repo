import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import pg from "pg";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { Keys } from "../auth/crypto.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { dispatchOptions } from "../dispatch/wiring.ts";
import { runAutoDispatch } from "../dispatch/auto-dispatch.ts";
import { enrol } from "../driver/enrol-cli.ts";
import { runOfferTimeouts } from "../dispatch/offer-timeouts.ts";
import { driverOptions } from "../driver/wiring.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { purgeOldPositions } from "../driver/position-purge.ts";
import { readyDriver } from "./driver-ready.ts";
import { expectDbError, stagingEnrol, startRedis, startTestDb, type TestDb } from "./harness.ts";

// XA6 (BO-15, R302, R303, R304): automatic dispatch, over HTTP and the worker's definers, against a real database. It is off until the setting
// `auto_dispatch_lead_minutes` is set (request + approval); then the worker makes the first offer of a waiting order, and the offer code of R303
// goes on after a refusal or a timeout. Every decision is kept with why, per driver. Fake names and phones.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const PIN = "4821";
const MIN = 60_000;

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let worker: Db;
let app: NestFastifyApplication;
let migrator: pg.Client;
// RV-08: the API reads this clock (ahead of the database's now(), so a device is never seen before it was enrolled).
const clock = { now: Date.now() + 3_600_000 };
const passwords = new Passwords();
const at = (minutes: number) => new Date(clock.now + minutes * MIN).toISOString();
const ZONES = { alpha: randomUUID(), bravo: randomUUID() };
const SEC = 1000;

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 8);
  worker = new Db(testDb.url("fastgo_worker"), 2);
  migrator = new pg.Client({ connectionString: testDb.url("fastgo_migrator") });
  await migrator.connect();
  await stagingEnrol(testDb.superClient);
  const deps = {
    db,
    redis,
    authSecret: SECRET,
    totpKey: Buffer.alloc(32, 7),
    now: () => new Date(clock.now),
    passwords,
  };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    driverOptions(deps),
    merchantsOptions(deps),
    dispatchOptions({ authSecret: "s".repeat(40), db, now: () => new Date(clock.now) }),
  );
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(db),
    },
  );
  await testDb.superClient.query(
    `insert into core.zones (id, name, name_ar, name_en, governorate, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha', 'Tunis', true), ($2, 'Bravo', 'برافو', 'Bravo', 'Ariana', true)`,
    [ZONES.alpha, ZONES.bravo],
  );
}, 240_000);

afterAll(async () => {
  await app?.close();
  await migrator?.end().catch(() => undefined);
  redis?.disconnect();
  await db?.close().catch(() => undefined);
  await worker?.close().catch(() => undefined);
  await stopRedis?.();
  await testDb?.stop();
});

const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];
type Res = { statusCode: number; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Opts = { body?: unknown; cookie?: string; bearer?: string; key?: string };
const call = (method: "GET" | "POST" | "DELETE", url: string, opts: Opts = {}): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: "127.0.0.1",
    payload: opts.body as object | undefined,
    headers: {
      ...(opts.cookie ? { cookie: `session=${opts.cookie}`, origin: ORIGIN } : {}),
      ...(opts.bearer !== undefined ? { authorization: `Bearer ${opts.bearer}` } : {}),
      ...(opts.key ? { "idempotency-key": opts.key } : {}),
    },
  }) as unknown as Promise<Res>;

let seq = 0;
type Driver = { id: string; device: string; cookie: string; bearer: string };
/** A driver with a phone and both kinds of session. `since` null: no duty row (never on duty). */
async function driver(
  o: {
    platform?: "android" | "ios";
    since?: string | null;
    seen?: string | null;
    live?: string | null;
  } = {},
): Promise<Driver> {
  seq += 1;
  const done = await enrol(
    migrator,
    new Keys(SECRET),
    passwords,
    {
      name: `Karim Ben Salah ${seq}`,
      phone: `+2165${String(5000000 + seq)}`,
      label: "Samsung A14",
      ...(o.platform ? { platform: o.platform } : {}),
    },
    PIN,
  );
  const device = (
    await q("select id from core.driver_devices where driver_id = $1 and removed_at is null", [
      done.driverId,
    ])
  ).rows[0].id as string;
  const from = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [done.driverId],
    )
  ).rows[0].v as string;
  const store = new SessionStore(redis);
  const cookie = await store.create(done.driverId, true, from, { deviceId: device, bearer: false });
  const bearer = await store.create(done.driverId, true, from, { deviceId: device, bearer: true });
  const since = o.since === undefined ? at(-600) : o.since;
  if (since !== null)
    await q(`insert into core.driver_duty (driver_id, on_duty, since) values ($1, true, $2)`, [
      done.driverId,
      since,
    ]);
  const seen = o.seen === undefined ? at(0) : o.seen;
  // LIVE3 (0061): the live channel open as recently as the last request, unless the test says otherwise (`callOnly`).
  const live = o.live === undefined ? seen : o.live;
  await q(`update core.driver_devices set last_seen_at = $2, live_seen_at = $3 where id = $1`, [
    device,
    seen,
    live,
  ]);
  return { id: done.driverId, device, cookie, bearer };
}

/** A signed-in staff account of a role (a staff session is the fixed one). */
async function staff(role: string): Promise<{ id: string; cookie: string }> {
  const customer = role === "individual";
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ($1, $2, 'Compte Test') returning id`,
      [customer ? "customer" : "staff", role],
    )
  ).rows[0].id as string;
  const from = (
    await one(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).v as string;
  return { id, cookie: await new SessionStore(redis).create(id, !customer, from) };
}

type OrderSpec = {
  zone?: string;
  service?: string;
  status?: string;
  slotHours?: number;
  cod?: number[];
  sizes?: string[];
  fragile?: boolean;
  payment?: string;
  /** minutes before the clock the `confirmed` event happened; null: no event at all */
  confirmedAgo?: number | null;
};
let oseq = 0;
/** An order with both addresses, a recipient, its parcels and the event of its confirmation. Fake names and phones. */
async function order(o: OrderSpec = {}): Promise<string> {
  oseq += 1;
  const owner = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ('customer', 'individual', 'Client Test') returning id`,
    )
  ).rows[0].id as string;
  // COD only on a merchant order (an order with a company)
  const cashOnDelivery = (o.cod ?? []).some((c) => c > 0);
  const company = cashOnDelivery
    ? ((await q(`insert into core.companies (legal_name) values ('Boutique Test') returning id`))
        .rows[0].id as string)
    : null;
  const pickup = (
    await q(
      `insert into core.addresses (owner_account_id, owner_company_id, line, zone_id) values ($1, $2, 'Rue du Départ 1', $3) returning id`,
      [company ? null : owner, company, o.zone ?? ZONES.alpha],
    )
  ).rows[0].id as string;
  const dest = (
    await q(
      `insert into core.addresses (owner_account_id, owner_company_id, line, zone_id) values ($1, $2, 'Avenue de l''Arrivée 9', $3) returning id`,
      [company ? null : owner, company, ZONES.bravo],
    )
  ).rows[0].id as string;
  const recipient = (
    await q(
      `insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id) values ($1, $2, 'Leila Destinataire', $3, $4) returning id`,
      [company ? null : owner, company, `+2162099${String(1000 + oseq)}`, dest],
    )
  ).rows[0].id as string;
  const slot = new Date(clock.now + (o.slotHours ?? 5) * 3_600_000);
  const id = (
    await q(
      `insert into core.orders (tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, freight_payer, total_millimes,
                                pickup_address_id, recipient_id, status, departure_zone_id, arrival_zone_id, pickup_slot_start, pickup_slot_end, fragile)
       values ($1, $13, $14, $2, $3, $4, 'sender', 5000, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
      [
        `FG-Q${String(oseq).padStart(3, "0")}-0000`,
        owner,
        o.service ?? "standard",
        o.payment ?? "cashPickup",
        pickup,
        recipient,
        "received",
        o.zone ?? ZONES.alpha,
        ZONES.bravo,
        slot.toISOString(),
        new Date(slot.getTime() + 2 * 3_600_000).toISOString(),
        o.fragile ?? false,
        company ? null : owner,
        company,
      ],
    )
  ).rows[0].id as string;
  const cods = o.cod ?? [0];
  for (const [i, cod] of cods.entries())
    await q(
      `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, status, cod_millimes)
       values ($1, $2, 800, case when $4 > 0 then 'codeOrAgentPhoneWithSignatureAndPhoto' else 'codeOrPhotoWithPosition' end, $3, 'to_collect', $4)`,
      [id, o.sizes?.[i] ?? "small", i + 1, cod],
    );
  // the COD is set while the order is `received`; the status moves after the parcels exist
  await q(`update core.orders set status = $2 where id = $1`, [id, o.status ?? "confirmed"]);
  if (o.confirmedAgo !== null)
    await q(
      `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, occurred_at)
       values ($1, 'order', $1, 'received', 'confirmed', $2)`,
      [id, new Date(clock.now - (o.confirmedAgo ?? 30) * MIN).toISOString()],
    );
  return id;
}
/** A ready driver (R302 all green) seen at the clock: `seen` minutes ago. */
async function ready(
  o: {
    platform?: "android" | "ios";
    seen?: number | null;
    onDuty?: boolean;
    name?: string;
    insuranceUntil?: string | null;
    zones?: "all" | string[];
  } = {},
): Promise<Driver> {
  const d = await driver({ platform: o.platform, since: null });
  await readyDriver(q, d.id, {
    seen: o.seen === null ? null : at(-(o.seen ?? 0)),
    onDuty: o.onDuty ?? true,
    insuranceUntil: o.insuranceUntil,
    zones: o.zones,
  });
  if (o.name) await q(`update core.accounts set full_name = $2 where id = $1`, [d.id, o.name]);
  return d;
}
const assign = (cookie: string, orderId: string, d: Driver, via?: "app" | "phone") =>
  call("POST", "/v1/dispatch/assignments", {
    cookie,
    key: randomUUID(),
    body: { order_id: orderId, driver_id: d.id, ...(via ? { via } : {}) },
  });

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// ---- helpers of this file ---------------------------------------------------------------------------------------------------------------------
/** One pass of the worker `s` seconds after the API clock. */
const pass = (s: number) => runOfferTimeouts(worker, () => new Date(clock.now + s * SEC));
const accept = (d: Driver, mission: string) =>
  call("POST", `/v1/missions/${mission}/accept`, { cookie: d.cookie });
const refuse = (d: Driver, mission: string) =>
  call("POST", `/v1/missions/${mission}/refuse`, {
    cookie: d.cookie,
    body: { reason: "trop loin" },
  });
const unassign = (cookie: string, mission: string) =>
  call("DELETE", `/v1/dispatch/assignments?mission_id=${mission}&from=proposed`, {
    cookie,
    key: randomUUID(),
  });
const alertsOf = async (orderId: string) =>
  (
    await q("select * from gestion.staff_alerts where entity = 'order' and entity_id = $1", [
      orderId,
    ])
  ).rows as Json[];

/** An open cash session with an entry from ten days ago: the driver is late with a handover (R304). */
async function lateCash(d: Driver, amount = 5000, daysAgo = 10): Promise<void> {
  const then = new Date(clock.now - daysAgo * 86_400_000).toISOString();
  const old = await order({ payment: "cashPickup" });
  await q("update core.orders set status = 'canceled' where id = $1", [old]);
  const m = (
    await q(
      `insert into core.missions (order_id, driver_id, kind, status, offered_at) values ($1, $2, 'pickup', 'finished', now()) returning id`,
      [old, d.id],
    )
  ).rows[0].id as string;
  const s = (
    await q(
      `insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', $2) returning id`,
      [d.id, then],
    )
  ).rows[0].id as string;
  await q(
    `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, segment, kind, expected_millimes, collected_millimes, collected_at)
     values ($1, $2, $3, $4, 'b2c', 'freight', $6, $6, $5)`,
    [s, d.id, m, old, then, amount],
  );
}

let logistics: { id: string; cookie: string };
beforeAll(async () => {
  logistics = await staff("logistics");
});

const ZERO = { offered: 0, nobody: 0, alerts: 0, closed: 0, skipped: 0 };
/** One pass of automatic dispatch `s` seconds after the API clock. */
const auto = (s = 0, on: Db = worker) => runAutoDispatch(on, () => new Date(clock.now + s * SEC));
const lead = (minutes: number | null) =>
  q("update core.pricing_settings set auto_dispatch_lead_minutes = $1", [minutes]);
const choices = async (orderId: string) =>
  (await q("select * from core.auto_dispatch_choices where order_id = $1 order by seq", [orderId]))
    .rows as Json[];
const legMissions = async (orderId: string, kind = "pickup") =>
  (
    await q(
      `select id, driver_id, status, end_reason from core.missions where order_id = $1 and kind = $2 order by offered_at, created_at, id`,
      [orderId, kind],
    )
  ).rows as Json[];
const active = (list: Json[]) =>
  list.filter((m) => ["proposed", "accepted", "arrived"].includes(m.status) && !m.end_reason);
const queueItem = async (orderId: string) => {
  const res = await call("GET", "/v1/dispatch/queue?limit=100", { cookie: logistics.cookie });
  expect(res.statusCode).toBe(200);
  const body = res.json() as Json;
  return {
    lead: body.auto_dispatch_lead_minutes as number | null,
    item: (body.items as Json[]).find((i) => i.order_id === orderId),
  };
};
const stateOf = async (orderId: string) => (await queueItem(orderId)).item?.auto_dispatch;
const choicesOf = (orderId: string, cookie = logistics.cookie) =>
  call("GET", `/v1/dispatch/choices?order_id=${orderId}`, { cookie });
const noDriverAlerts = async (orderId: string) =>
  (await alertsOf(orderId)).filter((a) => a.kind === "noDriverFound");

/** The phone's latest point (R305) and the pin of the order's pickup. Fake points in Tunis. */
const position = (d: Driver, lng: number) =>
  q(
    `insert into core.driver_positions (driver_id, event_id, occurred_at, received_at, location, accuracy_m)
     values ($1, $2, $3, $3, ST_SetSRID(ST_MakePoint($4, 36.8), 4326), 5)`,
    [d.id, randomUUID(), at(0), lng],
  );
const pin = (orderId: string) =>
  q(
    `update core.addresses set location = ST_SetSRID(ST_MakePoint(10.18, 36.8), 4326)
      where id = (select pickup_address_id from core.orders where id = $1)`,
    [orderId],
  );

/** The pickup is done: the parcels are `status`, the order `picked_up`. */
async function pickedUp(orderId: string, d: Driver, status: "taken" | "at_depot"): Promise<void> {
  const then = new Date(clock.now - 20 * MIN).toISOString();
  await q(
    `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at, finished_at) values ($1, $2, 'pickup', 'finished', $3, $3, $3)`,
    [orderId, d.id, then],
  );
  await q("update core.parcels set status = $2 where order_id = $1", [orderId, status]);
  await q("update core.orders set status = 'picked_up' where id = $1", [orderId]);
}

beforeEach(async () => {
  await q(`delete from core.auto_dispatch_pauses`);
  await q(`delete from core.auto_dispatch_pause_waits`);
  await q(`delete from core.auto_dispatch_choices`);
  await q(`delete from gestion.staff_alerts`);
  await q(`update core.missions set expires_at = null where status = 'proposed'`);
  await q(
    `update core.orders set status = 'canceled' where status in ('received', 'confirmed', 'picked_up', 'in_transit')`,
  );
  await q(
    `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null, google_sub = null, password_hash = null, phone_verified_at = null
      where role = 'driver' and status = 'active'`,
  );
  await q(`update core.pricing_settings set mission_offer_seconds = 120`);
  await lead(360);
});

describe("BO-15 R303: the setting", () => {
  it("BO-15: automatic dispatch is off as the platform comes: no offer, no choice, and the queue says null", async () => {
    await lead(null);
    await ready({ name: "Off A" });
    const o = await order();
    expect(await auto()).toEqual(ZERO);
    expect(await legMissions(o)).toEqual([]);
    expect(await choices(o)).toEqual([]);
    const seen = await queueItem(o);
    expect(seen.lead).toBeNull();
    expect(seen.item!.auto_dispatch).toBeNull();
  });

  it("BO-15 ADM3: switched on by a request and its approval, the next pass offers the waiting order; a `received` order is never offered", async () => {
    await lead(null);
    const a = await ready({ name: "On A" });
    const held = await order({ status: "received" });
    await q("update core.orders set hold_reasons = '{latePayment}' where id = $1", [held]);
    const o = await order();
    const admin = await staff("admin");
    const management = await staff("management");
    const asked = await call("POST", "/v1/setting-changes", {
      cookie: admin.cookie,
      key: randomUUID(),
      body: { setting: "auto_dispatch_lead_minutes", value: 360 },
    });
    expect(asked.statusCode).toBe(201);
    expect(await auto()).toEqual(ZERO); // asked, not approved: still off
    const approved = await call("POST", `/v1/setting-changes/${asked.json().id}/approve`, {
      cookie: management.cookie,
      key: randomUUID(),
    });
    expect(approved.statusCode).toBe(200);
    expect((await queueItem(o)).lead).toBe(360);
    expect(await auto()).toEqual({ ...ZERO, offered: 1 });
    expect((await legMissions(o)).map((m) => [m.driver_id, m.status])).toEqual([
      [a.id, "proposed"],
    ]);
    expect(await legMissions(held)).toEqual([]);
    expect(await choices(held)).toEqual([]);
    const offers = await call("GET", "/v1/dispatch/offers?limit=100", { cookie: logistics.cookie });
    expect((offers.json().items as Json[]).find((i) => i.order_id === o)).toMatchObject({
      automatic: true,
    });
  });

  it("BO-15 T42: the queue says later, searching, slotOver and nobody, and only `searching` or `nobody` is offered", async () => {
    await lead(60);
    const o = await order({ slotHours: 5 });
    const old = await order({ slotHours: -5 });
    expect(await stateOf(o)).toBe("later");
    expect(await stateOf(old)).toBe("slotOver");
    expect(await auto()).toEqual(ZERO);
    await lead(360);
    expect(await stateOf(o)).toBe("searching");
    expect(await auto()).toEqual({ ...ZERO, nobody: 1 });
    expect(await stateOf(o)).toBe("nobody");
    expect(await legMissions(old)).toEqual([]);
    const a = await ready({ name: "Late A" });
    expect(await auto()).toEqual({ ...ZERO, offered: 1 });
    expect(active(await legMissions(o))[0]!.driver_id).toBe(a.id);
  });
});

describe("BO-15 R302 R303 R304: the choice and its reasons", () => {
  it("GES-06 DR36 BO-15: a leave is written in the choice and changes neither the offer nor its result", async () => {
    const d = await ready({ name: "On leave" });
    const file = (
      await one(
        "insert into gestion.staff_files (full_name, account_id, job, status, hired_on, created_at) values ('Livreur Test', $1, 'driver', 'employee', '2020-01-01', now()) returning id",
        [d.id],
      )
    ).id as string;
    await q(
      `insert into gestion.staff_leaves (staff_file_id, kind, first_day, last_day, status, created_at, created_by, decided_at, decided_by)
       values ($1, 'paid', current_date - 1, current_date + 7, 'approved', now(), $2, now(), $2)`,
      [file, logistics.id],
    );
    const o = await order({ cod: [0] });
    expect(await auto()).toEqual({ ...ZERO, offered: 1 });
    const [choice] = (await choicesOf(o)).json().items as Json[];
    expect(choice).toMatchObject({ outcome: "offered", driver_id: d.id });
    expect((choice!.candidates as Json[]).find((c) => c.driver_id === d.id)).toMatchObject({
      result: "chosen",
      reasons: ["onDuty", "free", "onLeave"],
    });
  });

  it("BO-15 R302 R304: the nearest free eligible driver gets the offer, and the choice says why for every driver", async () => {
    const other = await order();
    const pending = await ready({ name: "Pending" });
    expect((await assign(logistics.cookie, other, pending)).statusCode).toBe(201);
    const busy = await ready({ name: "Busy" });
    expect((await assign(logistics.cookie, await order(), busy, "phone")).statusCode).toBe(201);
    const off = await ready({ name: "Off duty", onDuty: false });
    const zone = await ready({ name: "Zone", zones: [ZONES.bravo] });
    const insurance = await ready({ name: "Insurance", insuranceUntil: "2020-01-01" });
    const cash = await ready({ name: "Cash" });
    await lateCash(cash);
    const ios = await ready({ name: "Iphone", platform: "ios" });
    const call_ = await ready({ name: "Call" });
    await q("update core.driver_devices set live_seen_at = null where driver_id = $1", [call_.id]);
    const far = await ready({ name: "A far" });
    const near = await ready({ name: "B near" });
    const o = await order({ cod: [0] });
    await pin(o);
    await position(near, 10.182);
    await position(far, 10.2);
    await position(busy, 10.1801);
    await q("update core.driver_duty set position_at = null where driver_id = $1", [ios.id]);
    // only this order waits: the others already have a mission
    expect(await auto()).toEqual({ ...ZERO, offered: 1 });
    const [m] = await legMissions(o);
    expect([m!.driver_id, m!.status]).toEqual([near.id, "proposed"]);

    const res = await choicesOf(o);
    expect(res.statusCode).toBe(200);
    const [choice] = res.json().items as Json[];
    expect(choice).toMatchObject({
      leg: "pickup",
      outcome: "offered",
      mission_id: m!.id,
      driver_id: near.id,
    });
    const by = new Map((choice!.candidates as Json[]).map((c) => [c.driver_id, c]));
    expect(by.size).toBe(10);
    const why = (d: Driver) => [by.get(d.id)!.result, by.get(d.id)!.reasons];
    expect(by.get(near.id)).toMatchObject({
      name: "B near",
      result: "chosen",
      distance_m: 200,
      distance_precision: "pin",
    });
    expect(by.get(far.id)).toMatchObject({ result: "eligible", distance_m: 1800 });
    expect(why(busy)).toEqual(["eligible", ["onDuty", "busy"]]);
    expect(why(pending)).toEqual(["excluded", ["onDuty", "busy", "offerPending"]]);
    expect(why(off)).toEqual(["excluded", expect.arrayContaining(["offDuty"])]);
    expect(why(zone)).toEqual(["excluded", ["onDuty", "free", "zoneNotCovered"]]);
    expect(why(insurance)).toEqual(["excluded", ["onDuty", "free", "insuranceExpired"]]);
    expect(why(cash)).toEqual(["excluded", ["onDuty", "free", "cashNotRemitted"]]);
    expect(why(ios)).toEqual(["excluded", ["onDuty", "free", "positionLost"]]);
    expect(why(call_)).toEqual(["excluded", ["onDuty", "free", "callOnly"]]);
    // rank: free before busy, nearest first among the free
    const order_ = (choice!.candidates as Json[]).map((c) => c.driver_id);
    expect(order_.slice(0, 3)).toEqual([near.id, far.id, busy.id]);

    const audit = (
      await q(
        "select actor_id, entity, entity_id, details from gestion.audit_events where action = 'autoDispatchOffered' and entity_id = $1",
        [m!.id],
      )
    ).rows;
    expect(audit).toEqual([
      {
        actor_id: null,
        entity: "mission",
        entity_id: m!.id,
        details: {
          order_id: o,
          leg: "pickup",
          driver_id: near.id,
          rank: 1,
          considered: 10,
          excluded: {
            offerPending: 1,
            offDuty: 1,
            zoneNotCovered: 1,
            insuranceExpired: 1,
            cashNotRemitted: 1,
            positionLost: 1,
            callOnly: expect.any(Number),
          },
        },
      },
    ]);
  });

  it("T14 R302 GES-03 BO-15: a driver without a vehicle is not chosen", async () => {
    const onFoot = await ready({ name: "A on foot" });
    await q("delete from core.vehicles where driver_id = $1", [onFoot.id]);
    const b = await ready({ name: "B with a moto" });
    const o = await order();
    expect(await auto()).toEqual({ ...ZERO, offered: 1 });
    const [c] = await choices(o);
    expect(c!.driver_id).toBe(b.id);
    expect((c!.candidates as Json[]).find((x) => x.driver_id === onFoot.id)!.reasons).toEqual(
      expect.arrayContaining(["insuranceExpired", "inspectionExpired"]),
    );
  });

  it("BO-15 R304: a driver whose cash is at the ceiling is passed over with cashCeiling", async () => {
    const full = await ready({ name: "A full" });
    await lateCash(full, 900_000_000, 0); // collected today: not late, over the ceiling
    const b = await ready({ name: "B free" });
    const o = await order();
    expect(await auto()).toEqual({ ...ZERO, offered: 1 });
    const [c] = await choices(o);
    expect(c!.driver_id).toBe(b.id);
    expect((c!.candidates as Json[]).find((x) => x.driver_id === full.id)!.reasons).toContain(
      "cashCeiling",
    );
  });

  it("BO-15: without a pin the distance is to the pickup zone (`zone`), and the drivers list of the dispatcher shows it", async () => {
    await q(
      `update core.zones set area = ST_GeogFromText('MULTIPOLYGON(((10.17 36.79,10.19 36.79,10.19 36.81,10.17 36.81,10.17 36.79)))') where id = $1`,
      [ZONES.alpha],
    );
    try {
      const d = await ready({ name: "Z" });
      await position(d, 10.19);
      const o = await order();
      const res = await call("GET", `/v1/dispatch/drivers?order_id=${o}`, {
        cookie: logistics.cookie,
      });
      expect((res.json().items as Json[]).find((i) => i.driver_id === d.id)).toMatchObject({
        distance_m: 900,
        distance_precision: "zone",
      });
    } finally {
      await q("update core.zones set area = null where id = $1", [ZONES.alpha]);
    }
  });
});

describe("BO-15 T42 R303: after a refusal or a timeout", () => {
  it("T42 R303 BO-15: next driver, `alreadyAsked`, never the same twice; then one `nobody` row, one alert after 10 min, closed on accept", async () => {
    const a = await ready({ name: "A" });
    const b = await ready({ name: "B" });
    const o = await order();
    expect(await auto()).toEqual({ ...ZERO, offered: 1 });
    const [first] = await legMissions(o);
    expect(first!.driver_id).toBe(a.id);
    expect((await refuse(a, first!.id)).statusCode).toBe(200);
    expect(await pass(1)).toEqual({ expired: 0, reoffered: 1, alerts: 0 });
    expect((await legMissions(o)).map((m) => m.driver_id)).toEqual([a.id, b.id]);
    const second = (await choices(o))[1]!;
    expect((second.candidates as Json[]).find((c) => c.driver_id === a.id)!.reasons).toContain(
      "alreadyAsked",
    );
    // the second lets it expire: nobody is left
    expect(await pass(123)).toEqual({ expired: 1, reoffered: 0, alerts: 0 });
    for (const s of [124, 130, 140]) {
      expect(await pass(s)).toEqual({ expired: 0, reoffered: 0, alerts: 0 });
      expect(await auto(s)).toEqual(ZERO);
    }
    expect((await legMissions(o)).map((m) => m.driver_id)).toEqual([a.id, b.id]);
    expect((await choices(o)).map((c) => c.outcome)).toEqual(["offered", "offered", "nobody"]);
    expect(await stateOf(o)).toBe("nobody");
    // decided at +123 s: no alert before 600 s have passed
    expect(await auto(722)).toEqual(ZERO);
    expect(await auto(723)).toEqual({ ...ZERO, alerts: 1 });
    expect(await auto(800)).toEqual(ZERO);
    expect(await noDriverAlerts(o)).toMatchObject([
      { rule: "R303", recipient_role: "logistics", handled_at: null },
    ]);

    clock.now += 15 * MIN;
    const c = await ready({ name: "C" });
    expect(await pass(1)).toEqual({ expired: 0, reoffered: 1, alerts: 0 });
    expect(await auto(2)).toEqual(ZERO); // offered, not yet accepted: the alert stays
    expect((await noDriverAlerts(o))[0]!.handled_at).toBeNull();
    const third = (await legMissions(o))[2]!;
    expect(third.driver_id).toBe(c.id);
    expect((await accept(c, third.id)).statusCode).toBe(200);
    expect(await auto(3)).toEqual({ ...ZERO, closed: 1 });
    expect((await noDriverAlerts(o))[0]!.handled_at).not.toBeNull();
  });

  it("BO-15 R303: a `nobody` written as a dispatcher assigns the order does not hide the next search and its alert", async () => {
    const a = await ready({ name: "Stale A" });
    const o = await order();
    expect((await assign(logistics.cookie, o, a)).statusCode).toBe(201);
    const [m] = await legMissions(o);
    // the drivers are judged without a lock: this row can be written just as the mission is made
    await q(
      `insert into core.auto_dispatch_choices (order_id, leg, outcome, candidates, decided_at)
         select order_id, 'pickup', 'nobody', '[]', offered_at from core.missions where id = $1`,
      [m!.id],
    );
    clock.now += SEC;
    expect((await refuse(a, m!.id)).statusCode).toBe(200);
    await pass(10);
    expect(await stateOf(o)).toBe("nobody");
    expect(await choices(o)).toHaveLength(2);
    await auto(10);
    expect(await noDriverAlerts(o)).toHaveLength(0);
    await auto(620);
    expect(await noDriverAlerts(o)).toHaveLength(1);
  });

  it("BO-15 R303: the alert closes when the order no longer waits", async () => {
    const o = await order();
    expect(await auto()).toEqual({ ...ZERO, nobody: 1 });
    expect(await auto(601)).toEqual({ ...ZERO, nobody: 1, alerts: 1 });
    await q("update core.orders set status = 'canceled' where id = $1", [o]);
    expect(await auto(602)).toEqual({ ...ZERO, closed: 1 });
  });

  it("BO-15 R303: one free driver and three orders: one offer at a time", async () => {
    const a = await ready({ name: "Solo" });
    const orders = [await order(), await order(), await order()];
    const open = async () =>
      (
        await q("select order_id from core.missions where driver_id = $1 and status = 'proposed'", [
          a.id,
        ])
      ).rows.map((r) => r.order_id as string);
    expect(await auto()).toEqual({ ...ZERO, offered: 1, nobody: 2 });
    expect(await open()).toHaveLength(1);
    const [first] = await open();
    expect(await auto(10)).toEqual({ ...ZERO, nobody: 2 });
    expect(await open()).toEqual([first]);
    const [m] = await legMissions(first!);
    expect((await refuse(a, m!.id)).statusCode).toBe(200);
    expect(await auto(20)).toEqual({ ...ZERO, offered: 1, nobody: 1 });
    expect(await open()).toHaveLength(1);
    expect((await open())[0]).not.toBe(first);
    expect(orders).toContain((await open())[0]);
  });

  it("BO-15 R303: one offer at a time also when the offers have no time limit", async () => {
    const a = await ready({ name: "Solo" });
    await order();
    await order();
    await q("update core.pricing_settings set mission_offer_seconds = null");
    try {
      expect(await auto()).toEqual({ ...ZERO, offered: 1, nobody: 1 });
      expect(await auto(10)).toEqual({ ...ZERO, nobody: 1 });
      const open = await q(
        "select expires_at from core.missions where driver_id = $1 and status = 'proposed'",
        [a.id],
      );
      expect(open.rows).toEqual([{ expires_at: null }]);
    } finally {
      await q("update core.pricing_settings set mission_offer_seconds = 120");
    }
  });

  it("BO-15 R303: an order refused before its lead time is searched, not `later`: the next driver is asked at once", async () => {
    await lead(60);
    const a = await ready({ name: "A" });
    const o = await order({ slotHours: 5 });
    const res = await assign(logistics.cookie, o, a);
    expect(res.statusCode).toBe(201);
    const [m] = await legMissions(o);
    expect((await refuse(a, m!.id)).statusCode).toBe(200);
    expect(await stateOf(o)).toBe("searching");
    expect(await pass(10)).toMatchObject({ reoffered: 0 });
    expect(await stateOf(o)).toBe("nobody");
    const b = await ready({ name: "B" });
    expect(await pass(20)).toMatchObject({ reoffered: 1 });
    expect(active(await legMissions(o))[0]!.driver_id).toBe(b.id);
  });

  it("BO-15 R303: the dispatcher takes an automatic offer back: the order stays manual", async () => {
    await ready({ name: "A" });
    await ready({ name: "B" });
    const o = await order();
    await auto();
    const [m] = await legMissions(o);
    expect((await unassign(logistics.cookie, m!.id)).statusCode).toBe(200);
    expect(await stateOf(o)).toBe("manual");
    expect(await auto(10)).toEqual(ZERO);
    expect(await pass(10)).toEqual({ expired: 0, reoffered: 0, alerts: 0 });
    expect(await legMissions(o)).toHaveLength(1);
  });

  it("BO-15 R303: a refused offer with no end stays with the dispatcher", async () => {
    const a = await ready({ name: "A" });
    await ready({ name: "B" });
    const o = await order();
    await q("update core.pricing_settings set mission_offer_seconds = null");
    await auto();
    const [m] = await legMissions(o);
    expect((await refuse(a, m!.id)).statusCode).toBe(200);
    expect(await stateOf(o)).toBe("manual");
    expect(await auto(10)).toEqual(ZERO);
  });

  it("BO-15 R208: a delivery offer the server withdrew because a weight price was asked is searched again once answered", async () => {
    const collector = await ready({ name: "Z collector", onDuty: false });
    const a = await ready({ name: "A" });
    const o = await order();
    await pickedUp(o, collector, "at_depot");
    expect((await assign(logistics.cookie, o, a)).statusCode).toBe(201);
    const offered = active(await legMissions(o, "delivery"))[0]!;
    // as close_empty_delivery leaves it (0126): withdrawn by the server, not taken back
    await q(
      `update core.missions set status = 'finished', end_reason = 'withdrawn', finished_at = offered_at + interval '1 minute' where id = $1`,
      [offered.id],
    );
    expect(await stateOf(o)).toBe("searching");
  });

  it("BO-15 R503: a delivery whose parcels the pickup driver still holds is left to people; after the depot it is offered, also when the depot withdrew an offer", async () => {
    const collector = await ready({ name: "Z collector", onDuty: false });
    const a = await ready({ name: "A" });
    const held = await order();
    await pickedUp(held, collector, "taken");
    expect(await stateOf(held)).toBe("manual");
    expect(await auto()).toEqual(ZERO);
    expect(await legMissions(held, "delivery")).toEqual([]);

    // the dispatcher offers it while it is held; the passage at the depot withdraws that offer
    expect((await assign(logistics.cookie, held, a)).statusCode).toBe(201);
    const parcel = (await one("select id from core.parcels where order_id = $1", [held])).id;
    clock.now += MIN;
    const received = await call("POST", `/v1/parcels/${parcel}/depot`, {
      cookie: logistics.cookie,
      key: randomUUID(),
      body: { from: "taken" },
    });
    expect(received.statusCode).toBe(200);
    expect((await legMissions(held, "delivery")).map((m) => m.end_reason)).toEqual(["withdrawn"]);
    expect(await stateOf(held)).toBe("searching");
    expect(await auto()).toEqual({ ...ZERO, offered: 1 });
    expect(active(await legMissions(held, "delivery"))[0]!.driver_id).toBe(a.id);
    const [c] = await choices(held);
    expect(c!.leg).toBe("delivery");
    expect((c!.candidates as Json[]).map((x) => x.distance_m)).toEqual([null, null]);

    // and one the dispatcher takes back once it is at the depot stays theirs
    const [, offered] = await legMissions(held, "delivery");
    clock.now += MIN;
    expect((await unassign(logistics.cookie, offered!.id)).statusCode).toBe(200);
    expect(await stateOf(held)).toBe("manual");
    expect(await auto(10)).toEqual(ZERO);
  });
});

const depot = async (orderId: string) => {
  const parcels = (
    await q(
      "select id from core.parcels where order_id = $1 and status = 'taken' order by position",
      [orderId],
    )
  ).rows as { id: string }[];
  return {
    parcels,
    receive: async (id: string) => {
      clock.now += MIN;
      const res = await call("POST", `/v1/parcels/${id}/depot`, {
        cookie: logistics.cookie,
        key: randomUUID(),
        body: { from: "taken" },
      });
      expect(res.statusCode).toBe(200);
    },
  };
};

describe("BO-15 R303: what staff took back stays theirs", () => {
  for (const n of [1, 2])
    it(`BO-15 R503: a delivery offer taken back while the pickup driver holds the ${n} parcel(s) stays manual when they reach the depot`, async () => {
      const collector = await ready({ name: "Z collector", onDuty: false });
      const a = await ready({ name: "A" });
      await ready({ name: "B" });
      const o = await order({ cod: Array(n).fill(0) });
      await pickedUp(o, collector, "taken");
      expect((await assign(logistics.cookie, o, a)).statusCode).toBe(201);
      const [offered] = await legMissions(o, "delivery");
      expect((await unassign(logistics.cookie, offered!.id)).statusCode).toBe(200);
      const { parcels, receive } = await depot(o);
      expect(parcels).toHaveLength(n);
      for (const [i, p] of parcels.entries()) {
        await receive(p.id);
        expect(await stateOf(o)).toBe("manual");
        expect(await auto(i)).toEqual(ZERO);
      }
      expect(await legMissions(o, "delivery")).toHaveLength(1);
    });
});

describe("BO-15 R302 R303 R502: who may be asked again, and which parcels", () => {
  it("BO-15 R502: after a failed pickup and a new window, the drivers asked before it may be asked again", async () => {
    const a = await ready({ name: "A" });
    const b = await ready({ name: "B" });
    const o = await order();
    await auto();
    const [first] = await legMissions(o);
    expect((await refuse(a, first!.id)).statusCode).toBe(200);
    await pass(1);
    const second = (await legMissions(o))[1]!;
    expect(second.driver_id).toBe(b.id);
    expect((await accept(b, second.id)).statusCode).toBe(200);
    await q("update core.missions set status = 'arrived', arrived_at = accepted_at where id = $1", [
      second.id,
    ]);
    const file = (
      await q(
        `insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at)
         values ($1, 'image/jpeg', 2000, $2, now()) returning id`,
        [`photo/${randomUUID()}`, "a".repeat(64)],
      )
    ).rows[0].id;
    const photo = (
      await q(
        `insert into core.mission_photos (mission_id, file_id, driver_id) values ($1, $2, $3) returning id`,
        [second.id, file, b.id],
      )
    ).rows[0].id;
    clock.now += MIN; // after the acceptance, and not ahead of the server's clock
    const failed = await call("POST", `/v1/missions/${second.id}/events`, {
      bearer: b.bearer,
      body: {
        event_id: randomUUID(),
        occurred_at: at(0),
        type: "pickupFailed",
        reason_code: "recipientAbsent",
        photo_id: photo,
      },
    });
    expect(failed.statusCode).toBe(200);
    const again = await call("POST", `/v1/orders/${o}/reschedule`, {
      cookie: logistics.cookie,
      body: { from: "pickup_failed", slot: { start_at: at(120), end_at: at(240) } },
    });
    expect(again.statusCode).toBe(200);
    expect(await auto(10)).toEqual({ ...ZERO, offered: 1 });
    expect(active(await legMissions(o))[0]!.driver_id).toBe(a.id);
    const last = (await choices(o)).at(-1)!;
    expect((last.candidates as Json[]).flatMap((c) => c.reasons)).not.toContain("alreadyAsked");
  });

  it("BO-15 R302 R303: a large parcel: the server never makes the first offer, the dispatcher does; after a refusal it goes on", async () => {
    const a = await ready({ name: "A" });
    const b = await ready({ name: "B" });
    const o = await order({ cod: [0, 0], sizes: ["small", "large"] });
    expect(await stateOf(o)).toBe("manual");
    expect(await auto()).toEqual(ZERO);
    expect(await legMissions(o)).toEqual([]);
    expect((await assign(logistics.cookie, o, a)).statusCode).toBe(201);
    const [m] = await legMissions(o);
    expect((await refuse(a, m!.id)).statusCode).toBe(200);
    expect(await stateOf(o)).toBe("searching");
    expect(await pass(1)).toMatchObject({ reoffered: 1 });
    expect(active(await legMissions(o))[0]!.driver_id).toBe(b.id);
  });

  it("BO-15 R302: a delivery is judged on the parcels that leave: a large one among them is left to the dispatcher", async () => {
    const collector = await ready({ name: "Z collector", onDuty: false });
    await ready({ name: "A" });
    const big = await order({ sizes: ["large"] });
    await pickedUp(big, collector, "at_depot");
    const small = await order({ cod: [0, 0], sizes: ["large", "small"] });
    await pickedUp(small, collector, "at_depot");
    await q(
      "update core.parcels set attempts = (select delivery_attempts_max from core.orders where id = $1) where order_id = $1 and size = 'large'",
      [small],
    );
    expect(await stateOf(big)).toBe("manual");
    expect(await stateOf(small)).toBe("searching");
    expect(await auto()).toEqual({ ...ZERO, offered: 1 });
    expect(await legMissions(big, "delivery")).toEqual([]);
  });
});

/** A second connection that holds what `lockSql` takes until `release`. */
async function holding(lockSql: string, values: unknown[]) {
  const c = new pg.Client({ connectionString: testDb.url("postgres") });
  await c.connect();
  await c.query("begin");
  await c.query(lockSql, values);
  return {
    c,
    release: async () => {
      await c.query("commit");
      await c.end();
    },
  };
}
/** Resolves once a statement of the worker waits for a lock. */
async function workerWaits() {
  for (let i = 0; i < 400; i++) {
    const r = await q(
      "select 1 from pg_stat_activity where usename = 'fastgo_worker' and wait_event_type = 'Lock'",
    );
    if (r.rowCount) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error("the pass never waited");
}
const lockNow = (orderId: string) =>
  q("select 1 from core.orders where id = $1 for no key update nowait", [orderId]);

describe("BO-15 R303: one short transaction per order", () => {
  it("BO-15 R303: while the pass waits on one order, the others are free: the one nobody was found for and the one already offered", async () => {
    const a = await ready({ name: "A", zones: [ZONES.alpha] });
    const b = await ready({ name: "B", zones: [ZONES.alpha] });
    const none = await order({ slotHours: 4, zone: ZONES.bravo });
    const first = await order({ slotHours: 5 });
    const second = await order({ slotHours: 6 });
    const later = await order({ slotHours: 7 });
    const held = await holding("select 1 from core.accounts where id = $1 for update", [b.id]);
    const run = auto();
    try {
      await workerWaits();
      await lockNow(none);
      await lockNow(first);
      await lockNow(later);
      // `later` has not had its turn: the dispatcher gives it by phone, and the pass then leaves it
      expect((await assign(logistics.cookie, later, a, "phone")).statusCode).toBe(201);
    } finally {
      await held.release();
    }
    expect(await run).toEqual({ ...ZERO, offered: 2, nobody: 1 });
    expect(active(await legMissions(second))[0]!.driver_id).toBe(b.id);
  });

  it("BO-15 R303: an error on one order is counted and the others go on", async () => {
    await ready({ name: "A" });
    await ready({ name: "B" });
    const bad = await order({ slotHours: 4 });
    const good = await order({ slotHours: 5 });
    await q(`create function core.zz_fail() returns trigger language plpgsql as $f$
      begin if new.order_id = '${bad}' then raise exception 'test failure'; end if; return new; end $f$`);
    await q(
      "create trigger zz_fail before insert on core.missions for each row execute function core.zz_fail()",
    );
    try {
      expect(await auto()).toEqual({ ...ZERO, offered: 1, skipped: 1 });
      expect(await legMissions(bad)).toEqual([]);
      expect(await legMissions(good)).toHaveLength(1);
    } finally {
      await q("drop trigger zz_fail on core.missions");
      await q("drop function core.zz_fail()");
    }
  });
});

describe("BO-15: the rank and the list of a choice", () => {
  const listOf = async (orderId: string) => {
    const [c] = await choices(orderId);
    const audit = await one(
      "select details from gestion.audit_events where action = 'autoDispatchOffered' and entity_id = $1",
      [c!.mission_id],
    );
    return { c: c!, rank: audit.details.rank as number, considered: audit.details.considered };
  };

  it("BO-15: the audit keeps the real place of the chosen driver in the list", async () => {
    const a = await ready({ name: "A" });
    const b = await ready({ name: "B" });
    const o = await order();
    // A goes off duty while the pass is about to take them
    const held = await holding("update core.driver_duty set on_duty = false where driver_id = $1", [
      a.id,
    ]);
    const run = auto();
    try {
      await workerWaits();
    } finally {
      await held.release();
    }
    expect(await run).toEqual({ ...ZERO, offered: 1 });
    const { c, rank } = await listOf(o);
    expect(c.driver_id).toBe(b.id);
    expect((c.candidates as Json[]).map((x) => [x.driver_id, x.result])).toEqual([
      [a.id, "excluded"],
      [b.id, "chosen"],
    ]);
    expect(rank).toBe(2);
  });

  it("BO-15: a driver whose account is closed during the pass is not kept in the list", async () => {
    const a = await ready({ name: "A" });
    const b = await ready({ name: "B" });
    const o = await order();
    const held = await holding(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
              google_sub = null, password_hash = null, phone_verified_at = null where id = $1`,
      [a.id],
    );
    const run = auto();
    try {
      await workerWaits();
    } finally {
      await held.release();
    }
    expect(await run).toEqual({ ...ZERO, offered: 1 });
    const { c, rank, considered } = await listOf(o);
    expect((c.candidates as Json[]).map((x) => x.driver_id)).toEqual([b.id]);
    expect([rank, considered]).toEqual([1, 1]);
  });
});

describe("BO-15: two passes at once", () => {
  it("BO-15 R303: two workers together, then a worker and a dispatcher: exactly one active mission, never an error 500", async () => {
    const second = new Db(testDb.url("fastgo_worker"), 2);
    try {
      for (let round = 0; round < 6; round++) {
        await q("update core.orders set status = 'canceled' where status = 'confirmed'");
        await q("update core.missions set expires_at = null where status = 'proposed'");
        const a = await ready({ name: `P${round}a` });
        await ready({ name: `P${round}b` });
        const o = await order();
        const both = await Promise.all([auto(0), auto(0, second)]);
        expect(both[0]!.offered + both[1]!.offered).toBe(1);
        expect(both[0]!.skipped + both[1]!.skipped).toBe(0);
        expect(active(await legMissions(o))).toHaveLength(1);

        await q("update core.missions set expires_at = null where status = 'proposed'");
        const o2 = await order();
        const [run, res] = await Promise.all([auto(1), assign(logistics.cookie, o2, a)]);
        expect([201, 409]).toContain(res.statusCode);
        expect(run.skipped).toBe(0);
        expect(active(await legMissions(o2))).toHaveLength(1);
      }
    } finally {
      await second.close();
    }
  });
});

describe("BO-15: rights and keeping", () => {
  it("DR07 BO-15: the choices are read by logistics, operations and admin; unknown order 404; no app login touches the table or the internal functions", async () => {
    const o = await order();
    for (const role of ["logistics", "operations", "admin"])
      expect((await choicesOf(o, (await staff(role)).cookie)).statusCode, role).toBe(200);
    expect((await choicesOf(o, (await staff("agent")).cookie)).statusCode).toBe(403);
    expect((await choicesOf(randomUUID())).statusCode).toBe(404);
    for (const login of ["fastgo_app", "fastgo_readonly", "fastgo_worker"] as const) {
      const c = new pg.Client({ connectionString: testDb.url(login) });
      await c.connect();
      try {
        for (const sql_ of [
          "select candidates from core.auto_dispatch_choices",
          "insert into core.auto_dispatch_choices (order_id) values (gen_random_uuid())",
          "update core.auto_dispatch_choices set candidates = '[]'",
          `select core.offer_next_driver('${o}', 'pickup', now())`,
          `select core.auto_dispatch_state('${o}', 'pickup', now())`,
          `select * from core.dispatch_ranked('${o}', now())`,
          ...(login === "fastgo_worker"
            ? []
            : [
                "select * from core.dispatch_offers_due(now())",
                `select core.dispatch_offer_order('${o}', 'pickup', false, now())`,
                "select core.run_no_driver_alerts(now(), 600)",
              ]),
        ])
          await expectDbError(c.query(sql_), /permission denied/);
      } finally {
        await c.end();
      }
    }
  });

  it("D9 BO-15: the position purge deletes the choices older than 90 days and no other", async () => {
    const o = await order();
    for (const days of [100, 80])
      await q(
        `insert into core.auto_dispatch_choices (order_id, leg, outcome, candidates, decided_at)
         values ($1, 'pickup', 'nobody', '[]', now() - make_interval(days => $2))`,
        [o, days],
      );
    await purgeOldPositions(worker);
    expect((await choices(o)).length).toBe(1);
    // whatever the clock it is given, the policy keeps what is younger
    await purgeOldPositions(worker, () => new Date(Date.now() + 365 * 24 * 3600_000));
    expect((await choices(o)).length).toBe(1);
  });
});

describe("BO-15 R303 DR08: the pause", () => {
  const HOUR_S = 3600;
  const pause = (cookie: string) => call("POST", "/v1/dispatch/pauses", { cookie });
  const resume = (cookie: string, id: string) =>
    call("DELETE", `/v1/dispatch/pauses/${id}`, { cookie });
  async function paused(cookie = logistics.cookie): Promise<Json> {
    const res = await pause(cookie);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    return res.json() as Json;
  }
  const resumed = async (id: string, cookie = logistics.cookie) =>
    expect((await resume(cookie, id)).statusCode).toBe(204);
  const inForce = async () =>
    (await call("GET", "/v1/dispatch/queue?limit=100", { cookie: logistics.cookie })).json()
      .auto_dispatch_pause as Json | null;
  const rows = async () =>
    (await q("select * from core.auto_dispatch_pauses order by paused_at, id")).rows as Json[];
  /** The audit rows of one pause (the table is append-only: they are never cleaned). */
  const audits = async (id: string) =>
    (
      await q(
        `select actor_id, actor_role, action from gestion.audit_events
          where entity = 'autoDispatchPause' and entity_id = $1 order by action`,
        [id],
      )
    ).rows as Json[];

  it("BO-15 DR08: one person of operations or logistics pauses alone and at once; the other roles get 403 and nothing is written", async () => {
    for (const role of ["agent", "customer_service", "accountant", "management", "individual"]) {
      const who = await staff(role);
      expect((await pause(who.cookie)).statusCode, role).toBe(403);
    }
    const d = await ready({ name: "Role D" });
    expect((await pause(d.cookie)).statusCode).toBe(403);
    expect(await rows()).toEqual([]);
    for (const role of ["operations", "logistics", "admin"]) {
      const who = await staff(role);
      const p = await paused(who.cookie);
      expect(p).toEqual({
        id: expect.any(String),
        paused_at: at(0),
        paused_by_name: "Compte Test",
      });
      for (const other of ["agent", "individual"])
        expect((await resume((await staff(other)).cookie, p.id)).statusCode, other).toBe(403);
      expect(await inForce()).toEqual(p);
      await resumed(p.id, who.cookie);
    }
    expect(await rows()).toHaveLength(3);
  });

  it("BO-15 R303: an order arriving during a pause gets no offer over hours, stays in the queue as `paused`, and raises noDriverFound after 10 minutes, not before", async () => {
    await paused();
    await ready({ name: "Pause A" });
    const o = await order({ confirmedAgo: 0 });
    expect(await stateOf(o)).toBe("paused");
    expect(await auto()).toEqual(ZERO);
    expect(await auto(599)).toEqual(ZERO);
    expect(await noDriverAlerts(o)).toEqual([]);
    expect(await auto(600)).toEqual({ ...ZERO, alerts: 1 });
    expect(await noDriverAlerts(o)).toMatchObject([{ rule: "R303", recipient_role: "logistics" }]);
    for (const hours of [1, 2, 4]) expect(await auto(hours * HOUR_S)).toEqual(ZERO);
    expect(await pass(2 * HOUR_S)).toMatchObject({ reoffered: 0 });
    expect(await legMissions(o)).toEqual([]);
    expect(await choices(o)).toEqual([]);
    expect((await queueItem(o)).item).toBeDefined();
  });

  it("BO-15 R303: the alert of a pause counts from the first pass that sees the order due, not from the pause", async () => {
    await lead(60);
    // due one hour after the clock: the window starts in two hours, the lead is one
    const o = await order({ slotHours: 2 });
    await paused();
    expect(await stateOf(o)).toBe("later");
    expect(await auto()).toEqual(ZERO);
    expect(await auto(HOUR_S)).toEqual(ZERO); // the pass that first sees it due
    expect(await auto(HOUR_S + 599)).toEqual(ZERO);
    expect(await auto(HOUR_S + 600)).toEqual({ ...ZERO, alerts: 1 });
  });

  it("BO-15: a pause changes only `searching` and `nobody`: later, slotOver, manual and off stay", async () => {
    await lead(60);
    const later = await order({ slotHours: 5 });
    const over = await order({ slotHours: -5 });
    const large = await order({ slotHours: 1, sizes: ["large"] });
    await paused();
    expect(await stateOf(later)).toBe("later");
    expect(await stateOf(over)).toBe("slotOver");
    expect(await stateOf(large)).toBe("manual");
    expect(await auto(600)).toEqual(ZERO);
    await lead(null);
    expect(await stateOf(later)).toBeNull();
    // the pause stays in force whatever the setting
    expect(await inForce()).not.toBeNull();
    expect(await auto(HOUR_S)).toEqual(ZERO);
  });

  it("BO-15 R303: the queue gives the pause and who paused; another person resumes, the next pass offers, and the alert closes on accept", async () => {
    const who = await staff("operations");
    await q("update core.accounts set full_name = 'Sonia Exploitation' where id = $1", [who.id]);
    expect(await inForce()).toBeNull();
    const p = await paused(who.cookie);
    expect(await inForce()).toEqual({
      id: p.id,
      paused_at: at(0),
      paused_by_name: "Sonia Exploitation",
    });
    const d = await ready({ name: "Resume A" });
    const o = await order({ confirmedAgo: 0 });
    expect(await auto()).toEqual(ZERO);
    expect(await auto(600)).toEqual({ ...ZERO, alerts: 1 });
    await resumed(p.id);
    expect(await inForce()).toBeNull();
    expect(await stateOf(o)).toBe("searching");
    expect(await auto()).toEqual({ ...ZERO, offered: 1 });
    expect((await accept(d, (await legMissions(o))[0]!.id)).statusCode).toBe(200);
    expect(await auto()).toEqual({ ...ZERO, closed: 1 });
    expect((await noDriverAlerts(o))[0]!.handled_at).not.toBeNull();
  });

  it("BO-15 R303: an offer already sent can still be accepted during a pause", async () => {
    const d = await ready({ name: "Sent A" });
    const o = await order();
    expect(await auto()).toEqual({ ...ZERO, offered: 1 });
    await paused();
    const [m] = await legMissions(o);
    expect(m!.status).toBe("proposed");
    expect((await accept(d, m!.id)).statusCode).toBe(200);
  });

  it("BO-15 R303: an offer that expires or is refused during a pause is not passed on; missionRefusals is still raised; it goes on after the resume", async () => {
    await q("update core.pricing_settings set mission_refusals_alert = 1");
    try {
      const a = await ready({ name: "Exp A" });
      const b = await ready({ name: "Exp B" });
      const o = await order({ slotHours: 4 });
      const r = await order({ slotHours: 5 });
      expect(await auto()).toEqual({ ...ZERO, offered: 2 });
      const p = await paused();
      const mine = (await legMissions(r))[0]!;
      expect((await refuse(mine.driver_id === a.id ? a : b, mine.id)).statusCode).toBe(200);
      expect(await auto()).toEqual(ZERO);
      expect(await pass(121)).toMatchObject({ expired: 1, reoffered: 0, alerts: 2 });
      expect((await legMissions(o)).map((m) => m.status)).toEqual(["expired"]);
      expect((await legMissions(r)).map((m) => m.status)).toEqual(["refused"]);
      expect([await stateOf(o), await stateOf(r)]).toEqual(["paused", "paused"]);
      expect((await alertsOf(o)).map((x) => x.kind)).toEqual(["missionRefusals"]);
      // ten minutes after its last offer ended, nobody has the order: the usual alert of R303 (the refusal at the clock, the expiry
      // two minutes later)
      expect(await auto(120)).toEqual(ZERO);
      expect(await auto(599)).toEqual(ZERO);
      expect(await auto(600)).toEqual({ ...ZERO, alerts: 1 });
      expect(await noDriverAlerts(r)).toHaveLength(1);
      expect(await auto(719)).toEqual(ZERO);
      expect(await auto(720)).toEqual({ ...ZERO, alerts: 1 });
      expect(await noDriverAlerts(o)).toHaveLength(1);
      await resumed(p.id);
      expect(await pass(122)).toMatchObject({ reoffered: 2 });
      for (const id of [o, r]) {
        const list = await legMissions(id);
        expect(list).toHaveLength(2);
        expect(list[1]!.driver_id).not.toBe(list[0]!.driver_id);
      }
    } finally {
      await q("update core.pricing_settings set mission_refusals_alert = null");
    }
  });

  it("BO-15 R303: a `nobody` from before the pause still alerts", async () => {
    const o = await order({ confirmedAgo: 0 });
    expect(await auto()).toEqual({ ...ZERO, nobody: 1 });
    await paused();
    expect(await stateOf(o)).toBe("paused");
    expect(await auto(600)).toEqual({ ...ZERO, alerts: 1 });
  });

  it("BO-15 ADM3: pausing twice and resuming twice write once; resuming an old pause leaves the one in force; who and when are kept and audited", async () => {
    const first = await staff("operations");
    const second = await staff("logistics");
    const p = await paused(first.cookie);
    expect(await paused(second.cookie)).toEqual(p);
    expect(await rows()).toHaveLength(1);
    await resumed(p.id, second.cookie);
    await resumed(p.id, first.cookie);
    expect(await rows()).toMatchObject([{ paused_by: first.id, resumed_by: second.id }]);
    const [row] = await rows();
    expect(row!.paused_at.toISOString()).toBe(at(0));
    expect(row!.resumed_at.toISOString()).toBe(at(0));
    expect(await audits(p.id)).toEqual([
      { actor_id: first.id, actor_role: "operations", action: "autoDispatchPaused" },
      { actor_id: second.id, actor_role: "logistics", action: "autoDispatchResumed" },
    ]);
    const next = await paused(first.cookie);
    expect(next.id).not.toBe(p.id);
    await resumed(p.id);
    expect(await inForce()).toEqual(next);
    expect(await audits(next.id)).toHaveLength(1);
    expect(await audits(p.id)).toHaveLength(2);
  });

  it("BO-15: with automatic dispatch off there is nothing to pause (409); an unknown pause is 404", async () => {
    await lead(null);
    const res = await pause(logistics.cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: {
        code: "STATE_CONFLICT",
        fields: [{ name: "auto_dispatch", reason: "autoDispatchOff" }],
      },
    });
    expect(await rows()).toEqual([]);
    expect((await resume(logistics.cookie, randomUUID())).statusCode).toBe(404);
  });

  it("BO-15 LIVE2: pausing and resuming each write one live event for the dispatch roles", async () => {
    await q("delete from core.outbox");
    const p = await paused();
    await paused();
    await resumed(p.id);
    await resumed(p.id);
    const events = (
      await q(
        "select payload from core.outbox where topic = 'live' and payload ->> 'name' = 'dispatch.pause' order by payload -> 'data' ->> 'paused' desc",
      )
    ).rows.map((r) => r.payload);
    const audience = { roles: ["agent", "operations", "logistics", "admin"] };
    expect(events).toEqual([
      { name: "dispatch.pause", data: { paused: true }, audience },
      { name: "dispatch.pause", data: { paused: false }, audience },
    ]);
  });

  it("BO-15 R303: an offer in flight makes the pause wait, and once it has answered no offer leaves", async () => {
    await ready({ name: "Race A" });
    await ready({ name: "Race B" });
    const o = await order({ slotHours: 4 });
    const next = await order({ slotHours: 5 });
    const c = new pg.Client({ connectionString: testDb.url("fastgo_worker") });
    await c.connect();
    let answered = false;
    let pending: Promise<Res> | undefined;
    try {
      await c.query("begin");
      const made = await c.query("select core.dispatch_offer_order($1, 'pickup', false, $2) as r", [
        o,
        at(0),
      ]);
      expect(made.rows[0].r).toBe("offered");
      pending = pause(logistics.cookie).then((res) => ((answered = true), res));
      for (let i = 0; ; i++) {
        const waiting = await q(
          "select 1 from pg_stat_activity where usename = 'fastgo_app' and wait_event_type = 'Lock' and wait_event = 'advisory'",
        );
        if (waiting.rowCount) break;
        if (i === 200) throw new Error("the pause never waited");
        await new Promise((done) => setTimeout(done, 25));
      }
      expect(answered).toBe(false);
      await c.query("commit");
    } finally {
      await c.end();
    }
    expect((await pending!).statusCode).toBe(200);
    expect(await auto()).toEqual(ZERO);
    const direct = await worker.withWorker(async (tx) =>
      tx.execute(
        sql`select core.dispatch_offer_order(${next}::uuid, 'pickup', false, ${at(0)}::timestamptz) as r`,
      ),
    );
    expect(direct.rows).toEqual([{ r: "skipped" }]);
    expect(await legMissions(o)).toHaveLength(1);
    expect(await legMissions(next)).toEqual([]);
  });

  it("DR08 BO-15: no app login touches the pauses table or the internal plan", async () => {
    for (const login of ["fastgo_app", "fastgo_worker", "fastgo_readonly"] as const) {
      const c = new pg.Client({ connectionString: testDb.url(login) });
      await c.connect();
      try {
        await expectDbError(
          c.query("select 1 from core.auto_dispatch_pauses"),
          /permission denied/,
        );
        await expectDbError(
          c.query("select * from core.auto_dispatch_plan($1, 'pickup', now())", [randomUUID()]),
          /permission denied/,
        );
        if (login !== "fastgo_app")
          await expectDbError(
            c.query("select core.pause_auto_dispatch(now())"),
            /permission denied/,
          );
      } finally {
        await c.end();
      }
    }
  });
});
