import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { MISSION_EVENT_MAX_SKEW_MS } from "@fastgo/domain";
import pg from "pg";
import { sql } from "drizzle-orm";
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
import { purgeOldPositions } from "../driver/position-purge.ts";
import { driverOptions } from "../driver/wiring.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { expectDbError, stagingEnrol, startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-293 (LIV-02, LIV-10, R305, T13, DR07, DR08, EX16): `POST /v1/positions` and what dispatch reads from it, over HTTP against a real database.
// Positions are fake points in Tunis, fake names, Tunisian-format fake phones. The mutations that turn each test red are in the report.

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
const stored = async (d: Driver) =>
  (await one(`select count(*)::int as n from core.driver_positions where driver_id = $1`, [d.id]))
    .n as number;
const positionAt = async (d: Driver) =>
  (await one(`select position_at from core.driver_duty where driver_id = $1`, [d.id]))
    ?.position_at as Date | null;

describe("T13 EX16 LIV-10: POST /v1/positions, on duty and off duty", () => {
  it("T13 the points taken on duty are stored (both transports) and counted; the answer has no position in it", async () => {
    const d = await driver();
    const res = await send(d, [sample(-30), sample(-20)]);
    expect([res.statusCode, res.json()]).toEqual([200, { recorded: 2, ignored: 0 }]);
    expect(await stored(d)).toBe(2);
    const bearer = await send(d, [sample(-10)], "bearer");
    expect([bearer.statusCode, bearer.json()]).toEqual([200, { recorded: 1, ignored: 0 }]);
    // the point is a PostGIS point, SRID 4326, with the phone's accuracy and the reception time
    const row = await one(
      `select ST_SRID(location) as srid, ST_X(location) as lng, ST_Y(location) as lat, accuracy_m, received_at
         from core.driver_positions where driver_id = $1 order by occurred_at limit 1`,
      [d.id],
    );
    expect([row.srid, row.lng, row.lat, row.accuracy_m]).toEqual([4326, 10.1815, 36.8065, 12.5]);
    expect(new Date(row.received_at).getTime()).toBe(clock.now);
  });

  it("T13 EX16 a point taken off duty is ignored and never stored, whenever the batch arrives (200, no 409)", async () => {
    // on duty from 10 h ago to 5 h ago, off duty since; then on again from 1 h ago (the trigger keeps the three periods)
    const d = await driver({ since: at(-600) });
    await q(`update core.driver_duty set on_duty = false, since = $2 where driver_id = $1`, [
      d.id,
      at(-300),
    ]);
    let res = await send(d, [sample(-420), sample(-240), sample(-200)]);
    expect(res.json()).toEqual({ recorded: 1, ignored: 2 });
    await q(`update core.driver_duty set on_duty = true, since = $2 where driver_id = $1`, [
      d.id,
      at(-60),
    ]);
    res = await send(d, [sample(-30), sample(-100)]);
    expect(res.json()).toEqual({ recorded: 1, ignored: 1 });
    expect(await stored(d)).toBe(2);
    // the batch of a driver who is off duty NOW is not refused either
    await q(`update core.driver_duty set on_duty = false, since = $2 where driver_id = $1`, [
      d.id,
      at(-10),
    ]);
    res = await send(d, [sample(-5), sample(-40)]);
    expect([res.statusCode, res.json()]).toEqual([200, { recorded: 1, ignored: 1 }]);
    const periods = await q(
      `select starts_at, ends_at from core.driver_duty_periods where driver_id = $1 order by starts_at`,
      [d.id],
    );
    expect(
      periods.rows.map((p) => [p.starts_at.toISOString(), p.ends_at?.toISOString() ?? null]),
    ).toEqual([
      [at(-600), at(-300)],
      [at(-60), at(-10)],
    ]);
  });

  it("T13 R305 LIV-02: the boundaries of a duty period, the start is included and the end is excluded", async () => {
    // on duty from 10 h ago to 5 h ago, then on again from 1 h ago
    const d = await driver({ since: at(-600) });
    await q(`update core.driver_duty set on_duty = false, since = $2 where driver_id = $1`, [
      d.id,
      at(-300),
    ]);
    await q(`update core.driver_duty set on_duty = true, since = $2 where driver_id = $1`, [
      d.id,
      at(-60),
    ]);
    const exactly = (offsetMs: number, minutes: number) =>
      sample(0, { occurred_at: new Date(clock.now + minutes * MIN + offsetMs).toISOString() });
    const res = await send(d, [
      exactly(-1, -600), // 1 ms before the start of the first period: off duty
      exactly(0, -600), // the start: included
      exactly(-1, -300), // 1 ms before the end: included
      exactly(0, -300), // the end: excluded
      exactly(-1, -60), // 1 ms before the start of the second period: off duty
      exactly(0, -60), // its start: included
    ]);
    expect([res.statusCode, res.json()]).toEqual([200, { recorded: 3, ignored: 3 }]);
    const kept = (
      await q(
        `select to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as t from core.driver_positions where driver_id = $1 order by occurred_at`,
        [d.id],
      )
    ).rows.map((r) => r.t);
    expect(kept).toEqual([at(-600), new Date(clock.now - 300 * MIN - 1).toISOString(), at(-60)]);
  });

  it("D9 LIV-02: a point older than 90 days is ignored at write time and never stored (the bound is the purge's); the contract is unchanged (200, counted in ignored)", async () => {
    const DAY = 24 * 60;
    const d = await driver({ since: at(-100 * DAY) });
    const old = (offsetMs: number, days: number) =>
      sample(0, { occurred_at: new Date(clock.now - days * DAY * MIN + offsetMs).toISOString() });
    const res = await send(d, [
      old(0, 91), // too old
      old(-1, 90), // 1 ms past the 90 days: too old
      old(0, 90), // exactly 90 days: kept (the purge deletes what is strictly older)
      old(0, 89),
      sample(-10),
    ]);
    expect([res.statusCode, res.json()]).toEqual([200, { recorded: 3, ignored: 2 }]);
    expect(await stored(d)).toBe(3);
    // nothing of the ignored points is in the table: the purge has nothing of them to delete
    const worker = new Db(testDb.url("fastgo_worker"), 1);
    try {
      expect(await purgeOldPositions(worker, () => new Date(clock.now))).toBe(0);
    } finally {
      await worker.close();
    }
    // position_at follows the recorded points only (never an ignored one)
    expect((await positionAt(d))?.toISOString()).toBe(at(-10));
  });

  it("T13 LIV-02: a driver whose account is closed sends positions: refused, nothing stored (the session is refused: 401; the definer also refuses: forbidden)", async () => {
    const d = await driver();
    expect((await send(d, [sample(-30)])).statusCode).toBe(200);
    expect(await stored(d)).toBe(1);
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null, google_sub = null,
              password_hash = null, phone_verified_at = null where id = $1`,
      [d.id],
    );
    for (const transport of ["cookie", "bearer"] as const) {
      const res = await send(d, [sample(-20)], transport);
      expect([transport, res.statusCode]).toEqual([transport, 401]);
    }
    expect(await stored(d)).toBe(1);
    // RV-19: even with a session that got through, the stored account decides
    await expectDbError(
      db.withActor({ accountId: d.id, userId: d.id, role: "driver" }, (tx) =>
        tx.execute(
          sql`select core.record_positions(${JSON.stringify([sample(-5)])}::jsonb, ${at(0)}::timestamptz)`,
        ),
      ),
      /forbidden/,
    );
    expect(await stored(d)).toBe(1);
  });

  it("T13 a driver who never went on duty has no duty row: every point is ignored, nothing stored", async () => {
    const d = await driver({ since: null });
    const res = await send(d, [sample(-30), sample(-20)]);
    expect([res.statusCode, res.json()]).toEqual([200, { recorded: 0, ignored: 2 }]);
    expect(await stored(d)).toBe(0);
  });

  it("T13 replay by event: the same event with the same content is ignored; with other content the whole batch is 409 eventReused and nothing is written", async () => {
    const d = await driver();
    const first = sample(-30);
    expect((await send(d, [first])).json()).toEqual({ recorded: 1, ignored: 0 });
    // the same batch again, plus a new point: only the new one is written
    const again = await send(d, [first, sample(-25)]);
    expect(again.json()).toEqual({ recorded: 1, ignored: 1 });
    expect(await stored(d)).toBe(2);
    for (const other of [
      { lat: 36.9 },
      { lng: 10.2 },
      { accuracy_m: 99 },
      { occurred_at: at(-29) },
    ]) {
      const fresh = sample(-20);
      const res = await send(d, [fresh, { ...first, ...other }]);
      expect([res.statusCode, res.json().error.code, res.json().error.fields]).toEqual([
        409,
        "STATE_CONFLICT",
        [{ name: "event_id", reason: "eventReused" }],
      ]);
      expect(
        await one(`select count(*)::int as n from core.driver_positions where event_id = $1`, [
          fresh.event_id,
        ]),
      ).toEqual({ n: 0 });
    }
    expect(await stored(d)).toBe(2);
    // the event id is scoped per driver: another driver may use the same id
    const e = await driver();
    expect((await send(e, [first])).json()).toEqual({ recorded: 1, ignored: 0 });
  });

  it("T13 an event id twice in one batch: recorded once and the repeat counted in ignored; with other content it is eventReused", async () => {
    const d = await driver();
    const p = sample(-30);
    const res = await send(d, [p, sample(-20), { ...p }]);
    expect(res.json()).toEqual({ recorded: 2, ignored: 1 });
    expect(await stored(d)).toBe(2);
    const q2 = sample(-15);
    const bad = await send(d, [q2, { ...q2, lat: 36.0 }]);
    expect([bad.statusCode, bad.json().error.fields]).toEqual([
      409,
      [{ name: "event_id", reason: "eventReused" }],
    ]);
    expect(await stored(d)).toBe(2);
  });

  it("T13 the batch rules: 100 items pass, 101 are 400, an empty batch is 400, a future occurred_at is 400 on items[n] with nothing written", async () => {
    const d = await driver();
    const many = (n: number) => Array.from({ length: n }, (_, i) => sample(-300 + i));
    const ok = await send(d, many(100));
    expect([ok.statusCode, ok.json()]).toEqual([200, { recorded: 100, ignored: 0 }]);
    expect((await send(d, many(101))).statusCode).toBe(400);
    expect((await send(d, [])).statusCode).toBe(400);
    const before = await stored(d);
    // reception + the skew of the mission events is the last accepted instant; one second later is refused
    const edge = await send(d, [
      sample(0, { occurred_at: new Date(clock.now + MISSION_EVENT_MAX_SKEW_MS).toISOString() }),
    ]);
    expect([edge.statusCode, edge.json()]).toEqual([200, { recorded: 1, ignored: 0 }]);
    const future = await send(d, [
      sample(-1),
      sample(0, {
        occurred_at: new Date(clock.now + MISSION_EVENT_MAX_SKEW_MS + 1000).toISOString(),
      }),
    ]);
    expect([future.statusCode, future.json().error.code, future.json().error.fields]).toEqual([
      400,
      "VALIDATION_FAILED",
      [{ name: "items[1].occurred_at", reason: "inTheFuture" }],
    ]);
    expect(await stored(d)).toBe(before + 1);
    for (const bad of [{ lat: 91 }, { lng: -181 }, { accuracy_m: -1 }, { event_id: "nope" }]) {
      expect((await send(d, [sample(-1, bad)])).statusCode).toBe(400);
    }
  });

  it("T13 position_at: the latest recorded point, capped at reception, never backwards", async () => {
    const d = await driver();
    expect(await positionAt(d)).toBeNull();
    await send(d, [sample(-30)]);
    expect((await positionAt(d))!.toISOString()).toBe(at(-30));
    // a late batch of older points leaves it where it is
    await send(d, [sample(-90), sample(-60)]);
    expect((await positionAt(d))!.toISOString()).toBe(at(-30));
    // a phone clock ahead (inside the skew) is capped at the reception
    await send(d, [sample(3)]);
    expect((await positionAt(d))!.toISOString()).toBe(at(0));
    // later requests with older points do not move it back
    clock.now += 10 * MIN;
    await send(d, [sample(-15)]);
    expect((await positionAt(d))!.toISOString()).toBe(new Date(clock.now - 10 * MIN).toISOString());
    // ignored points (off duty) never move it
    await q(`update core.driver_duty set on_duty = false, since = $2 where driver_id = $1`, [
      d.id,
      at(-20),
    ]);
    const before = await positionAt(d);
    await send(d, [sample(-1)]);
    expect(await positionAt(d)).toEqual(before);
    clock.now -= 10 * MIN;
  });

  it("T13 R305 R302: points dated 10 minutes ahead are all refused, points 10 minutes behind are old: both leave an iPhone driver positionLost; the server's time does not", async () => {
    const reasons = async (d: Driver) =>
      (
        await one(`select core.driver_block_reasons($1, null::uuid, $2::timestamptz) as r`, [
          d.id,
          at(0),
        ])
      ).r as string[];
    const ahead = await driver({ platform: "ios" });
    const refused = await send(ahead, [sample(10), sample(10.5)]);
    expect([refused.statusCode, refused.json().error.fields]).toEqual([
      400,
      [{ name: "items[0].occurred_at", reason: "inTheFuture" }],
    ]);
    expect(await stored(ahead)).toBe(0);
    expect(await reasons(ahead)).toContain("positionLost");
    // a refused batch wrote nothing: the same event ids, dated again, are recorded
    const id = randomUUID();
    expect((await send(ahead, [sample(10, { event_id: id })])).statusCode).toBe(400);
    const again = await send(ahead, [sample(0, { event_id: id })]);
    expect([again.statusCode, again.json()]).toEqual([200, { recorded: 1, ignored: 0 }]);
    expect(await reasons(ahead)).not.toContain("positionLost");

    const behind = await driver({ platform: "ios" });
    expect((await send(behind, [sample(-10)])).json()).toEqual({ recorded: 1, ignored: 0 });
    expect(await reasons(behind)).toContain("positionLost");
    // and just after the start of the duty such a point falls before it: not stored at all
    const started = await driver({ platform: "ios", since: at(-2) });
    expect((await send(started, [sample(-10)])).json()).toEqual({ recorded: 0, ignored: 1 });
  });

  it("EX16 rights: no session is 401; staff, a customer and a driver of another phone's session cannot send for someone else", async () => {
    expect(
      (await call("POST", "/v1/positions", { body: { items: [sample(-1)] } })).statusCode,
    ).toBe(401);
    const d = await driver();
    for (const role of ["operations", "logistics", "admin", "individual"]) {
      seq += 1;
      const kind = role === "individual" ? "customer" : "staff";
      const id = (
        await q(
          `insert into core.accounts (kind, role, full_name) values ($1, $2, 'Compte Test') returning id`,
          [kind, role],
        )
      ).rows[0].id as string;
      const from = (
        await one(
          "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
          [id],
        )
      ).v as string;
      const cookie = await new SessionStore(redis).create(id, kind === "staff", from);
      const res = await call("POST", "/v1/positions", { body: { items: [sample(-1)] }, cookie });
      expect([role, res.statusCode, res.json().error.code]).toEqual([role, 403, "ACCESS_DENIED"]);
    }
    expect(await stored(d)).toBe(0);
  });

  it("D9 privacy: no login but the definer reads a position; the worker sees only what is 90 days old, and the purge deletes it", async () => {
    const d = await driver();
    await send(d, [sample(-10)]);
    for (const login of ["fastgo_app", "fastgo_readonly", "fastgo_worker"] as const) {
      const c = new pg.Client({ connectionString: testDb.url(login) });
      await c.connect();
      try {
        await expectDbError(
          c.query(`select location from core.driver_positions`),
          /permission denied/,
        );
        await expectDbError(
          c.query(`select driver_id from core.driver_positions`),
          /permission denied/,
        );
        await expectDbError(c.query(`select * from core.driver_duty_periods`), /permission denied/);
      } finally {
        await c.end();
      }
    }
    // a point 100 days old and one 80 days old (made as the superuser: the API refuses nothing old, the purge decides)
    const old = randomUUID();
    const recent = randomUUID();
    for (const [id, days] of [
      [old, 100],
      [recent, 80],
    ] as const)
      await q(
        `insert into core.driver_positions (driver_id, event_id, occurred_at, received_at, location, accuracy_m)
         values ($1, $2, now() - make_interval(days => $3), now(), ST_SetSRID(ST_MakePoint(10.18, 36.8), 4326), 5)`,
        [d.id, id, days],
      );
    const worker = new Db(testDb.url("fastgo_worker"), 1);
    try {
      expect(await purgeOldPositions(worker)).toBe(1);
      const left = (
        await q(`select event_id from core.driver_positions where event_id = any($1)`, [
          [old, recent],
        ])
      ).rows.map((r) => r.event_id);
      expect(left).toEqual([recent]);
      expect(await purgeOldPositions(worker)).toBe(0);
      // whatever the clock it is given, the policy keeps the points younger than 90 days
      expect(
        await purgeOldPositions(worker, () => new Date(Date.now() + 365 * 24 * 3600_000)),
      ).toBe(0);
    } finally {
      await worker.close();
    }
  });
});
