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
import { enrol } from "../driver/enrol-cli.ts";
import { runOfferTimeouts } from "../dispatch/offer-timeouts.ts";
import { driverOptions } from "../driver/wiring.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { readyDriver } from "./driver-ready.ts";
import { stagingEnrol, startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-296 (LIV-03, BO-06, R303, T42): the offer timeout, over HTTP and the worker's definer, against a real database. An app offer ends after
// `mission_offer_seconds` (G-32, 120 s, PROVISIONAL); the worker (login `fastgo_worker`) expires the offers nobody answered, offers the order to
// the next eligible driver, and alerts logistics after `mission_refusals_alert` refusals of one order (G-39, 3, PROVISIONAL). Fake names and phones.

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
/** A pickup mission with the end of its offer (made by 0048 or later) unless `end` is false (a mission that existed before 0048: expires_at NULL). */
const missionOf = async (orderId: string, driverId: string, status: string, end = true) =>
  q(
    `insert into core.missions (order_id, driver_id, kind, status, offered_at, expires_at, ${status === "refused" ? "refusal_reason," : ""} created_at)
     values ($1, $2, 'pickup', $3, now(), ${end ? "now() + interval '120 seconds'" : "null"}, ${status === "refused" ? "'trop loin'," : ""} now())`,
    [orderId, driverId, status],
  );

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
const missions = async (orderId: string) =>
  (
    await q(
      `select id, driver_id, status, end_reason, offered_at, expires_at from core.missions where order_id = $1 and kind = 'pickup' order by offered_at, id`,
      [orderId],
    )
  ).rows as Json[];
const eventsOf = async (orderId: string) =>
  (
    await q(
      `select subject_id, from_status, to_status, actor_id, via, occurred_at from core.status_events
        where order_id = $1 and subject_type = 'mission' order by seq`,
      [orderId],
    )
  ).rows as Json[];
const orderStatus = async (id: string) =>
  (await one("select status from core.orders where id = $1", [id])).status as string;
const alertsOf = async (orderId: string) =>
  (
    await q("select * from gestion.staff_alerts where entity = 'order' and entity_id = $1", [
      orderId,
    ])
  ).rows as Json[];

/** An open cash session with an entry from ten days ago: the driver is late with a handover, so R304 refuses a pickup with cash to collect. */
async function lateCash(d: Driver): Promise<void> {
  const old = await order({ payment: "cashPickup" });
  const m = (
    await q(
      `insert into core.missions (order_id, driver_id, kind, status, offered_at) values ($1, $2, 'pickup', 'finished', now()) returning id`,
      [old, d.id],
    )
  ).rows[0].id as string;
  const s = (
    await q(
      `insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', $2) returning id`,
      [d.id, new Date(clock.now - 10 * 86_400_000).toISOString()],
    )
  ).rows[0].id as string;
  await q(
    `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, segment, kind, expected_millimes, collected_millimes, collected_at)
     values ($1, $2, $3, $4, 'b2c', 'freight', 5000, 5000, $5)`,
    [s, d.id, m, old, new Date(clock.now - 10 * 86_400_000).toISOString()],
  );
}

let logistics: { id: string; cookie: string };
beforeAll(async () => {
  logistics = await staff("logistics");
});
// The passes of the worker see every order of the database: each test starts with nothing on offer, no driver on duty, no open order.
beforeEach(async () => {
  await q(`update core.orders set status = 'canceled' where status = 'confirmed'`);
  await q(`update core.missions set expires_at = null where status = 'proposed'`);
  await q(`update core.driver_duty set on_duty = false where on_duty`);
  await q(
    `update core.pricing_settings set mission_offer_seconds = 120, mission_refusals_alert = 3`,
  );
});

describe("T42 R303 G-32: the end of an offer", () => {
  it("T42 R303 G-32: an app offer carries expires_at = offered + 120 s; phone null; setting null = no limit", async () => {
    const a = await ready({ name: "A1" });
    const o1 = await order();
    const res = await assign(logistics.cookie, o1, a);
    expect(res.statusCode).toBe(201);
    const [m] = await missions(o1);
    expect(res.json()).toMatchObject({ status: "proposed", via: "app" });
    expect(res.json().expires_at).toBe(new Date(m!.offered_at.getTime() + 120 * SEC).toISOString());
    expect(m!.expires_at.getTime() - m!.offered_at.getTime()).toBe(120 * SEC);

    // a phone assignment is accepted on the spot: no end
    const b = await ready({ name: "B1" });
    const o2 = await order();
    const phone = await assign(logistics.cookie, o2, b, "phone");
    expect(phone.statusCode).toBe(201);
    expect(phone.json()).toMatchObject({ status: "accepted", via: "phone", expires_at: null });
    expect((await missions(o2))[0]!.expires_at).toBeNull();

    // the setting is edited: another delay; NULL: the offer never ends
    await q("update core.pricing_settings set mission_offer_seconds = 45");
    const c = await ready({ name: "C1" });
    const o3 = await order();
    const r3 = await assign(logistics.cookie, o3, c);
    const [m3] = await missions(o3);
    expect(m3!.expires_at.getTime() - m3!.offered_at.getTime()).toBe(45 * SEC);
    expect(r3.json().expires_at).toBe(m3!.expires_at.toISOString());
    await q("update core.pricing_settings set mission_offer_seconds = null");
    const d = await ready({ name: "D1" });
    const o4 = await order();
    const r4 = await assign(logistics.cookie, o4, d);
    expect(r4.statusCode).toBe(201);
    expect(r4.json().expires_at).toBeNull();
    expect((await missions(o4))[0]!.expires_at).toBeNull();
    // an offer with no end never expires (the two offers above with an end are set aside)
    await q(
      "update core.missions set expires_at = null where status = 'proposed' and order_id <> $1",
      [o4],
    );
    expect(await pass(86_400)).toEqual({ expired: 0, reoffered: 0, alerts: 0 });
    expect((await missions(o4))[0]!.status).toBe("proposed");
    await expect(q("update core.pricing_settings set mission_offer_seconds = 0")).rejects.toThrow(
      /mission_offer_seconds/,
    );
  });

  it("T42 R303: no answer by expires_at -> expired, re-offered to the next eligible driver (not the same one, not a blocked one), the order stays confirmed", async () => {
    const a = await ready({ name: "A2" });
    const blocked = await ready({ name: "A0", insuranceUntil: "2020-01-01" });
    const b = await ready({ name: "B2" });
    const o = await order();
    expect((await assign(logistics.cookie, o, a)).statusCode).toBe(201);
    const [first] = await missions(o);
    // before the end: nothing
    expect(await pass(119)).toEqual({ expired: 0, reoffered: 0, alerts: 0 });
    // R303: the offer is live AT expires_at (accept_mission refuses only after it): the pass at +120 s is a no-op, +121 s expires it
    expect(await pass(120)).toEqual({ expired: 0, reoffered: 0, alerts: 0 });
    expect((await missions(o))[0]!.status).toBe("proposed");
    expect(await pass(121)).toEqual({ expired: 1, reoffered: 1, alerts: 0 });
    const list = await missions(o);
    expect(list.map((m) => [m.driver_id, m.status])).toEqual([
      [a.id, "expired"],
      [b.id, "proposed"],
    ]);
    expect(list[1]!.expires_at.getTime() - list[1]!.offered_at.getTime()).toBe(120 * SEC);
    expect(list[1]!.offered_at.getTime()).toBe(clock.now + 121 * SEC);
    expect(await orderStatus(o)).toBe("confirmed");
    // the history: the end of the first offer (no actor, at its expires_at), then the new offer (no actor, via app)
    const events = await eventsOf(o);
    expect(
      events.map((e) => [e.subject_id, e.from_status, e.to_status, e.actor_id, e.via]),
    ).toEqual([
      [first!.id, null, "proposed", logistics.id, "app"],
      [first!.id, "proposed", "expired", null, null],
      [list[1]!.id, null, "proposed", null, "app"],
    ]);
    expect(events[1]!.occurred_at.getTime()).toBe(first!.expires_at.getTime());
    // the second driver does not answer either: the only driver left is a blocked one, never offered
    expect(await pass(242)).toEqual({ expired: 1, reoffered: 0, alerts: 0 });
    expect((await missions(o)).map((m) => m.driver_id)).not.toContain(blocked.id);
    expect(await orderStatus(o)).toBe("confirmed");
  });

  it("T42 R303: a refusal is re-offered to the next driver too", async () => {
    const a = await ready({ name: "A3" });
    const b = await ready({ name: "B3" });
    const o = await order();
    const offer = await assign(logistics.cookie, o, a);
    expect((await refuse(a, offer.json().mission_id)).statusCode).toBe(200);
    expect(await pass(1)).toEqual({ expired: 0, reoffered: 1, alerts: 0 });
    expect((await missions(o)).map((m) => [m.driver_id, m.status])).toEqual([
      [a.id, "refused"],
      [b.id, "proposed"],
    ]);
    // a second pass changes nothing: the order has an offer on
    expect(await pass(2)).toEqual({ expired: 0, reoffered: 0, alerts: 0 });
    expect(await missions(o)).toHaveLength(2);
    // the second driver accepts: the order is assigned and no pass offers it again
    const [, second] = await missions(o);
    expect((await accept(b, second!.id)).statusCode).toBe(200);
    expect(await pass(500)).toEqual({ expired: 0, reoffered: 0, alerts: 0 });
    expect(await orderStatus(o)).toBe("assigned");
  });

  it("T42 LIVE3 LIV-03: each offer, refusal, expiry and re-offer writes `driver.mission` for the mission's driver only, with the countdown's expires_at", async () => {
    const a = await ready({ name: "A9" });
    const b = await ready({ name: "B9" });
    const o = await order();
    const liveOf = async (driverId: string) =>
      (
        await q(
          `select payload from core.outbox
            where topic = 'live' and payload->>'name' = 'driver.mission' and payload->'audience'->'accounts' ? $1
            order by created_at, id`,
          [driverId],
        )
      ).rows.map((r) => r.payload as { data: Record<string, unknown>; audience: unknown });
    const offer = await assign(logistics.cookie, o, a);
    const [first] = await missions(o);
    const offered = await liveOf(a.id);
    expect(offered).toEqual([
      {
        name: "driver.mission",
        data: {
          mission_id: offer.json().mission_id,
          kind: "pickup",
          status: "proposed",
          expires_at: first!.expires_at.toISOString(),
        },
        audience: { accounts: [a.id] },
      },
    ]);
    expect((await refuse(a, offer.json().mission_id)).statusCode).toBe(200);
    expect((await liveOf(a.id)).map((p) => p.data.status)).toEqual(["proposed", "refused"]);
    expect(await liveOf(b.id)).toEqual([]);
    // the worker's re-offer goes to the next driver, then expires
    expect(await pass(1)).toEqual({ expired: 0, reoffered: 1, alerts: 0 });
    expect((await liveOf(b.id)).map((p) => p.data.status)).toEqual(["proposed"]);
    expect(await pass(1 + 121)).toMatchObject({ expired: 1 });
    expect((await liveOf(b.id)).map((p) => p.data.status)).toEqual(["proposed", "expired"]);
    // A heard nothing about B's mission
    expect((await liveOf(a.id)).map((p) => p.data.status)).toEqual(["proposed", "refused"]);
  });

  it("T42 R303 G-39: after 3 refused/expired missions on one order, one alert for logistics; a second pass writes none; setting null = no alert", async () => {
    const a = await ready({ name: "A4" });
    const b = await ready({ name: "B4" });
    const c = await ready({ name: "C4" });
    const d = await ready({ name: "D4" });
    const o = await order();
    const first = await assign(logistics.cookie, o, a);
    expect(await pass(121)).toMatchObject({ expired: 1, reoffered: 1, alerts: 0 }); // a expired, b offered
    expect((await refuse(b, (await missions(o))[1]!.id)).statusCode).toBe(200);
    expect(await pass(122)).toMatchObject({ reoffered: 1, alerts: 0 }); // c offered
    expect((await refuse(c, (await missions(o))[2]!.id)).statusCode).toBe(200);
    // the third end: the alert, and the order goes on to the fourth driver
    expect(await pass(123)).toEqual({ expired: 0, reoffered: 1, alerts: 1 });
    expect((await missions(o)).map((m) => [m.driver_id, m.status])).toEqual([
      [a.id, "expired"],
      [b.id, "refused"],
      [c.id, "refused"],
      [d.id, "proposed"],
    ]);
    expect(first.statusCode).toBe(201);
    const alerts = await alertsOf(o);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: "missionRefusals",
      rule: "R303",
      recipient_role: "logistics",
      entity: "order",
      entity_id: o,
      driver_id: null,
      details: { refusals: 3 },
      dedupe_key: `R303:${o}`,
    });
    expect(await pass(124)).toEqual({ expired: 0, reoffered: 0, alerts: 0 });
    expect(await alertsOf(o)).toHaveLength(1);
    // a fourth refusal does not raise a second one
    expect((await refuse(d, (await missions(o))[3]!.id)).statusCode).toBe(200);
    expect((await pass(125)).alerts).toBe(0);
    expect(await alertsOf(o)).toHaveLength(1);

    // the logistics manager reads it through the app login (RLS: the role it is addressed to), nobody else does
    const seen = await db.withActor(
      { id: logistics.id, role: "logistics", staff: true, company: null } as never,
      (tx) =>
        tx.execute(sql`select entity_id from gestion.staff_alerts where kind = 'missionRefusals'`),
    );
    expect((seen.rows as Json[]).map((r) => r.entity_id)).toContain(o);

    // LIVE2: the same alert is pushed live to logistics (an `alert.created` row of the outbox, written in the pass's transaction)
    const pushed = (
      await q(
        `select payload from core.outbox where topic = 'live' and payload->>'name' = 'alert.created' and payload->'data'->>'order_id' = $1`,
        [o],
      )
    ).rows.map((r) => r.payload);
    expect(pushed).toEqual([
      {
        name: "alert.created",
        audience: { roles: ["logistics"] },
        data: {
          alert_id: alerts[0]!.id,
          kind: "missionRefusals",
          rule: "R303",
          recipient_role: "logistics",
          driver_id: null,
          order_id: o,
          tracking_number: expect.stringMatching(/^FG-[A-Z0-9]{4}-[A-Z0-9]{4}$/),
          document_number: null,
          ticket_ref: null,
          vehicle_paper: null,
          created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
        },
      },
    ]);
    // and the dispatch queue hears each end and each new offer of the order's missions
    const missionEvents = (
      await q(
        `select payload->'data'->>'status' as status, payload->'data'->>'kind' as kind from core.outbox where topic = 'live' and payload->>'name' = 'mission.status' and payload->'data'->>'order_id' = $1`,
        [o],
      )
    ).rows;
    expect(missionEvents.map((r) => r.status)).toEqual(
      expect.arrayContaining(["proposed", "expired", "refused"]),
    );
    expect(new Set(missionEvents.map((r) => r.kind))).toEqual(new Set(["pickup"]));

    // NULL: no alert, however many refusals
    await q("update core.pricing_settings set mission_refusals_alert = null");
    const o2 = await order();
    const x = await ready({ name: "X4" });
    for (const status of ["refused", "refused", "expired", "refused"])
      await missionOf(o2, x.id, status);
    expect((await pass(200)).alerts).toBe(0);
    expect(await alertsOf(o2)).toEqual([]);
    // and the threshold is read at each pass
    await q("update core.pricing_settings set mission_refusals_alert = 4");
    expect((await pass(201)).alerts).toBe(1);
    expect(await alertsOf(o2)).toHaveLength(1);
  });
});

describe("T42 R303: the race with the driver, the queue, the staff", () => {
  it("T42: a driver who accepts before the pass keeps the mission; an expired offer can no longer be accepted (409 expired)", async () => {
    const a = await ready({ name: "A5" });
    const b = await ready({ name: "B5" });
    const o1 = await order();
    const m1 = (await assign(logistics.cookie, o1, a)).json().mission_id as string;
    expect((await accept(a, m1)).statusCode).toBe(200);
    // the pass comes after the end of the offer, but the driver was first
    expect(await pass(500)).toEqual({ expired: 0, reoffered: 0, alerts: 0 });
    expect((await missions(o1)).map((m) => m.status)).toEqual(["accepted"]);
    expect(await orderStatus(o1)).toBe("assigned");

    // the end passed (the API's clock), the worker has not run yet: the answer is 409 expired, nothing is written
    const o2 = await order();
    const m2 = (await assign(logistics.cookie, o2, b)).json().mission_id as string;
    clock.now += 121 * SEC;
    try {
      const late = await accept(b, m2);
      expect([late.statusCode, late.json().error.code, late.json().error.fields]).toEqual([
        409,
        "STATE_CONFLICT",
        [{ name: "status", reason: "expired" }],
      ]);
      expect((await missions(o2))[0]!.status).toBe("proposed");
      expect(await pass(0)).toMatchObject({ expired: 1 });
      expect((await missions(o2))[0]!.status).toBe("expired");
      expect((await accept(b, m2)).statusCode).toBe(409);
    } finally {
      clock.now -= 121 * SEC;
    }
  });

  it("T42: no eligible driver left -> nothing offered, order still in GET /v1/dispatch/queue", async () => {
    const a = await ready({ name: "A6" });
    await ready({ name: "B6", insuranceUntil: "2020-01-01" }); // blocked
    await ready({ name: "C6", onDuty: false }); // off duty
    const o = await order({ slotHours: 3 });
    expect((await assign(logistics.cookie, o, a)).statusCode).toBe(201);
    expect(await pass(121)).toEqual({ expired: 1, reoffered: 0, alerts: 0 });
    expect((await missions(o)).map((m) => [m.driver_id, m.status])).toEqual([[a.id, "expired"]]);
    expect(await orderStatus(o)).toBe("confirmed");
    const res = await call("GET", "/v1/dispatch/queue?limit=100", { cookie: logistics.cookie });
    expect(res.statusCode).toBe(200);
    const item = (res.json().items as Json[]).find((i) => i.order_id === o);
    expect(item).toMatchObject({ order_id: o, refusals: 1 });
    // a driver who comes on duty later gets it at the next pass
    const late = await ready({ name: "D6" });
    expect(await pass(130)).toEqual({ expired: 0, reoffered: 1, alerts: 0 });
    expect((await missions(o)).map((m) => [m.driver_id, m.status])).toEqual([
      [a.id, "expired"],
      [late.id, "proposed"],
    ]);
  });

  it("T42: a second pass is a no-op, and a mission staff unassigned is not re-offered", async () => {
    const a = await ready({ name: "A7" });
    await ready({ name: "B7" });
    const o = await order();
    const m = (await assign(logistics.cookie, o, a)).json().mission_id as string;
    expect(await pass(121)).toEqual({ expired: 1, reoffered: 1, alerts: 0 });
    const afterFirst = await q(
      "select count(*)::int as n from core.status_events where order_id = $1",
      [o],
    );
    expect(await pass(121)).toEqual({ expired: 0, reoffered: 0, alerts: 0 });
    expect(
      (await q("select count(*)::int as n from core.status_events where order_id = $1", [o])).rows,
    ).toEqual(afterFirst.rows);
    expect(m).toBeTruthy();

    // staff withdraw the offer of another order: it ends `finished`, the order waits in the queue, the worker leaves it alone
    const c = await ready({ name: "C7" });
    const o2 = await order();
    const m2 = (await assign(logistics.cookie, o2, c)).json().mission_id as string;
    const del = await unassign(logistics.cookie, m2);
    expect([del.statusCode, del.json().end_reason]).toEqual([200, "withdrawn"]);
    expect(await pass(130)).toEqual({ expired: 0, reoffered: 0, alerts: 0 });
    expect((await missions(o2)).map((x) => [x.status, x.end_reason])).toEqual([
      ["finished", "withdrawn"],
    ]);
    expect(await orderStatus(o2)).toBe("confirmed");
  });

  it("T42 R304: a driver the cash rule refuses is skipped (nothing written for him), the next one gets the offer", async () => {
    const a = await ready({ name: "A8" });
    const late = await ready({ name: "B8" });
    const c = await ready({ name: "C8" });
    await lateCash(late);
    const o = await order();
    expect((await assign(logistics.cookie, o, a)).statusCode).toBe(201);
    expect(await pass(121)).toEqual({ expired: 1, reoffered: 1, alerts: 0 });
    const list = await missions(o);
    expect(list.map((m) => [m.driver_id, m.status])).toEqual([
      [a.id, "expired"],
      [c.id, "proposed"],
    ]);
    // the refused try left no mission and no event of his
    expect(list.map((m) => m.driver_id)).not.toContain(late.id);
    expect((await eventsOf(o)).every((e) => list.some((m) => m.id === e.subject_id))).toBe(true);
  });
});

describe("T42 R303: review round 1 (one bad order, the race, existing data)", () => {
  const poison = async (when: "update" | "insert", orderId: string) => {
    await q(
      `create or replace function public.t42_poison() returns trigger language plpgsql as $$ begin
         if new.order_id = '${orderId}'::uuid then raise exception 't42 poisoned order'; end if; return new; end $$`,
    );
    await q(`drop trigger if exists t42_poison on core.missions`);
    await q(
      `create trigger t42_poison before ${when} on core.missions for each row execute function public.t42_poison()`,
    );
  };
  const unpoison = async () => {
    await q(`drop trigger if exists t42_poison on core.missions`);
    await q(`drop function if exists public.t42_poison()`);
  };

  it("T42 R303: one order that fails (step a) is skipped; a second order still expires and is re-offered, the bad one is taken once it works", async () => {
    const a = await ready({ name: "A9" });
    const b = await ready({ name: "B9" });
    const c = await ready({ name: "C9" });
    const bad = await order();
    const good = await order();
    expect((await assign(logistics.cookie, bad, a)).statusCode).toBe(201);
    expect((await assign(logistics.cookie, good, b)).statusCode).toBe(201);
    try {
      await poison("update", bad);
      const r = await pass(121);
      expect(r).toMatchObject({ expired: 1, skipped: 1 });
      expect((await missions(bad)).map((m) => m.status)).toEqual(["proposed"]);
      expect((await missions(good)).map((m) => [m.driver_id, m.status])).toEqual([
        [b.id, "expired"],
        [expect.any(String), "proposed"],
      ]);
    } finally {
      await unpoison();
    }
    expect((await missions(good))[1]!.driver_id).toBeTruthy();
    // the poison gone, the next pass takes the bad order: it expires and is offered again (step b of the same pass)
    expect(await pass(122)).toMatchObject({ expired: 1 });
    expect((await missions(bad)).map((m) => m.status)).toEqual(["expired", "proposed"]);
    expect(c.id).toBeTruthy();
  });

  it("T42 R303: one order that fails (step b) is skipped; the other refused order is still offered again", async () => {
    const x = await ready({ name: "A10" });
    const y = await ready({ name: "B10" });
    // the pass goes by id: the bad one first, so that it is the one that meets the free driver and fails
    const [bad, good] = [await order(), await order()].sort() as [string, string];
    await missionOf(bad, x.id, "refused");
    await missionOf(good, x.id, "refused");
    try {
      await poison("insert", bad);
      const r = (await pass(1)) as Record<string, number>;
      expect(r).toMatchObject({ reoffered: 1, skipped: 1 });
      expect((await missions(bad)).map((m) => m.status)).toEqual(["refused"]);
      expect((await missions(good)).map((m) => [m.driver_id, m.status])).toEqual([
        [x.id, "refused"],
        [y.id, "proposed"],
      ]);
    } finally {
      await unpoison();
    }
    // the poison gone, the next pass offers the bad order again (to a driver who never had it). BO-15: not while the other offer is unanswered.
    expect((await accept(y, (await missions(good))[1]!.id)).statusCode).toBe(200);
    expect(await pass(2)).toMatchObject({ reoffered: 1 });
    expect((await missions(bad)).map((m) => m.status)).toEqual(["refused", "proposed"]);
  });

  it("T42 R303 GH-298: an alert that fails for one order is skipped (counted in skipped); the pass completes, the other order is alerted, the bad one at the next pass", async () => {
    const x = await ready({ name: "A11" });
    const bad = await order();
    const good = await order();
    for (const o of [bad, good])
      for (const status of ["refused", "refused", "expired"]) await missionOf(o, x.id, status);
    await q(
      `create or replace function public.t42_poison_alert() returns trigger language plpgsql as $$ begin
         if new.entity_id = '${bad}' then raise exception 't42 poisoned alert'; end if; return new; end $$`,
    );
    try {
      await q(
        `create trigger t42_poison_alert before insert on gestion.staff_alerts for each row execute function public.t42_poison_alert()`,
      );
      expect(await pass(1)).toMatchObject({ alerts: 1, skipped: 1 });
      expect(await alertsOf(bad)).toEqual([]);
      expect(await alertsOf(good)).toHaveLength(1);
    } finally {
      await q(`drop trigger if exists t42_poison_alert on gestion.staff_alerts`);
      await q(`drop function if exists public.t42_poison_alert()`);
    }
    // the alert works again: the next pass raises it, once
    expect(await pass(2)).toMatchObject({ alerts: 1 });
    expect(await alertsOf(bad)).toHaveLength(1);
    expect(await alertsOf(good)).toHaveLength(1);
  });

  it("T42 R303: a pass while another connection holds the order row leaves it alone; the driver's accept then keeps the mission", async () => {
    const a = await ready({ name: "A11" });
    await ready({ name: "B11" });
    const o = await order();
    const m = (await assign(logistics.cookie, o, a)).json().mission_id as string;
    const other = new pg.Client({ connectionString: testDb.url("postgres") });
    await other.connect();
    try {
      await other.query("begin");
      await other.query("select 1 from core.orders where id = $1 for no key update", [o]);
      // the offer is past its end for the worker, the accept is in flight (it holds the order): nothing expired, nothing offered again
      expect(await pass(121)).toEqual({ expired: 0, reoffered: 0, alerts: 0 });
      expect((await missions(o)).map((x) => x.status)).toEqual(["proposed"]);
      await other.query("commit");
    } finally {
      await other.end();
    }
    // the driver's accept (API clock: still inside the offer) commits and keeps the mission
    expect((await accept(a, m)).statusCode).toBe(200);
    expect(await pass(500)).toEqual({ expired: 0, reoffered: 0, alerts: 0 });
    expect((await missions(o)).map((x) => x.status)).toEqual(["accepted"]);
    expect(await orderStatus(o)).toBe("assigned");
  });

  it("T42 R303: missions that existed before 0048 (expires_at NULL) are not re-offered and raise no alert at the first pass", async () => {
    const x = await ready({ name: "A12" });
    await ready({ name: "B12" });
    const old = await order();
    for (const status of ["refused", "refused", "expired", "refused"])
      await missionOf(old, x.id, status, false);
    expect(await pass(1)).toEqual({ expired: 0, reoffered: 0, alerts: 0 });
    expect(await missions(old)).toHaveLength(4);
    expect(await alertsOf(old)).toEqual([]);
    // a refusal of an offer made by 0048 or later (it carries its end) is followed
    const fresh = await order();
    await missionOf(fresh, x.id, "refused");
    expect(await pass(2)).toMatchObject({ reoffered: 1 });
    expect((await missions(fresh)).map((m) => m.status)).toEqual(["refused", "proposed"]);
  });
});
