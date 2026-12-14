import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { Keys } from "../auth/crypto.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { enrol } from "../driver/enrol-cli.ts";
import { driverOptions } from "../driver/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { stagingEnrol, startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-205 DA2 (LIV-02, 0027): the driver goes on and off duty. Over HTTP (both transports, the rights, the answers), and in the database
// (the caller comes from the request, the race with an accept). Every test says what it protects; the mutations that must turn them red
// are in the PR report (RV-12).

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const PIN = "4821";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let app: NestFastifyApplication;
let migrator: pg.Client;
// RV-08: the API reads this clock (ahead of the database's now(), so a phone's removed_at is after its enrolled_at).
const clock = { now: Date.now() + 3_600_000 };
const passwords = new Passwords();

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 4);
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
  const merged = mergeOptions(auth, driverOptions(deps));
  app = await createApp(
    { trustProxy: false },
    { ...auth, controllers: merged.controllers, providers: merged.providers },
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
type Res = { statusCode: number; headers: Record<string, unknown>; json: () => any; body: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Opts = { body?: unknown; cookie?: string; bearer?: string; headers?: Record<string, string> };
const call = (
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  opts: Opts = {},
): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: "127.0.0.1",
    payload: opts.body as object | undefined,
    headers: {
      ...(opts.cookie ? { cookie: `session=${opts.cookie}`, origin: ORIGIN } : {}),
      ...(opts.bearer !== undefined ? { authorization: `Bearer ${opts.bearer}` } : {}),
      ...opts.headers,
    },
  }) as unknown as Promise<Res>;

let seq = 0;
/** A driver with a phone and both kinds of session. Fake name, Tunisian-format fake phone. */
async function driver() {
  seq += 1;
  const done = await enrol(
    migrator,
    new Keys(SECRET),
    passwords,
    { name: "Karim Ben Salah", phone: `+2165${String(3000000 + seq)}`, label: "Samsung A14" },
    PIN,
  );
  const device = (
    await q("select id from core.driver_devices where driver_id = $1 and removed_at is null", [
      done.driverId,
    ])
  ).rows[0].id as string;
  const from = await validFrom(done.driverId);
  const store = new SessionStore(redis);
  const cookie = await store.create(done.driverId, true, from, { deviceId: device, bearer: false });
  const bearer = await store.create(done.driverId, true, from, { deviceId: device, bearer: true });
  return { id: done.driverId, deviceId: done.deviceId, device, cookie, bearer };
}
async function validFrom(id: string) {
  return (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
}
/** A signed-in account of another role: a cookie session, and a bearer session with no phone (only a driver has one). */
async function other(role: string) {
  seq += 1;
  const kind = role === "individual" ? "customer" : role === "merchant" ? "merchant" : "staff";
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ($1, $2, 'Compte Test') returning id`,
      [kind, role],
    )
  ).rows[0].id as string;
  if (role === "merchant") {
    const company = (
      await q(`insert into core.companies (legal_name) values ('Boutique Test') returning id`)
    ).rows[0].id as string;
    await q(
      `insert into core.company_members (company_id, account_id, role) values ($1, $2, 'owner')`,
      [company, id],
    );
  }
  const from = await validFrom(id);
  const fixed = role !== "individual" && role !== "merchant";
  const store = new SessionStore(redis);
  return {
    id,
    cookie: await store.create(id, fixed, from),
    bearer: await store.create(id, fixed, from, { bearer: true } as never),
  };
}

/** A minimal order to hang missions on. */
let zone: string | undefined;
async function order() {
  seq += 1;
  zone ??= (await q("select id from core.zones limit 1")).rows[0].id as string;
  const owner = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ('customer', 'individual', 'Client Test') returning id`,
    )
  ).rows[0].id as string;
  const address = (
    await q(
      `insert into core.addresses (owner_account_id, line, zone_id) values ($1, 'Rue du Test', $2) returning id`,
      [owner, zone],
    )
  ).rows[0].id as string;
  const recipient = (
    await q(
      `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire Test', $2, $3) returning id`,
      [owner, `+2162088${String(1000 + seq)}`, address],
    )
  ).rows[0].id as string;
  return (
    await q(
      `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id, pickup_slot_start, pickup_slot_end)
       values ($1, $2, $2, 'standard', 'cashPickup', 'sender', 10000, $3, $4, '2026-11-20T08:00:00Z', '2026-11-20T10:00:00Z') returning id`,
      [`FG-D${String(seq).padStart(3, "0")}-0000`, owner, address, recipient],
    )
  ).rows[0].id as string;
}
const mission = async (driverId: string, status: string) =>
  (
    await q(
      `insert into core.missions (order_id, driver_id, kind, status, accepted_at, refusal_reason) values ($1, $2, 'pickup', $3, case when $3::text in ('accepted', 'arrived') then now() end, case when $3::text = 'refused' then 'indisponible' end) returning id`,
      [await order(), driverId, status],
    )
  ).rows[0].id as string;

/** The duty row as stored, with its row version (xmin changes on every write, a replay writes nothing). */
const stored = async (id: string) =>
  (
    await q(
      "select on_duty, since, xmin::text as version from core.driver_duty where driver_id = $1",
      [id],
    )
  ).rows[0] as { on_duty: boolean; since: Date | null; version: string } | undefined;
const put = (
  d: { cookie: string; bearer: string },
  body: unknown,
  via: "cookie" | "bearer" = "cookie",
) =>
  call(
    "PUT",
    "/v1/driver/duty",
    via === "cookie" ? { body, cookie: d.cookie } : { body, bearer: d.bearer },
  );
const iso = () => new Date(clock.now).toISOString();
const tick = (ms = 60_000) => {
  clock.now += ms;
};

describe("GH-205 DA2 LIV-02: read and set, both transports", () => {
  it("no row: off, never set (200, Date header); nothing is created by the read", async () => {
    const d = await driver();
    for (const via of ["cookie", "bearer"] as const) {
      const r = await call(
        "GET",
        "/v1/driver/duty",
        via === "cookie" ? { cookie: d.cookie } : { bearer: d.bearer },
      );
      expect([via, r.statusCode, r.json()]).toEqual([via, 200, { on_duty: false, since: null }]);
      expect(r.headers.date).toBeTruthy();
    }
    expect(await stored(d.id)).toBeUndefined();
  });

  it("on: `since` is the injected now, on both transports; the read gives the same; the Date header is there", async () => {
    for (const via of ["cookie", "bearer"] as const) {
      const d = await driver();
      tick();
      const r = await put(d, { on_duty: true }, via);
      expect([via, r.statusCode, r.json()]).toEqual([via, 200, { on_duty: true, since: iso() }]);
      expect(r.headers.date).toBeTruthy();
      const read = await call(
        "GET",
        "/v1/driver/duty",
        via === "cookie" ? { cookie: d.cookie } : { bearer: d.bearer },
      );
      expect(read.json()).toEqual({ on_duty: true, since: iso() });
    }
  });

  it("replay on: 200, the same `since`, and no write (the row version is the same)", async () => {
    const d = await driver();
    tick();
    const first = await put(d, { on_duty: true });
    const before = await stored(d.id);
    tick(3_600_000);
    const again = await put(d, { on_duty: true });
    expect([again.statusCode, again.json()]).toEqual([200, first.json()]);
    expect(await stored(d.id)).toEqual(before);
  });

  it("off after on: `since` is the time of going off; replay off keeps it with no write; off for a driver with no row writes nothing", async () => {
    const d = await driver();
    const never = await put(d, { on_duty: false });
    expect([never.statusCode, never.json()]).toEqual([200, { on_duty: false, since: null }]);
    expect(await stored(d.id)).toBeUndefined();
    tick();
    await put(d, { on_duty: true });
    tick();
    const off = await put(d, { on_duty: false });
    expect([off.statusCode, off.json()]).toEqual([200, { on_duty: false, since: iso() }]);
    const before = await stored(d.id);
    tick();
    const again = await put(d, { on_duty: false });
    expect([again.statusCode, again.json()]).toEqual([200, off.json()]);
    expect(await stored(d.id)).toEqual(before);
  });

  it("one driver's duty is not another's", async () => {
    const a = await driver();
    const b = await driver();
    await put(a, { on_duty: true });
    expect((await call("GET", "/v1/driver/duty", { cookie: b.cookie })).json()).toEqual({
      on_duty: false,
      since: null,
    });
    expect(await stored(b.id)).toBeUndefined();
  });
});

describe("GH-205 DA2 LIV-02: going off duty with a mission", () => {
  it.each(["accepted", "arrived"])(
    "a mission %s: 409 STATE_CONFLICT on_duty / activeMission, the row is unchanged, the Date header is there",
    async (status) => {
      const d = await driver();
      tick();
      await put(d, { on_duty: true });
      await mission(d.id, status);
      const before = await stored(d.id);
      tick();
      for (const via of ["cookie", "bearer"] as const) {
        const r = await put(d, { on_duty: false }, via);
        expect([via, r.statusCode, r.json().error.code, r.json().error.fields]).toEqual([
          via,
          409,
          "STATE_CONFLICT",
          [{ name: "on_duty", reason: "activeMission" }],
        ]);
        expect(r.headers.date).toBeTruthy();
      }
      expect(await stored(d.id)).toEqual(before);
    },
  );

  it("only `proposed`, or a mission that is over (refused, expired, finished), or another driver's accepted one: off duty goes through", async () => {
    const other = await driver();
    await mission(other.id, "accepted");
    for (const status of ["proposed", "refused", "expired", "finished"]) {
      const d = await driver();
      tick();
      await put(d, { on_duty: true });
      await mission(d.id, status);
      tick();
      const r = await put(d, { on_duty: false });
      expect([status, r.statusCode, r.json()]).toEqual([
        status,
        200,
        { on_duty: false, since: iso() },
      ]);
    }
  });

  it("an accepted mission does not stop going on duty, nor a replay of off duty with no row", async () => {
    const d = await driver();
    await mission(d.id, "accepted");
    expect((await put(d, { on_duty: false })).statusCode).toBe(200);
    expect((await put(d, { on_duty: true })).statusCode).toBe(200);
  });
});

describe("GH-205 DA2 LIV-02: the body", () => {
  it('400 on a missing or non-boolean on_duty (the string "true" too), an extra field, or no body; the row is unchanged', async () => {
    const d = await driver();
    tick();
    await put(d, { on_duty: true });
    const before = await stored(d.id);
    const bad: unknown[] = [
      {},
      { on_duty: "true" },
      { on_duty: "false" },
      { on_duty: 1 },
      { on_duty: 0 },
      { on_duty: null },
      { on_duty: false, x: 1 },
      undefined,
    ];
    for (const body of bad) {
      const r = await put(d, body);
      expect([JSON.stringify(body), r.statusCode, r.json().error.code]).toEqual([
        JSON.stringify(body),
        400,
        "VALIDATION_FAILED",
      ]);
      expect(r.headers.date).toBeTruthy();
    }
    expect(await stored(d.id)).toEqual(before);
  });
});

describe("GH-205 DA2 LIV-02: who may call", () => {
  it("every other role: 403 on the read and the write with a cookie, 401 with a bearer (only a driver's phone has one); nothing written", async () => {
    const d = await driver();
    const roles = [
      "individual",
      "merchant",
      "agent",
      "operations",
      "customer_service",
      "accountant",
      "management",
      "cashier",
      "logistics",
      "admin",
    ];
    for (const role of roles) {
      const s = await other(role);
      const get = await call("GET", "/v1/driver/duty", { cookie: s.cookie });
      const set = await call("PUT", "/v1/driver/duty", {
        cookie: s.cookie,
        body: { on_duty: true },
      });
      expect([role, get.statusCode, set.statusCode]).toEqual([role, 403, 403]);
      expect(set.headers.date).toBeTruthy();
      // A bearer session is a driver's, bound to a phone: the session of any other role, even forced into the bearer form, is no session
      // at all (401, never a driver's answer).
      const asBearer = await call("PUT", "/v1/driver/duty", {
        bearer: s.bearer,
        body: { on_duty: true },
      });
      expect([role, asBearer.statusCode]).toEqual([role, 401]);
      expect(
        (await q("select 1 from core.driver_duty where driver_id = $1", [s.id])).rowCount,
      ).toBe(0);
    }
    expect(await stored(d.id)).toBeUndefined();
  });

  it("no session, a broken bearer: 401", async () => {
    expect((await call("GET", "/v1/driver/duty")).statusCode).toBe(401);
    const put401 = await call("PUT", "/v1/driver/duty", {
      body: { on_duty: true },
      bearer: "nope",
    });
    expect(put401.statusCode).toBe(401);
    expect(put401.headers.date).toBeTruthy();
  });

  it("a removed phone ends the session (401, nothing written); so does an account that is no longer an active driver", async () => {
    const removed = await driver();
    await q("update core.driver_devices set removed_at = now() where id = $1", [removed.device]);
    for (const via of ["cookie", "bearer"] as const) {
      expect([via, (await put(removed, { on_duty: true }, via)).statusCode]).toEqual([via, 401]);
      expect([
        via,
        (
          await call(
            "GET",
            "/v1/driver/duty",
            via === "cookie" ? { cookie: removed.cookie } : { bearer: removed.bearer },
          )
        ).statusCode,
      ]).toEqual([via, 401]);
    }
    expect(await stored(removed.id)).toBeUndefined();

    const closed = await driver();
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1",
      [closed.id],
    );
    expect((await put(closed, { on_duty: true })).statusCode).toBe(401);
    const demoted = await driver();
    await q("update core.accounts set role = 'agent' where id = $1", [demoted.id]);
    expect((await put(demoted, { on_duty: true })).statusCode).toBe(401);
    expect(await stored(closed.id)).toBeUndefined();
    expect(await stored(demoted.id)).toBeUndefined();
  });

  it("answer 2: a real customer's cookie session id sent as `Authorization: Bearer` is 401 on the read and the write; nothing written", async () => {
    const customer = await other("individual");
    // the id of a live cookie session (not a made-up token) presented in the bearer form
    expect((await call("GET", "/v1/driver/session", { cookie: customer.cookie })).statusCode).toBe(
      403,
    ); // the cookie itself is a live session
    const get = await call("GET", "/v1/driver/duty", { bearer: customer.cookie });
    const set = await call("PUT", "/v1/driver/duty", {
      bearer: customer.cookie,
      body: { on_duty: true },
    });
    expect([get.statusCode, set.statusCode]).toEqual([401, 401]);
    expect(set.headers.date).toBeTruthy();
    expect(
      (await q("select 1 from core.driver_duty where driver_id = $1", [customer.id])).rowCount,
    ).toBe(0);
  });

  it("S2 (plan answer 2): ending the sessions (cookie and bearer) does not touch the duty row; after signing in again the driver is still on duty", async () => {
    const d = await driver();
    tick();
    const on = await put(d, { on_duty: true });
    const before = await stored(d.id);
    // sign out, each transport on its own
    expect((await call("DELETE", "/v1/sessions", { cookie: d.cookie })).statusCode).toBe(204);
    expect((await call("DELETE", "/v1/sessions", { bearer: d.bearer })).statusCode).toBe(204);
    for (const via of ["cookie", "bearer"] as const) {
      expect([via, (await put(d, { on_duty: true }, via)).statusCode]).toEqual([via, 401]);
    }
    // ending a session wrote nothing: same row version, same value, same `since`
    expect(await stored(d.id)).toEqual(before);
    tick();
    const signedIn = await call("POST", "/v1/driver/sessions", {
      body: { device_id: d.deviceId, pin: PIN, transport: "bearer" },
    });
    expect(signedIn.statusCode).toBe(201);
    const read = await call("GET", "/v1/driver/duty", {
      bearer: signedIn.json().session_token as string,
    });
    expect([read.statusCode, read.json()]).toEqual([200, on.json()]);
    expect(read.json().on_duty).toBe(true);
    expect(await stored(d.id)).toEqual(before);
  });
});

// ---- the database ------------------------------------------------------------------------------------------------------------------
type Caller = { user: string; role: string };
async function as<T = Record<string, unknown>>(who: Caller, text: string, values: unknown[] = []) {
  const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
  await c.connect();
  try {
    await c.query("begin");
    await c.query(
      "select set_config('app.user_id', $1, true), set_config('app.company_id', '', true), set_config('app.role', $2, true)",
      [who.user, who.role],
    );
    const r = await c.query(text, values);
    await c.query("commit");
    return r.rows as T[];
  } catch (e) {
    await c.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
}
const code = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: { code?: string }) => e.code,
  );
const setDuty = (who: Caller, on: boolean, at = new Date(clock.now).toISOString()) =>
  as<{ on_duty: boolean; since: Date | null }>(
    who,
    "select on_duty, since from core.set_driver_duty($1, $2)",
    [on, at],
  );

describe("GH-205 DA2 RV-21 RV-19: the definer is the only writer, and the caller is the request's actor", () => {
  it("the app login cannot write driver_duty itself (INSERT, UPDATE, DELETE: 42501); nothing changed", async () => {
    const d = await driver();
    await put(d, { on_duty: true });
    const before = await stored(d.id);
    const me: Caller = { user: d.id, role: "driver" };
    for (const text of [
      `update core.driver_duty set on_duty = false where driver_id = '${d.id}'`,
      `update core.driver_duty set since = now() where driver_id = '${d.id}'`,
      `insert into core.driver_duty (driver_id, on_duty, since) values ('${randomUUID()}', true, now())`,
      `delete from core.driver_duty where driver_id = '${d.id}'`,
    ])
      expect([text, await code(as(me, text))]).toEqual([text, "42501"]);
    expect(await stored(d.id)).toEqual(before);
  });

  it("a call that tries to act for another driver changes nothing: the actor's own row is the only one that moves (change 1)", async () => {
    const a = await driver();
    const b = await driver();
    tick();
    await setDuty({ user: b.id, role: "driver" }, true);
    const bBefore = await stored(b.id);
    // The function takes no driver: with the actor set to A, B's row is not reachable, whatever else the caller sends.
    tick();
    const asA = await setDuty({ user: a.id, role: "driver" }, true);
    expect(asA[0]!.on_duty).toBe(true);
    tick();
    await setDuty({ user: a.id, role: "driver" }, false);
    expect(await stored(b.id)).toEqual(bBefore);
    // The signature has no driver parameter at all: a third argument finds no function
    expect(
      await code(
        as(
          { user: a.id, role: "driver" },
          "select * from core.set_driver_duty(true, now(), $1::uuid)",
          [b.id],
        ),
      ),
    ).toBe("42883");
    const args = (await q("select pronargs from pg_proc where proname = 'set_driver_duty'")).rows[0]
      .pronargs;
    expect(args).toBe(2);
    // No actor at all: refused, nothing written
    const none = new pg.Client({ connectionString: testDb.url("fastgo_app") });
    await none.connect();
    try {
      await expect(
        none.query("select * from core.set_driver_duty(true, now())"),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await none.end();
    }
    expect(await stored(b.id)).toEqual(bBefore);
  });

  it("the stored account decides (RV-19): a session that says driver for an agent, a customer, a closed driver, or an unknown id: 42501, nothing written", async () => {
    const agent = await other("agent");
    const customer = await other("individual");
    const closed = await driver();
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1",
      [closed.id],
    );
    for (const who of [agent.id, customer.id, closed.id, randomUUID()]) {
      expect([who, await code(setDuty({ user: who, role: "driver" }, true))]).toEqual([
        who,
        "42501",
      ]);
      expect(await stored(who)).toBeUndefined();
    }
  });

  it("S3 (DA3 review): the writer role itself reads only its caller's own missions, not another driver's accepted or arrived ones", async () => {
    const a = await driver();
    const b = await driver();
    await mission(a.id, "accepted");
    await mission(b.id, "arrived");
    const c = new pg.Client({ connectionString: testDb.url("postgres") });
    await c.connect();
    try {
      await c.query("begin");
      await c.query("set local role fastgo_driver_writer");
      await c.query("select set_config('app.user_id', $1, true)", [a.id]);
      const read = "select driver_id, status from core.missions where driver_id = any($1)";
      const seen = (await c.query(read, [[a.id, b.id]])).rows;
      expect(seen).toEqual([{ driver_id: a.id, status: "accepted" }]);
      await c.query("select set_config('app.user_id', $1, true)", [randomUUID()]);
      expect((await c.query(read, [[a.id, b.id]])).rowCount).toBe(0);
      await c.query("rollback");
    } finally {
      await c.end();
    }
  });

  it("p_on and p_at are required (null refused, nothing written)", async () => {
    const d = await driver();
    const me: Caller = { user: d.id, role: "driver" };
    expect(await code(as(me, "select * from core.set_driver_duty(null, now())"))).toBe("22004");
    expect(await code(as(me, "select * from core.set_driver_duty(true, null)"))).toBe("22004");
    expect(await stored(d.id)).toBeUndefined();
  });

  it("a call made with an older clock never moves `since` back (RV-25)", async () => {
    const d = await driver();
    const me: Caller = { user: d.id, role: "driver" };
    const late = new Date(clock.now + 120_000).toISOString();
    const early = new Date(clock.now - 120_000).toISOString();
    await setDuty(me, true, late);
    const r = await setDuty(me, false, early);
    expect(r[0]!.since?.toISOString()).toBe(late);
    expect((await stored(d.id))!.since!.toISOString()).toBe(late);
  });
});

/** Waits until the backend `pid` is blocked on a lock (the call below it has reached the duty row). */
async function waitsOnLock(pid: number) {
  for (let i = 0; i < 200; i += 1) {
    const r = await q("select wait_event_type from pg_stat_activity where pid = $1", [pid]);
    if (r.rows[0]?.wait_event_type === "Lock") return;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error(`backend ${pid} never waited on a lock`);
}
async function appConnection(who: Caller) {
  const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
  await c.connect();
  await c.query("begin");
  await c.query(
    "select set_config('app.user_id', $1, true), set_config('app.company_id', '', true), set_config('app.role', $2, true)",
    [who.user, who.role],
  );
  const pid = (await c.query("select pg_backend_pid() as pid")).rows[0].pid as number;
  return { c, pid };
}

describe("GH-205 DA2 LIV-02: the race with an accept (two connections, both orders)", () => {
  it("accept committed first: the off-duty call that comes after gets 409 and writes nothing", async () => {
    const d = await driver();
    tick();
    await put(d, { on_duty: true });
    const m = await mission(d.id, "proposed");
    // stand-in for DA3's accept, committed before the duty change starts
    await q("update core.missions set status = 'accepted', accepted_at = now() where id = $1", [m]);
    const before = await stored(d.id);
    const r = await put(d, { on_duty: false });
    expect([r.statusCode, r.json().error.fields]).toEqual([
      409,
      [{ name: "on_duty", reason: "activeMission" }],
    ]);
    expect(await stored(d.id)).toEqual(before);
  });

  it("duty change first: the call that waited for the duty row lock sees an accept that committed meanwhile (the read is after the lock)", async () => {
    const d = await driver();
    tick();
    await put(d, { on_duty: true });
    const m = await mission(d.id, "proposed");
    const before = await stored(d.id);

    // The holder takes the duty row lock, as an accept (DA3) would just before it commits.
    const h = new pg.Client({ connectionString: testDb.url("postgres") });
    await h.connect();
    try {
      await h.query("begin");
      await h.query("select 1 from core.driver_duty where driver_id = $1 for update", [d.id]);
      const { c, pid } = await appConnection({ user: d.id, role: "driver" });
      try {
        const call1 = c.query("select * from core.set_driver_duty(false, $1)", [iso()]);
        const outcome = call1.then(
          () => "ok",
          (e: { code?: string }) => e.code,
        );
        await waitsOnLock(pid);
        // the accept commits while the duty change waits
        await h.query(
          "update core.missions set status = 'accepted', accepted_at = now() where id = $1",
          [m],
        );
        await h.query("commit");
        expect(await outcome).toBe("55000");
      } finally {
        await c.query("rollback").catch(() => undefined);
        await c.end();
      }
    } finally {
      await h.end();
    }
    expect(await stored(d.id)).toEqual(before);
    expect((await q("select status from core.missions where id = $1", [m])).rows[0].status).toBe(
      "accepted",
    );
  });

  it("duty change first, the other way: an accept that wants the duty row (FOR SHARE) waits for the change and then sees the new value", async () => {
    const d = await driver();
    tick();
    await put(d, { on_duty: true });
    const { c } = await appConnection({ user: d.id, role: "driver" });
    const accept = new pg.Client({ connectionString: testDb.url("postgres") });
    await accept.connect();
    try {
      const done = await c.query("select * from core.set_driver_duty(false, $1)", [iso()]); // lock held until commit
      expect(done.rows[0].on_duty).toBe(false);
      await accept.query("begin");
      const acceptPid = (await accept.query("select pg_backend_pid() as pid")).rows[0]
        .pid as number;
      const seen = accept.query(
        "select on_duty from core.driver_duty where driver_id = $1 for share",
        [d.id],
      );
      await waitsOnLock(acceptPid);
      await c.query("commit");
      expect((await seen).rows[0].on_duty).toBe(false);
      await accept.query("rollback");
    } finally {
      await c.end();
      await accept.end();
    }
  });
});

describe("GH-205 DA2 S1: going on duty needs a phone, and races a phone removal (device lock, then duty lock)", () => {
  it("a removal held open, PUT on, the removal commits: refused (42501, 403), and no `on_duty = true` row is ever written", async () => {
    const d = await driver();
    const log = await other("logistics");
    // the removal (staff, as DELETE /v1/devices does): holds the device row until it commits
    const rm = await appConnection({ user: log.id, role: "logistics" });
    try {
      await rm.c.query("select core.remove_driver_device($1, $2)", [d.device, iso()]);
      // the duty call comes while the removal is open: it waits for the device row
      const on = await appConnection({ user: d.id, role: "driver" });
      try {
        const outcome = on.c.query("select * from core.set_driver_duty(true, $1)", [iso()]).then(
          () => "ok",
          (e: { code?: string }) => e.code,
        );
        await waitsOnLock(on.pid);
        await rm.c.query("commit");
        expect(await outcome).toBe("42501");
      } finally {
        await on.c.query("rollback").catch(() => undefined);
        await on.c.end();
      }
    } finally {
      await rm.c.query("rollback").catch(() => undefined);
      await rm.c.end();
    }
    expect(await stored(d.id)).toBeUndefined();
    expect(
      (await q("select 1 from core.driver_duty where driver_id = $1 and on_duty", [d.id])).rowCount,
    ).toBe(0);
  });

  it("the other order: the call goes on duty first (holding the phone FOR SHARE), the removal waits, commits, and puts the driver off", async () => {
    const d = await driver();
    const log = await other("logistics");
    const on = await appConnection({ user: d.id, role: "driver" });
    const rm = await appConnection({ user: log.id, role: "logistics" });
    try {
      expect(
        (await on.c.query("select * from core.set_driver_duty(true, $1)", [iso()])).rows[0].on_duty,
      ).toBe(true);
      const removal = rm.c.query("select core.remove_driver_device($1, $2)", [d.device, iso()]);
      await waitsOnLock(rm.pid);
      await on.c.query("commit");
      await removal;
      await rm.c.query("commit");
    } finally {
      await on.c.query("rollback").catch(() => undefined);
      await rm.c.query("rollback").catch(() => undefined);
      await on.c.end();
      await rm.c.end();
    }
    expect((await stored(d.id))!.on_duty).toBe(false);
  });

  it("no active phone at all (removed earlier, no race): PUT on through the definer is 42501 and writes nothing; going off needs no phone", async () => {
    const d = await driver();
    await q("update core.driver_devices set removed_at = now() where id = $1", [d.device]);
    expect(await code(setDuty({ user: d.id, role: "driver" }, true))).toBe("42501");
    expect(await stored(d.id)).toBeUndefined();
    expect(await code(setDuty({ user: d.id, role: "driver" }, false))).toBe("ok");
  });
});

describe("GH-205 DA2 DR20: removing the phone puts the driver off duty, in the same transaction", () => {
  it("with an accepted mission: the removal goes through, duty is off, the mission is unchanged (supervisor answer 1)", async () => {
    const d = await driver();
    tick();
    await put(d, { on_duty: true });
    const m = await mission(d.id, "accepted");
    const missionBefore = (await q("select * from core.missions where id = $1", [m])).rows[0];
    tick();
    const r = await call("DELETE", `/v1/devices/${d.device}`, { cookie: d.cookie });
    expect(r.statusCode).toBe(204);
    expect(await stored(d.id)).toMatchObject({ on_duty: false, since: new Date(clock.now) });
    expect((await q("select * from core.missions where id = $1", [m])).rows[0]).toEqual(
      missionBefore,
    );
    expect(
      (await q("select removed_at from core.driver_devices where id = $1", [d.device])).rows[0]
        .removed_at,
    ).not.toBeNull();
  });

  it("Logistique removing the phone does the same; a driver who is off duty, or never set it, gets no write and no row", async () => {
    const on = await driver();
    tick();
    await put(on, { on_duty: true });
    const log = await other("logistics");
    tick();
    expect(
      (await call("DELETE", `/v1/devices/${on.device}`, { cookie: log.cookie })).statusCode,
    ).toBe(204);
    expect((await stored(on.id))!.on_duty).toBe(false);

    const never = await driver();
    expect(
      (await call("DELETE", `/v1/devices/${never.device}`, { cookie: never.cookie })).statusCode,
    ).toBe(204);
    expect(await stored(never.id)).toBeUndefined();

    const off = await driver();
    await put(off, { on_duty: true });
    tick();
    await put(off, { on_duty: false });
    const before = await stored(off.id);
    tick();
    expect(
      (await call("DELETE", `/v1/devices/${off.device}`, { cookie: off.cookie })).statusCode,
    ).toBe(204);
    expect(await stored(off.id)).toEqual(before);
  });

  it("another driver's duty is left alone", async () => {
    const a = await driver();
    const b = await driver();
    await put(a, { on_duty: true });
    await put(b, { on_duty: true });
    const bBefore = await stored(b.id);
    expect((await call("DELETE", `/v1/devices/${a.device}`, { cookie: a.cookie })).statusCode).toBe(
      204,
    );
    expect(await stored(b.id)).toEqual(bBefore);
  });
});
