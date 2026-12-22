import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import addFormatsModule from "ajv-formats";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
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
import { bundledSpecPath } from "../http/spec.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { stagingEnrol, startRedis, startTestDb, type TestDb } from "./harness.ts";

// BOR1 (BO-02, DR07, R305, D9): the live map over HTTP against a real database. Fake names, Tunisian-format fake phones. The points come in
// through POST /v1/positions, as the driver app sends them.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const MIN = 60_000;

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let app: NestFastifyApplication;
let migrator: pg.Client;
// RV-08: the API reads this clock.
const clock = { now: Date.now() + 3_600_000 };
const passwords = new Passwords();
const at = (minutes: number) => new Date(clock.now + minutes * MIN).toISOString();

const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 4);
  migrator = new pg.Client({ connectionString: testDb.url("fastgo_migrator") });
  await migrator.connect();
  await stagingEnrol(testDb.superClient);
  const now = () => new Date(clock.now);
  const deps = { db, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 7), now, passwords };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    driverOptions(deps),
    dispatchOptions({ authSecret: "s".repeat(40), db, now }),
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
}, 240_000);

afterAll(async () => {
  await app?.close();
  await migrator?.end().catch(() => undefined);
  redis?.disconnect();
  await db?.close().catch(() => undefined);
  await stopRedis?.();
  await testDb?.stop();
});

// Each test reads its own drivers only: the ones before go off duty and their missions end.
beforeEach(async () => {
  await q("update core.missions set end_reason = 'withdrawn' where end_reason is null");
  await q("update core.driver_duty set on_duty = false where on_duty");
});

type Res = { statusCode: number; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
const call = (method: "GET" | "POST", url: string, cookie?: string, body?: object) =>
  app.inject({
    method,
    url,
    remoteAddress: "127.0.0.1",
    payload: body,
    headers: cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {},
  }) as unknown as Promise<Res>;
const validFrom = async (id: string) =>
  (
    await one(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).v as string;
async function staff(role: string): Promise<string> {
  const kind = role === "individual" ? "customer" : "staff";
  const { id } = await one(
    "insert into core.accounts (kind, role, full_name) values ($1, $2, 'Compte Test') returning id",
    [kind, role],
  );
  return new SessionStore(redis).create(id, kind === "staff", await validFrom(id));
}

let seq = 0;
type Driver = { id: string; name: string; cookie: string };
/** A driver on duty since `since` minutes (negative: ago). */
async function driver(since = -60): Promise<Driver> {
  seq += 1;
  const name = `Livreur Test ${String(seq).padStart(3, "0")}`;
  const { driverId } = await enrol(
    migrator,
    new Keys(SECRET),
    passwords,
    { name, phone: `+2165${String(6_000_000 + seq)}`, label: "Samsung A14", platform: "android" },
    "4821",
  );
  const device = await one("select id from core.driver_devices where driver_id = $1", [driverId]);
  const cookie = await new SessionStore(redis).create(driverId, true, await validFrom(driverId), {
    deviceId: device.id,
    bearer: false,
  });
  await q("insert into core.driver_duty (driver_id, on_duty, since) values ($1, true, $2)", [
    driverId,
    at(since),
  ]);
  return { id: driverId, name, cookie };
}
const point = (minutes: number, lat: number, lng: number) => ({
  event_id: randomUUID(),
  occurred_at: at(minutes),
  lat,
  lng,
  accuracy_m: 12.5,
});
async function send(d: Driver, ...items: object[]) {
  const res = await call("POST", "/v1/positions", d.cookie, { items });
  expect(res.statusCode).toBe(200);
}

const zone = (name: string) => one("select id, name from core.zones where name = $1", [name]);
/** An order from La Marsa to Le Bardo and one mission of `driverId`. `pin`: the sender's address has one, the recipient's never does. */
async function mission(driverId: string, status: string, kind = "pickup", pin = true) {
  seq += 1;
  const [from, to] = [await zone("La Marsa"), await zone("Le Bardo")];
  const { id: owner } = await one(
    "insert into core.accounts (kind, role, full_name) values ('customer', 'individual', 'Client Secret') returning id",
  );
  const address = async (zoneId: string, wkt: string | null) =>
    (
      await one(
        "insert into core.addresses (owner_account_id, line, zone_id, location) values ($1, 'Rue Secrète 1', $2, $3::public.geography) returning id",
        [owner, zoneId, wkt],
      )
    ).id;
  const pickup = await address(from.id, pin ? "SRID=4326;POINT(10.3247 36.8782)" : null);
  const { id: recipient } = await one(
    "insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire Secret', $2, $3) returning id",
    [owner, `+2162088${String(1000 + seq)}`, await address(to.id, null)],
  );
  const { id: orderId } = await one(
    `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
                              pickup_address_id, recipient_id, status, departure_zone_id, arrival_zone_id)
     values ($1, $2, $2, 'express', 'cashPickup', 'sender', 5000, $3, $4, 'confirmed', $5, $6) returning id`,
    [`FG-M${String(seq).padStart(3, "0")}-0000`, owner, pickup, recipient, from.id, to.id],
  );
  const { id } = await one(
    `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at, refusal_reason)
     values ($1, $2, $3, $4, now(), case when $4 in ('accepted', 'arrived') then now() end, case when $4 = 'refused' then 'trop loin' end) returning id`,
    [orderId, driverId, kind, status],
  );
  return { id: id as string, orderId: orderId as string };
}

// The body against the contract's schema (RV-12): it can fail.
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
(addFormatsModule as unknown as (a: Ajv2020) => void)(ajv);
const matchesContract = (path: string, body: unknown) => {
  const { schema } = spec.paths[path].get.responses["200"].content["application/json"];
  const validate = ajv.compile({ ...schema, components: spec.components });
  return validate(body) ? true : JSON.stringify(validate.errors);
};
async function readMap(): Promise<Json> {
  const res = await call("GET", "/v1/dispatch/map", await staff("agent"));
  expect(res.statusCode).toBe(200);
  expect(matchesContract("/v1/dispatch/map", res.json())).toBe(true);
  return res.json();
}

describe("BOR1 BO-02 the drivers of the map", () => {
  it("DR07: agent, logistics, operations and admin read the map and its outlines, every other role gets 403, no session 401", async () => {
    for (const url of ["/v1/dispatch/map", "/v1/dispatch/zones"]) {
      for (const role of ["agent", "logistics", "operations", "admin"])
        expect((await call("GET", url, await staff(role))).statusCode, `${role} ${url}`).toBe(200);
      for (const role of ["management", "customer_service", "accountant", "cashier", "individual"])
        expect((await call("GET", url, await staff(role))).statusCode, `${role} ${url}`).toBe(403);
      expect((await call("GET", url)).statusCode).toBe(401);
    }
  });

  it("shows the latest point of a driver on duty, whatever the order the points came in, and no phone", async () => {
    const d = await driver();
    await send(d, point(-3, 36.81, 10.19), point(-9, 36.7, 10.1));
    await send(d, point(-6, 36.75, 10.15));
    const map = await readMap();
    expect(map.lost_after_seconds).toBe(300);
    expect(map.drivers).toEqual([
      {
        driver_id: d.id,
        name: d.name,
        vehicle_kind: null,
        state: "free",
        position: {
          lat: 36.81,
          lng: 10.19,
          accuracy_m: 12.5,
          at: at(-3),
          source: "phone",
          lost: false,
        },
      },
    ]);
    expect(JSON.stringify(map)).not.toContain("+216");
  });

  it("R305: a point is lost once it is older than the presence delay, not at the delay itself", async () => {
    const d = await driver();
    await send(d, point(-5, 36.81, 10.19));
    expect((await readMap()).drivers[0].position.lost).toBe(false);
    const before = clock.now;
    clock.now += 1000;
    try {
      expect((await readMap()).drivers[0].position.lost).toBe(true);
    } finally {
      clock.now = before;
    }
  });

  it("D9: off duty the driver and his points are gone, and a new duty does not bring back the points of the one before", async () => {
    const d = await driver();
    await send(d, point(-3, 36.81, 10.19));
    await q("update core.driver_duty set on_duty = false, since = $2 where driver_id = $1", [
      d.id,
      at(-2),
    ]);
    expect((await readMap()).drivers).toEqual([]);
    await q("update core.driver_duty set on_duty = true, since = $2 where driver_id = $1", [
      d.id,
      at(-1),
    ]);
    const [back] = (await readMap()).drivers;
    expect(back.driver_id).toBe(d.id);
    expect(back.position).toBeNull();
  });

  it("D9: the policy itself hides the points of a driver off duty from the definers' role", async () => {
    const d = await driver();
    await send(d, point(-3, 36.81, 10.19));
    const seen = async () => {
      await q("begin");
      try {
        await q("set local role fastgo_order_writer");
        return (await q("select driver_id from core.driver_positions where driver_id = $1", [d.id]))
          .rowCount;
      } finally {
        await q("rollback");
      }
    };
    expect(await seen()).toBe(1);
    await q("update core.driver_duty set on_duty = false where driver_id = $1", [d.id]);
    expect(await seen()).toBe(0);
  });

  it("a driver who has just gone on duty costs no walk through his 90 days of points", async () => {
    const d = await driver(-1);
    await q(
      `insert into core.driver_positions (driver_id, event_id, occurred_at, received_at, location, accuracy_m)
       select $1, gen_random_uuid(), t, t, public.ST_SetSRID(public.ST_MakePoint(10.1, 36.8), 4326), 10
         from generate_series($2::timestamptz - interval '20 days', $2::timestamptz - interval '1 hour', interval '2 minutes') t`,
      [d.id, at(0)],
    );
    await q("analyze core.driver_positions");
    expect((await readMap()).drivers[0].position).toBeNull();
    await q("begin");
    try {
      // The body of core.driver_last_position, as its owner: the index condition carries the start of the duty, so no old point is read.
      const { body } = await one(
        "select prosrc as body from pg_proc where proname = 'driver_last_position'",
      );
      await q("set local role fastgo_order_writer");
      await q("set local enable_seqscan = off");
      await q("set local search_path = pg_catalog, core");
      const plan = (
        await q(
          `explain (analyze, format json) ${(body as string).replaceAll("p_driver", `'${d.id}'::uuid`)}`,
        )
      ).rows[0]["QUERY PLAN"];
      const removed: number[] = [];
      JSON.stringify(plan, (key, value) => {
        if (key.startsWith("Rows Removed by")) removed.push(value as number);
        return value;
      });
      expect(removed.reduce((a, b) => a + b, 0)).toBeLessThan(10);
    } finally {
      await q("rollback");
    }
  });

  it("the state follows the missions: offered, on a run, free again", async () => {
    const d = await driver();
    const m = await mission(d.id, "proposed");
    const state = async () => (await readMap()).drivers[0].state;
    expect(await state()).toBe("offered");
    await q("update core.missions set status = 'accepted', accepted_at = now() where id = $1", [
      m.id,
    ]);
    expect(await state()).toBe("onRun");
    await q("update core.missions set status = 'finished' where id = $1", [m.id]);
    expect(await state()).toBe("free");
  });
});

describe("BOR1 BO-02 the rides of the map", () => {
  it("lists the accepted and arrived missions with both ends: the pin of the address, else a point inside its zone", async () => {
    const d = await driver();
    const a = await mission(d.id, "accepted");
    const b = await mission(d.id, "arrived", "delivery", false);
    await mission(d.id, "proposed");
    await mission(d.id, "refused");
    const { rides } = await readMap();
    expect(rides.map((r: Json) => [r.mission_id, r.kind, r.status]).sort()).toEqual(
      [
        [a.id, "pickup", "accepted"],
        [b.id, "delivery", "arrived"],
      ].sort(),
    );
    const ride = rides.find((r: Json) => r.mission_id === a.id);
    expect(ride).toMatchObject({ order_id: a.orderId, driver_id: d.id, driver_name: d.name });
    expect(ride.pickup).toMatchObject({
      zone_name: "La Marsa",
      precision: "pin",
      point: { lat: 36.8782, lng: 10.3247 },
    });
    expect(ride.delivery).toMatchObject({ zone_name: "Le Bardo", precision: "zone" });
    const other = rides.find((r: Json) => r.mission_id === b.id);
    expect(other.pickup.precision).toBe("zone");
    const inside = await one("select core.zone_at($1, $2) = $3::uuid as ok", [
      ride.delivery.point.lng,
      ride.delivery.point.lat,
      ride.delivery.zone_id,
    ]);
    expect(inside.ok).toBe(true);
    expect(JSON.stringify(rides)).not.toMatch(/Secr/);
  });

  it("keeps the ride of a driver who is off duty, who is not in the drivers", async () => {
    const d = await driver();
    await mission(d.id, "accepted");
    await q("update core.driver_duty set on_duty = false where driver_id = $1", [d.id]);
    const map = await readMap();
    expect(map.drivers).toEqual([]);
    expect(map.rides).toHaveLength(1);
  });
});

describe("BOR1 the outlines behind the map", () => {
  it("gives every active délégation that has an outline, small enough for a page, and each center is inside", async () => {
    await q(
      "insert into core.zones (name, name_ar, name_en, active) values ('Sans Contour', 'بلا حدود', 'No Outline', true) on conflict do nothing",
    );
    const res = await call("GET", "/v1/dispatch/zones", await staff("agent"));
    expect(matchesContract("/v1/dispatch/zones", res.json())).toBe(true);
    const { items } = res.json();
    expect(items).toHaveLength(48);
    expect(JSON.stringify(items).length).toBeLessThan(80_000);
    for (const z of items)
      expect(
        (await one("select core.zone_at($1, $2) as id", [z.center.lng, z.center.lat])).id,
        z.name,
      ).toBe(z.zone_id);
    await q("update core.zones set active = false where name = 'La Marsa'");
    try {
      const less = await call("GET", "/v1/dispatch/zones", await staff("agent"));
      expect(less.json().items).toHaveLength(47);
    } finally {
      await q("update core.zones set active = true where name = 'La Marsa'");
    }
  });
});

describe("BOR1 the live event driver.position", () => {
  it("D9: a newer point, going off and going on each send one event with the driver and his duty only; an older point sends none", async () => {
    const d = await driver();
    const events = async () =>
      (
        await q(
          "select payload from core.outbox where topic = 'live' and payload ->> 'name' = 'driver.position' and payload -> 'data' ->> 'driver_id' = $1 order by created_at",
          [d.id],
        )
      ).rows.map((r) => r.payload);
    expect(await events()).toHaveLength(1); // the duty row itself
    await send(d, point(-3, 36.81, 10.19));
    expect(await events()).toHaveLength(2);
    await send(d, point(-9, 36.7, 10.1));
    expect(await events()).toHaveLength(2);
    await q("update core.driver_duty set on_duty = false where driver_id = $1", [d.id]);
    const all = await events();
    expect(all).toHaveLength(3);
    expect(all.at(-1)).toEqual({
      name: "driver.position",
      data: { driver_id: d.id, on_duty: false },
      audience: { roles: ["agent", "operations", "logistics", "admin"] },
    });
  });
});
