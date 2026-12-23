import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import pg from "pg";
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
    // as close_empty_delivery leaves it (0126), then the question answered: nothing holds the parcels any more
    await q(
      `update core.missions set status = 'finished', end_reason = 'withdrawn', finished_at = offered_at + interval '1 minute' where id = $1`,
      [offered.id],
    );
    expect(await stateOf(o)).toBe("manual");
    await q(
      `insert into core.order_weight_prices (order_id, status, base_total_millimes, base_lines, base_null_lines, previous_total_millimes,
                                             total_millimes, lines, null_lines, parcel_ids, asked_at)
       select $1, 'superseded', 0, '[]', '{}', 0, 0, '[]', '{}', array(select id from core.parcels where order_id = $1),
              (select offered_at + interval '30 seconds' from core.missions where id = $2)`,
      [o, offered.id],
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
          ...(login === "fastgo_worker" ? [] : ["select core.run_auto_dispatch(now(), 600)"]),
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
