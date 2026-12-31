import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { parse } from "yaml";
import { bundledSpecPath } from "../http/spec.ts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { Keys } from "../auth/crypto.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { dispatchOptions } from "../dispatch/wiring.ts";
import { enrol } from "../driver/enrol-cli.ts";
import { driverOptions } from "../driver/wiring.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { readyDriver } from "./driver-ready.ts";
import { stagingEnrol, startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-293 (BO-06, DR07, DR08, R303, R305, T13): the dispatch queue and the drivers list over HTTP, against a real database. Fake names, Tunisian-format
// fake phones. The iPhone and Android scenarios of T13 are here: what the positions of `positions.int.test.ts` do to the reasons of a driver.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const PIN = "4821";
const MIN = 60_000;

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let app: NestFastifyApplication;
let migrator: pg.Client;
// RV-08: the API reads this clock (ahead of the database's now(), so a device is never seen before it was enrolled).
const clock = { now: Date.now() + 3_600_000 };
const passwords = new Passwords();
const at = (minutes: number) => new Date(clock.now + minutes * MIN).toISOString();
const ZONES = { alpha: randomUUID(), bravo: randomUUID() };

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 8);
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
  await stopRedis?.();
  await testDb?.stop();
});

const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];
type Res = { statusCode: number; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Opts = { body?: unknown; cookie?: string; bearer?: string; key?: string };
const call = (method: "GET" | "POST", url: string, opts: Opts = {}): Promise<Res> =>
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

const sample = (minutes: number, extra: Record<string, unknown> = {}) => ({
  event_id: randomUUID(),
  occurred_at: at(minutes),
  lat: 36.8065,
  lng: 10.1815,
  accuracy_m: 12.5,
  ...extra,
});
const send = (d: Driver, items: unknown[], transport: "cookie" | "bearer" = "cookie") =>
  call("POST", "/v1/positions", {
    body: { items },
    ...(transport === "cookie" ? { cookie: d.cookie } : { bearer: d.bearer }),
  });

// The answer's body against the contract's schema for that status (RV-12): it can fail.
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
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
const matchesContract = (path: string, method: string, status: number, body: unknown) => {
  const validate = ajv.compile({
    ...deref(spec.paths[path][method].responses[String(status)]).content["application/json"].schema,
    components: spec.components,
  });
  // a refusal shows why (the errors of the validator), a success is `true`
  return validate(body) ? true : JSON.stringify(validate.errors);
};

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
const missionOf = async (orderId: string, driverId: string, status: string) =>
  q(
    `insert into core.missions (order_id, driver_id, kind, status, offered_at, ${status === "refused" ? "refusal_reason," : ""} created_at)
     values ($1, $2, 'pickup', $3, now(), ${status === "refused" ? "'trop loin'," : ""} now())`,
    [orderId, driverId, status],
  );

/** A ready driver (R302 all green) seen at the clock: `seen` minutes ago. */
async function ready(
  o: {
    platform?: "android" | "ios";
    seen?: number | null;
    /** LIVE3: minutes since the live channel was open; default the same as `seen`. */
    live?: number | null;
    onDuty?: boolean;
    name?: string;
    insuranceUntil?: string | null;
    zones?: "all" | string[];
  } = {},
): Promise<Driver> {
  const d = await driver({ platform: o.platform, since: null });
  await readyDriver(q, d.id, {
    seen: o.seen === null ? null : at(-(o.seen ?? 0)),
    ...(o.live === undefined ? {} : { live: o.live === null ? null : at(-o.live) }),
    onDuty: o.onDuty ?? true,
    insuranceUntil: o.insuranceUntil,
    zones: o.zones,
  });
  if (o.name) await q(`update core.accounts set full_name = $2 where id = $1`, [d.id, o.name]);
  return d;
}
const drivers = async (cookie: string, orderId: string) =>
  call("GET", `/v1/dispatch/drivers?order_id=${orderId}`, { cookie });
const entry = (res: Res, d: Driver) =>
  (res.json().items as Json[]).find((i) => i.driver_id === d.id) as Json;
const assign = (cookie: string, orderId: string, d: Driver, via?: "app" | "phone") =>
  call("POST", "/v1/dispatch/assignments", {
    cookie,
    key: randomUUID(),
    body: { order_id: orderId, driver_id: d.id, ...(via ? { via } : {}) },
  });

describe("DR07 BO-06: GET /v1/dispatch/queue", () => {
  it("DR07 the roles: agent, logistics, operations and admin read it; every other role gets 403 and no session 401", async () => {
    for (const role of ["agent", "logistics", "operations", "admin"]) {
      const who = await staff(role);
      const res = await call("GET", "/v1/dispatch/queue", { cookie: who.cookie });
      expect([role, res.statusCode]).toEqual([role, 200]);
    }
    for (const role of ["management", "customer_service", "accountant", "cashier", "individual"]) {
      const who = await staff(role);
      const res = await call("GET", "/v1/dispatch/queue", { cookie: who.cookie });
      expect([role, res.statusCode, res.json().error.code]).toEqual([role, 403, "ACCESS_DENIED"]);
    }
    const d = await driver();
    expect((await call("GET", "/v1/dispatch/queue", { cookie: d.cookie })).statusCode).toBe(403);
    expect((await call("GET", "/v1/dispatch/queue")).statusCode).toBe(401);
  });

  it("DR07 BO-06 R301: confirmed orders with no active pickup mission, by pickup slot then waiting time, with the figures of each", async () => {
    const who = await staff("logistics");
    // other tests of this file leave orders: only these are read back
    const late = await order({
      slotHours: 40,
      cod: [100_000, 250_000],
      sizes: ["small", "large"],
      fragile: true,
      payment: "cashDelivery",
      confirmedAgo: 10,
    });
    const sameSlotLaterWait = await order({ slotHours: 30, confirmedAgo: 5 });
    const sameSlotEarlierWait = await order({ slotHours: 30, confirmedAgo: 50 });
    const notConfirmed = await order({ slotHours: 20, status: "received" });
    const taken = await order({ slotHours: 21 });
    const refusedOnce = await order({ slotHours: 35, confirmedAgo: 20 });
    const d = await ready();
    await missionOf(taken, d.id, "proposed");
    await missionOf(refusedOnce, d.id, "refused");
    await missionOf(refusedOnce, d.id, "expired");
    await missionOf(refusedOnce, d.id, "finished");
    const res = await call("GET", "/v1/dispatch/queue?limit=100", { cookie: who.cookie });
    expect(res.statusCode).toBe(200);
    expect(matchesContract("/v1/dispatch/queue", "get", 200, res.json())).toBe(true);
    const mine = [late, sameSlotLaterWait, sameSlotEarlierWait, notConfirmed, taken, refusedOnce];
    const items = (res.json().items as Json[]).filter((i) => mine.includes(i.order_id));
    expect(items.map((i) => i.order_id)).toEqual([
      sameSlotEarlierWait,
      sameSlotLaterWait,
      refusedOnce,
      late,
    ]);
    const lateItem = items.at(-1)!;
    expect(lateItem).toMatchObject({
      service: "standard",
      parcel_count: 2,
      cod_total_millimes: 350_000,
      payment_mode: "cashDelivery",
      fragile: true,
      bulky: true,
      refusals: 0,
      departure: { zone_id: ZONES.alpha, zone_name: "Alpha" },
      arrival: { zone_id: ZONES.bravo, zone_name: "Bravo" },
      waiting_since: new Date(clock.now - 10 * MIN).toISOString(),
    });
    expect(lateItem.tracking_number).toMatch(/^FG-Q\d{3}-0000$/);
    expect(items[0]).toMatchObject({
      parcel_count: 1,
      cod_total_millimes: 0,
      bulky: false,
      fragile: false,
    });
    // R303: refused and expired count, a finished mission does not
    expect(items.find((i) => i.order_id === refusedOnce)!.refusals).toBe(2);
  });

  it("DR07 filters, pages and counts: zone and service narrow the list, the counts and the alert threshold do not move", async () => {
    const who = await staff("operations");
    const a1 = await order({ zone: ZONES.bravo, service: "express", slotHours: 100 });
    const a2 = await order({ zone: ZONES.bravo, service: "standard", slotHours: 101 });
    const a3 = await order({ zone: ZONES.bravo, service: "express", slotHours: 102 });
    const all = (await call("GET", "/v1/dispatch/queue?limit=100", { cookie: who.cookie })).json();
    const byZone = (
      await call("GET", `/v1/dispatch/queue?limit=100&zone=${ZONES.bravo}`, { cookie: who.cookie })
    ).json();
    expect(byZone.items.every((i: Json) => i.departure.zone_id === ZONES.bravo)).toBe(true);
    expect(byZone.items.map((i: Json) => i.order_id)).toEqual(expect.arrayContaining([a1, a2, a3]));
    const express = (
      await call("GET", `/v1/dispatch/queue?limit=100&zone=${ZONES.bravo}&service=express`, {
        cookie: who.cookie,
      })
    ).json();
    expect(express.items.map((i: Json) => i.order_id)).toEqual([a1, a3]);
    // the counts count all the waiting orders, whatever the filters and the page
    expect(express.counts.waiting).toBe(all.counts.waiting);
    expect(all.counts.waiting).toBe(all.items.length);
    expect(all.refusals_alert_after).toBe(3);
    // pages of one, by the cursor
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i += 1) {
      const page: Json = (
        await call(
          "GET",
          `/v1/dispatch/queue?limit=1&zone=${ZONES.bravo}${cursor ? `&cursor=${cursor}` : ""}`,
          { cookie: who.cookie },
        )
      ).json();
      expect(page.items.length).toBeLessThanOrEqual(1);
      seen.push(...page.items.map((x: Json) => x.order_id));
      cursor = page.next_cursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(byZone.items.map((i: Json) => i.order_id));
    const bad = await call("GET", "/v1/dispatch/queue?cursor=bm9wZQ", { cookie: who.cookie });
    expect([bad.statusCode, bad.json().error.fields]).toEqual([
      400,
      [{ name: "cursor", reason: "invalid" }],
    ]);
    // the admin setting: empty means no alert threshold
    await q("update core.pricing_settings set mission_refusals_alert = null");
    try {
      const none = (await call("GET", "/v1/dispatch/queue?limit=1", { cookie: who.cookie })).json();
      expect(none.refusals_alert_after).toBeNull();
      expect(matchesContract("/v1/dispatch/queue", "get", 200, none)).toBe(true);
    } finally {
      await q("update core.pricing_settings set mission_refusals_alert = 3");
    }
  });

  it("DR07 an order without a confirmed event is still waiting (its last update is the time)", async () => {
    const who = await staff("agent");
    const id = await order({ confirmedAgo: null, slotHours: 60 });
    const res = await call("GET", "/v1/dispatch/queue?limit=100", { cookie: who.cookie });
    expect((res.json().items as Json[]).some((i) => i.order_id === id)).toBe(true);
  });

  it("A06 the counts: drivers on a run (accepted or arrived) and drivers available (R302 green, no mission, R305 not counted)", async () => {
    const who = await staff("logistics");
    const before = (await call("GET", "/v1/dispatch/queue?limit=1", { cookie: who.cookie })).json()
      .counts;
    const free = await ready();
    const onRun = await ready();
    const proposedOnly = await ready();
    const stale = await ready({ seen: 60 });
    const off = await ready({ onDuty: false });
    const iphone = await ready({ platform: "ios" }); // positionLost is R305: still counted available
    const o1 = await order({ slotHours: 70 });
    const o2 = await order({ slotHours: 71 });
    await q(
      `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at) values ($1, $2, 'pickup', 'accepted', now(), now())`,
      [o1, onRun.id],
    );
    await missionOf(o2, proposedOnly.id, "proposed");
    const after = (await call("GET", "/v1/dispatch/queue?limit=1", { cookie: who.cookie })).json()
      .counts;
    expect(after.drivers_on_run - before.drivers_on_run).toBe(1);
    // free and iphone count; onRun and proposedOnly have a mission; stale and off fail R302
    expect(after.drivers_available - before.drivers_available).toBe(2);
    // both orders have an active pickup mission: neither waits
    expect(after.waiting).toBe(before.waiting);
    void [free, stale, off, iphone];
  });
});

describe("DR08 BO-06 R302 R305: GET /v1/dispatch/drivers", () => {
  it("DR08 the roles: logistics, operations and admin read it (it carries phones); agent and every other role get 403", async () => {
    const o = await order({ slotHours: 80 });
    for (const role of ["logistics", "operations", "admin"]) {
      const who = await staff(role);
      const res = await drivers(who.cookie, o);
      expect([role, res.statusCode]).toEqual([role, 200]);
      expect(matchesContract("/v1/dispatch/drivers", "get", 200, res.json())).toBe(true);
    }
    for (const role of [
      "agent",
      "management",
      "customer_service",
      "accountant",
      "cashier",
      "individual",
    ]) {
      const who = await staff(role);
      const res = await drivers(who.cookie, o);
      expect([role, res.statusCode, res.json().error.code]).toEqual([role, 403, "ACCESS_DENIED"]);
    }
    expect((await call("GET", `/v1/dispatch/drivers?order_id=${o}`)).statusCode).toBe(401);
    const bad = await call("GET", "/v1/dispatch/drivers", {
      cookie: (await staff("logistics")).cookie,
    });
    expect(bad.statusCode).toBe(400);
  });

  it("DR08 an unknown order is 404; an order that is not confirmed is 409 notAssignable; one with an active pickup mission is 409 alreadyAssigned", async () => {
    const who = await staff("operations");
    const unknown = await drivers(who.cookie, randomUUID());
    expect([unknown.statusCode, unknown.json().error.code]).toEqual([404, "NOT_FOUND"]);
    const received = await order({ status: "received" });
    const r = await drivers(who.cookie, received);
    expect([r.statusCode, r.json().error.fields]).toEqual([
      409,
      [{ name: "order", reason: "notAssignable" }],
    ]);
    const d = await ready();
    const taken = await order({ slotHours: 81 });
    await missionOf(taken, d.id, "proposed");
    const t = await drivers(who.cookie, taken);
    expect([t.statusCode, t.json().error.fields]).toEqual([
      409,
      [{ name: "order", reason: "alreadyAssigned" }],
    ]);
    // the assignment route answers the same codes
    const a = await assign(who.cookie, taken, d);
    expect([a.statusCode, a.json().error.fields]).toEqual([
      409,
      [{ name: "order", reason: "alreadyAssigned" }],
    ]);
    const n = await assign(who.cookie, received, d);
    expect([n.statusCode, n.json().error.fields]).toEqual([
      409,
      [{ name: "order", reason: "notAssignable" }],
    ]);
  });

  it("DR08 the reasons of each driver and the ranking: eligible first, free before busy, fewest missions, then the name", async () => {
    const who = await staff("logistics");
    const o = await order({ slotHours: 82 });
    const zeta = await ready({ name: "Zeta Driver" });
    const alpha = await ready({ name: "Alpha Driver" });
    const busy = await ready({ name: "Aaa Busy" });
    const off = await ready({ name: "Bbb Off", onDuty: false });
    const papers = await ready({ name: "Ccc Papers", insuranceUntil: "2020-01-01" });
    const elsewhere = await ready({ name: "Ddd Elsewhere", zones: [ZONES.bravo] });
    const stale = await ready({ name: "Eee Stale", seen: 30 });
    const busyOrder = await order({ slotHours: 83 });
    await missionOf(busyOrder, busy.id, "proposed");
    const res = await drivers(who.cookie, o);
    expect(matchesContract("/v1/dispatch/drivers", "get", 200, res.json())).toBe(true);
    const mine = [zeta, alpha, busy, off, papers, elsewhere, stale];
    const items = (res.json().items as Json[]).filter((i) =>
      mine.some((d) => d.id === i.driver_id),
    );
    // the eligible ones first (free before busy), then those on duty, then those off duty (BO-06), each by name
    expect(items.map((i) => i.name)).toEqual([
      "Alpha Driver",
      "Zeta Driver",
      "Aaa Busy",
      "Ccc Papers",
      "Ddd Elsewhere",
      "Eee Stale",
      "Bbb Off",
    ]);
    expect(entry(res, alpha)).toMatchObject({
      eligible: true,
      on_duty: true,
      reasons: ["onDuty", "free"],
      active_missions: 0,
      vehicle_kind: "moto",
      cash: {
        segment: "b2c",
        held_millimes: 0,
        to_collect_millimes: 5000,
        ceiling_millimes: 500_000,
      },
      position_at: null,
      device_platform: null,
    });
    expect(entry(res, alpha).phone).toMatch(/^\+2165\d{7}$/);
    expect(entry(res, busy)).toMatchObject({
      eligible: true,
      reasons: ["onDuty", "busy"],
      active_missions: 1,
    });
    expect(entry(res, off)).toMatchObject({
      eligible: false,
      on_duty: false,
      reasons: ["offDuty"],
    });
    expect(entry(res, papers).reasons).toEqual(["onDuty", "free", "insuranceExpired"]);
    expect(entry(res, elsewhere).reasons).toEqual(["onDuty", "free", "zoneNotCovered"]);
    // LIVE3 (0061): its live channel is as old as its last request, so the app cannot receive an offer either
    expect(entry(res, stale)).toMatchObject({
      eligible: false,
      reasons: ["onDuty", "free", "notAvailable", "callOnly"],
    });
    expect(entry(res, stale).last_seen_at).toBe(at(-30));
  });

  /** The driver holds `millimes` of cash of a segment in an open session, collected at `when`. */
  async function holds(driverId: string, segment: "b2b" | "b2c", millimes: number, when = at(0)) {
    const old = await order({ status: "received" });
    const mission = (
      await one(
        `insert into core.missions (order_id, driver_id, kind, status, end_reason, offered_at, accepted_at, finished_at)
         values ($1, $2, 'pickup', 'finished', 'driverRemoved', $3, $3, $3) returning id`,
        [old, driverId, when],
      )
    ).id as string;
    const session = (
      await one(
        `insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', $2) returning id`,
        [driverId, when],
      )
    ).id as string;
    await q(
      `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, segment, kind, expected_millimes, collected_millimes, collected_at)
       values ($1, $2, $3, $4, $5, 'freight', $6, $6, $7)`,
      [session, driverId, mission, old, segment, millimes, when],
    );
  }

  it("T14 R304 D8 DR27: cashCeiling and cashNotRemitted on the list, eligible drivers first; figures for logistics and operations, null for admin and when nothing is collected", async () => {
    const [boss, ops, admin] = [
      await staff("logistics"),
      await staff("operations"),
      await staff("admin"),
    ];
    const clean = await ready({ name: "Zz Clean" });
    const full = await ready({ name: "Aa Full" });
    const late = await ready({ name: "Ab Late" });
    await holds(full.id, "b2c", 499_000);
    await holds(late.id, "b2c", 1000, "2020-01-02T00:00:00Z");
    const o = await order({ slotHours: 90 });
    const figures = (held: number) => ({
      segment: "b2c",
      held_millimes: held,
      to_collect_millimes: 5000,
      ceiling_millimes: 500_000,
    });
    for (const [role, who] of [
      ["logistics", boss],
      ["operations", ops],
      ["admin", admin],
    ] as const) {
      const res = await drivers(who.cookie, o);
      expect(matchesContract("/v1/dispatch/drivers", "get", 200, res.json())).toBe(true);
      const cash = (held: number) => (role === "admin" ? null : figures(held));
      expect([role, entry(res, clean)]).toMatchObject([role, { eligible: true, cash: cash(0) }]);
      expect([role, entry(res, full)]).toMatchObject([
        role,
        { eligible: false, reasons: ["onDuty", "free", "cashCeiling"], cash: cash(499_000) },
      ]);
      expect([role, entry(res, late)]).toMatchObject([
        role,
        { eligible: false, reasons: ["onDuty", "free", "cashNotRemitted"], cash: cash(1000) },
      ]);
      const mine = (res.json().items as Json[]).filter((i) =>
        [clean, full, late].some((d) => d.id === i.driver_id),
      );
      expect(mine.map((i) => i.name)).toEqual(["Zz Clean", "Aa Full", "Ab Late"]);
      const eligible = (res.json().items as Json[]).map((i) => i.eligible as boolean);
      expect(eligible).toEqual([...eligible].sort((x, y) => Number(y) - Number(x)));
    }
    // b2b: the merchant's order (COD) is counted against the b2b ceiling, and its delivery-leg COD is not collected at the pickup
    const b2b = await order({ slotHours: 91, cod: [20_000] });
    const res = await drivers(boss.cookie, b2b);
    expect(entry(res, full)).toMatchObject({
      eligible: true,
      cash: {
        segment: "b2b",
        held_millimes: 0,
        to_collect_millimes: 5000,
        ceiling_millimes: 1_000_000,
      },
    });
    // nothing to collect: no figures, and no cash reason
    const free = await order({ slotHours: 92, payment: "account" });
    const none = await drivers(boss.cookie, free);
    for (const d of [clean, full, late])
      expect(entry(none, d)).toMatchObject({ eligible: true, cash: null });
  });

  it("T13 an iPhone driver with requests but no recent position is positionLost, not eligible, and a phone assignment is accepted; an Android driver in the same case is available", async () => {
    const who = await staff("logistics");
    const o = await order({ slotHours: 84 });
    const iphone = await ready({ platform: "ios", name: "Iphone Driver" });
    const android = await ready({ platform: "android", name: "Android Driver" });
    const res = await drivers(who.cookie, o);
    expect(entry(res, iphone)).toMatchObject({
      eligible: false,
      device_platform: "ios",
      reasons: ["onDuty", "free", "positionLost"],
    });
    expect(entry(res, android)).toMatchObject({
      eligible: true,
      device_platform: "android",
      reasons: ["onDuty", "free"],
    });
    // an offer in the app is refused for the iPhone (422 with the same code), a call is allowed
    const app = await assign(who.cookie, o, iphone);
    expect([app.statusCode, app.json().error.code, app.json().error.fields]).toEqual([
      422,
      "RULE_REFUSED",
      [{ name: "driver_id", reason: "positionLost" }],
    ]);
    expect(
      await one(`select count(*)::int as n from core.missions where order_id = $1`, [o]),
    ).toEqual({ n: 0 });
    const phone = await assign(who.cookie, o, iphone, "phone");
    expect([phone.statusCode, phone.json().status, phone.json().via]).toEqual([
      201,
      "accepted",
      "phone",
    ]);
    expect(await one(`select status from core.orders where id = $1`, [o])).toEqual({
      status: "assigned",
    });
    // what is eligible in the list is accepted in the app
    const o2 = await order({ slotHours: 85 });
    const ok = await assign(who.cookie, o2, android);
    expect([ok.statusCode, ok.json().status, ok.json().via]).toEqual([201, "proposed", "app"]);
  });

  it("T13 R305 the iPhone's positions bring it back: a recent position clears positionLost; an old one, or one off duty, does not", async () => {
    const who = await staff("logistics");
    const o = await order({ slotHours: 86 });
    const iphone = await ready({ platform: "ios" });
    expect(entry(await drivers(who.cookie, o), iphone).reasons).toContain("positionLost");
    // a position taken 20 minutes ago is past the window (300 s): still lost
    await send(iphone, [sample(-20)]);
    expect(entry(await drivers(who.cookie, o), iphone)).toMatchObject({
      reasons: ["onDuty", "free", "positionLost"],
      position_at: at(-20),
    });
    // a position of a minute ago clears it
    await send(iphone, [sample(-1)]);
    const e = entry(await drivers(who.cookie, o), iphone);
    expect([e.eligible, e.reasons, e.position_at]).toEqual([true, ["onDuty", "free"], at(-1)]);
    // the window is the setting, in seconds: 30 s and the minute-old position is past it
    await q("update core.pricing_settings set driver_presence_seconds = 30");
    try {
      expect(entry(await drivers(who.cookie, o), iphone).reasons).toContain("positionLost");
    } finally {
      await q("update core.pricing_settings set driver_presence_seconds = 300");
    }
    // a phone clock ahead never extends presence: the point is capped at reception, so 4 minutes after it is still inside, 6 is not
    const ahead = await ready({ platform: "ios", seen: 60 });
    await send(ahead, [sample(4)]);
    clock.now += 6 * MIN;
    try {
      const lost = entry(await drivers(who.cookie, o), ahead);
      expect(lost.reasons).toEqual(expect.arrayContaining(["notAvailable", "positionLost"]));
    } finally {
      clock.now -= 6 * MIN;
    }
  });

  it("R302 presence is a recent request OR a recent position: an Android driver whose requests stopped but whose positions continue is available; with neither, notAvailable. LIVE3: with its live channel closed, call only", async () => {
    const who = await staff("logistics");
    const o = await order({ slotHours: 87 });
    const android = await ready({ platform: "android", seen: 60 });
    expect(entry(await drivers(who.cookie, o), android).reasons).toEqual([
      "onDuty",
      "free",
      "notAvailable",
      "callOnly",
    ]);
    await send(android, [sample(-1)]);
    // the positions request itself is a request: put the last request back before reading
    await q(`update core.driver_devices set last_seen_at = $2 where id = $1`, [
      android.device,
      at(-60),
    ]);
    // present by its positions, but the app is not listening (#295 item 1): the dispatcher calls (BO-07)
    const e = entry(await drivers(who.cookie, o), android);
    expect([e.eligible, e.reasons]).toEqual([false, ["onDuty", "free", "callOnly"]]);
    expect((await assign(who.cookie, o, android)).statusCode).toBe(422);
    // the live channel open again: the app can receive the offer
    await q(`update core.driver_devices set live_seen_at = $2 where id = $1`, [
      android.device,
      at(-1),
    ]);
    expect(entry(await drivers(who.cookie, o), android)).toMatchObject({
      eligible: true,
      reasons: ["onDuty", "free"],
    });
    const app = await assign(who.cookie, o, android);
    expect(app.statusCode).toBe(201);
  });

  it("R305 LIVE3 callOnly: no phone, or a phone whose live channel is not open, can only be reached by phone; every other blocking reason refuses both ways", async () => {
    const who = await staff("logistics");
    const o = await order({ slotHours: 88 });
    const never = await ready({ seen: null });
    const noPhone = await ready();
    await q(
      `update core.driver_devices set removed_at = now() + interval '2 hours' where id = $1`,
      [noPhone.device],
    );
    const res = await drivers(who.cookie, o);
    // never seen: no request and no position either, so notAvailable too (on duty)
    expect(entry(res, never)).toMatchObject({
      eligible: false,
      reasons: ["onDuty", "free", "notAvailable", "callOnly"],
      last_seen_at: null,
    });
    // removed phone: the account is not judged by it (the phone is removed, last_seen is null)
    expect(entry(res, noPhone)).toMatchObject({
      eligible: false,
      device_platform: null,
      last_seen_at: null,
    });
    expect(entry(res, noPhone).reasons).toContain("callOnly");
    // #295 item 1: a phone present by its requests, live channel last open 6 minutes ago (window 5): available, but call only
    const callOnly = await ready({ seen: 0, live: 6 });
    const e = entry(await drivers(who.cookie, o), callOnly);
    expect([e.eligible, e.reasons]).toEqual([false, ["onDuty", "free", "callOnly"]]);
    // the live channel open 4 minutes ago: within the window, the app can receive the offer
    const listening = await ready({ seen: 0, live: 4 });
    expect(entry(await drivers(who.cookie, o), listening)).toMatchObject({
      eligible: true,
      reasons: ["onDuty", "free"],
    });
    const app = await assign(who.cookie, o, callOnly);
    expect([app.statusCode, app.json().error.fields]).toEqual([
      422,
      [{ name: "driver_id", reason: "callOnly" }],
    ]);
    const phone = await assign(who.cookie, o, callOnly, "phone");
    expect([phone.statusCode, phone.json().status]).toEqual([201, "accepted"]);
    // offDuty, papers and zone refuse the call too
    const o2 = await order({ slotHours: 89 });
    const off = await ready({ onDuty: false });
    const papers = await ready({ insuranceUntil: "2020-01-01" });
    for (const [d, reason] of [
      [off, "offDuty"],
      [papers, "insuranceExpired"],
    ] as const) {
      const r = await assign(who.cookie, o2, d, "phone");
      expect([reason, r.statusCode, r.json().error.fields]).toEqual([
        reason,
        422,
        [{ name: "driver_id", reason }],
      ]);
    }
  });
});

describe("GES-06 DR36 BO-06: a driver on leave is said, never refused", () => {
  const day = (n: number) =>
    new Date(clock.now + n * 24 * 60 * MIN + 60 * MIN).toISOString().slice(0, 10);
  const leave = async (driverId: string, from: number, to = from, status = "approved") => {
    const by = (await staff("hr")).id;
    const file = (
      await one(
        "insert into gestion.staff_files (full_name, account_id, job, status, hired_on, created_at) values ($1, $2, 'driver', 'employee', '2020-01-01', now()) returning id",
        [`Livreur ${driverId}`, driverId],
      )
    ).id as string;
    await q(
      `insert into gestion.staff_leaves (staff_file_id, kind, first_day, last_day, note, status, created_at, created_by, decided_at, decided_by)
       values ($1, 'sick', $2, $3, 'Note privée', $4, now(), $5, case when $4 <> 'requested' then now() end, case when $4 <> 'requested' then $5::uuid end)`,
      [file, day(from), day(to), status, by],
    );
  };
  const ranked = async (orderId: string, d: Driver) =>
    (await one("select reasons, eligible from core.dispatch_ranked($1, $2) where driver_id = $3", [
      orderId,
      at(0),
      d.id,
    ])) as { reasons: string[]; eligible: boolean };

  it("GES-06: the day of the mission, approved leaves only, first and last day; the driver stays eligible and can be given the order", async () => {
    const who = await staff("logistics");
    const [today, tomorrow, later, past] = [
      await order({ slotHours: 0 }),
      await order({ slotHours: 24 }),
      await order({ slotHours: 96 }),
      await order({ slotHours: -48 }),
    ];
    const away = await ready({ name: "Leave Span" });
    await leave(away.id, 1, 3);
    const nowOnly = await ready({ name: "Leave Today" });
    await leave(nowOnly.id, 0);
    const asked = await ready({ name: "Leave Asked" });
    await leave(asked.id, 1, 1, "requested");
    const refusedOne = await ready({ name: "Leave Refused" });
    await leave(refusedOne.id, 1, 1, "refused");
    const off = await ready({ name: "Leave Off", onDuty: false });
    await leave(off.id, 0, 1);

    const res = await drivers(who.cookie, tomorrow);
    expect(matchesContract("/v1/dispatch/drivers", "get", 200, res.json())).toBe(true);
    expect(entry(res, away)).toMatchObject({
      eligible: true,
      reasons: ["onDuty", "free", "onLeave"],
    });
    expect(entry(res, nowOnly).reasons).toEqual(["onDuty", "free"]);
    expect(entry(res, asked).reasons).toEqual(["onDuty", "free"]);
    expect(entry(res, refusedOne).reasons).toEqual(["onDuty", "free"]);
    expect(entry(res, off).reasons).toEqual(["onLeave", "offDuty"]);
    expect(JSON.stringify(res.json())).not.toMatch(/sick|priv/);

    // the slot today, the leave from tomorrow; a slot already past counts as today
    for (const o of [today, past]) {
      expect((await ranked(o, away)).reasons).toEqual(["onDuty", "free"]);
      expect((await ranked(o, nowOnly)).reasons).toEqual(["onDuty", "free", "onLeave"]);
    }
    // day 4 is after the last day, day 1 is the first, day 3 the last
    expect((await ranked(later, away)).reasons).toEqual(["onDuty", "free"]);
    const last = await order({ slotHours: 72 });
    expect((await ranked(last, away)).reasons).toEqual(["onDuty", "free", "onLeave"]);

    expect((await assign(who.cookie, tomorrow, away)).statusCode).toBe(201);
  });

  it("GES-06: a delivery reads the day of its delivery slot, today without one", async () => {
    const d = await ready({ name: "Leave Delivery" });
    await leave(d.id, 2);
    const o = await order({ slotHours: 0 });
    await q(
      "update core.orders set status = 'picked_up', delivery_slot_start = $2, delivery_slot_end = $3 where id = $1",
      [o, at(48 * 60), at(50 * 60)],
    );
    expect((await ranked(o, d)).reasons).toContain("onLeave");
    await q(
      "update core.orders set delivery_slot_start = null, delivery_slot_end = null where id = $1",
      [o],
    );
    expect((await ranked(o, d)).reasons).not.toContain("onLeave");
  });
});
