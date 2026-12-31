import { Logger } from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { DRIVER_PIN_LOCK_MS, DRIVER_PIN_MAX_ATTEMPTS } from "@fastgo/domain";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { Keys, sessionKeyOf } from "../auth/crypto.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DRIVER_LIMITS } from "../driver/driver.service.ts";
import { enrol } from "../driver/enrol-cli.ts";
import { driverOptions } from "../driver/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { PROVISIONAL } from "../provisional.ts";
import { stagingEnrol, startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-205 DA1 (LIV-01, DR19, DR20) over HTTP: the phone and PIN sign-in, both transports, the lock, the phones, and that removing a
// phone ends its sessions. The database side (grants, RLS, CHECKs, definers) is in driver-db.int.test.ts.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const PIN = "4821";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let app: NestFastifyApplication;
let migrator: pg.Client;
// RV-08: the API reads this clock. Ahead of the database's now(), so a phone's last_seen_at and removed_at are after its enrolled_at.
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
let ip = 1;
/** Each test calls from its own address: the per-IP limits are shared. */
const freshIp = () => `10.0.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (
  method: "GET" | "POST" | "DELETE",
  url: string,
  opts: {
    body?: unknown;
    cookie?: string;
    bearer?: string;
    ip?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: opts.ip ?? "127.0.0.1",
    payload: opts.body as object | undefined,
    headers: {
      ...(opts.cookie ? { cookie: `session=${opts.cookie}`, origin: ORIGIN } : {}),
      ...(opts.bearer !== undefined ? { authorization: `Bearer ${opts.bearer}` } : {}),
      ...opts.headers,
    },
  }) as unknown as Promise<Res>;
const cookieOf = (res: Res): string => {
  const raw = [res.headers["set-cookie"]].flat().join(";");
  const m = raw.match(/session=([^;]+)/);
  if (!m?.[1]) throw new Error(`no session cookie in ${raw}`);
  return m[1];
};

let seq = 0;
/** The roles outside `x-roles` of listDevices and deleteDevice (driver, logistics, admin): DR19 and DR20 say 403 for each. */
const OTHER_ROLES = [
  "individual",
  "merchant",
  "agent",
  "operations",
  "customer_service",
  "accountant",
  "management",
  "cashier",
];
/** A driver and their phone, made by the staging command's own code (the definers of 0022). Fake names, Tunisian-format fake phones. */
async function driverWithPhone(name = "Mohamed Ben Ali") {
  seq += 1;
  const done = await enrol(
    migrator,
    new Keys(SECRET),
    passwords,
    { name, phone: `+2165${String(2000000 + seq)}`, label: "Samsung A14" },
    PIN,
  );
  const device = (
    await q("select id from core.driver_devices where driver_id = $1 and removed_at is null", [
      done.driverId,
    ])
  ).rows[0].id as string;
  return { ...done, device };
}
/** A signed-in account of any role (a merchant with their company). Staff sessions are fixed, as the staff sign-in makes them. */
async function staff(role: string) {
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
      `insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')`,
      [company, id],
    );
  }
  const from = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  const fixed = role !== "individual" && role !== "merchant";
  return { id, cookie: await new SessionStore(redis).create(id, fixed, from) };
}
const signIn = (deviceId: string, pin = PIN, transport?: "cookie" | "bearer", ip = "127.0.0.1") =>
  call("POST", "/v1/driver/sessions", {
    body: { device_id: deviceId, pin, ...(transport ? { transport } : {}) },
    ip,
    // the iPhone PWA signs in from our own origin (login CSRF rule for the cookie transport)
    headers: { origin: ORIGIN },
  });

describe("GH-205 LIV-01: the device hint (AL01)", () => {
  it("answers the first name and no lock; never the device_id; unknown and removed are the same 404", async () => {
    const d = await driverWithPhone("Sami Trabelsi");
    const ok = await call("GET", `/v1/driver/devices/${d.deviceId}`, { ip: freshIp() });
    expect([ok.statusCode, ok.json()]).toEqual([200, { first_name: "Sami", locked_until: null }]);
    expect(ok.body).not.toContain(d.deviceId);
    expect(ok.headers.date).toBeTruthy();
    const unknown = await call("GET", `/v1/driver/devices/${crypto.randomUUID()}`, {
      ip: freshIp(),
    });
    await q("update core.driver_devices set removed_at = now() where id = $1", [d.device]);
    const removed = await call("GET", `/v1/driver/devices/${d.deviceId}`, { ip: freshIp() });
    expect([unknown.statusCode, removed.statusCode]).toEqual([404, 404]);
    expect(removed.json().error).toEqual({
      ...unknown.json().error,
      trace_id: removed.json().error.trace_id,
    });
  });

  it("the upper-case form of the same device_id is the same phone", async () => {
    const d = await driverWithPhone();
    const r = await call("GET", `/v1/driver/devices/${d.deviceId.toUpperCase()}`, {
      ip: freshIp(),
    });
    expect(r.statusCode).toBe(200);
  });

  it("is limited per IP: 429 with Retry-After past the limit", async () => {
    const d = await driverWithPhone();
    const from = freshIp();
    for (let i = 0; i < DRIVER_LIMITS.hintPerIp.limit; i += 1)
      expect(
        (await call("GET", `/v1/driver/devices/${crypto.randomUUID()}`, { ip: from })).statusCode,
      ).toBe(404);
    const r = await call("GET", `/v1/driver/devices/${d.deviceId}`, { ip: from });
    expect(r.statusCode).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    expect(r.headers.date).toBeTruthy();
  });

  it("only misses count per IP: drivers sharing one depot address are not blocked (supervisor on #205, S2)", async () => {
    const a = await driverWithPhone();
    const b = await driverWithPhone();
    const from = freshIp();
    const per = Math.ceil((DRIVER_LIMITS.hintPerIp.limit + 2) / 2);
    expect(per).toBeLessThanOrEqual(DRIVER_LIMITS.hintPerDevice.limit);
    for (let i = 0; i < per; i += 1)
      for (const d of [a, b])
        expect(
          (await call("GET", `/v1/driver/devices/${d.deviceId}`, { ip: from })).statusCode,
        ).toBe(200);
  });
});

describe("GH-205 LIV-01: sign-in, cookie (the iPhone PWA) and bearer (Android)", () => {
  it("cookie: 201, SameSite=Strict httpOnly Secure cookie, no token; the session reads the driver", async () => {
    const d = await driverWithPhone("Sami Trabelsi");
    const r = await signIn(d.deviceId);
    expect([r.statusCode, r.json()]).toEqual([
      201,
      {
        driver_id: d.driverId,
        first_name: "Sami",
        on_duty: false,
        manager_phone: null,
        pin_changed_at: null,
        session_token: null,
      },
    ]);
    const set = String([r.headers["set-cookie"]].flat()[0]);
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/Secure/i);
    expect(set).toMatch(/SameSite=Strict/i);
    const me = await call("GET", "/v1/driver/session", { cookie: cookieOf(r) });
    expect([me.statusCode, me.json()]).toEqual([
      200,
      {
        driver_id: d.driverId,
        first_name: "Sami",
        on_duty: false,
        manager_phone: null,
        pin_changed_at: null,
      },
    ]);
    expect(me.headers.date).toBeTruthy();
  });

  it("bearer: the token, no cookie; accepted only on routes that list driverBearer, never as a cookie, nor a cookie as a bearer", async () => {
    const d = await driverWithPhone();
    const r = await signIn(d.deviceId, PIN, "bearer");
    expect(r.statusCode).toBe(201);
    expect(r.headers["set-cookie"]).toBeUndefined();
    const token = r.json().session_token as string;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await call("GET", "/v1/driver/session", { bearer: token })).statusCode).toBe(200);
    // getMe does not list driverBearer: the header is ignored there, so the request has no session
    expect((await call("GET", "/v1/me", { bearer: token })).statusCode).toBe(401);
    // the same id as a cookie is refused, and a cookie session is refused as a bearer
    expect((await call("GET", "/v1/driver/session", { cookie: token })).statusCode).toBe(401);
    const c = cookieOf(await signIn(d.deviceId));
    expect((await call("GET", "/v1/driver/session", { bearer: c })).statusCode).toBe(401);
    // a dead or malformed Bearer is no session, the cookie is not tried instead
    const dead = `Bearer ${"a".repeat(43)}`; // well formed, of no session
    for (const authorization of [
      dead,
      ...["Bearer ", "Bearer a b", "bearer abc", "Token abc", "Basic", ""],
    ])
      expect(
        (await call("GET", "/v1/driver/session", { cookie: c, headers: { authorization } }))
          .statusCode,
        authorization,
      ).toBe(401);
  });

  it("LIV-01 T21 behind the staging password: a Basic header is the wall's, the driver's cookie counts; alone it is no session", async () => {
    const d = await driverWithPhone();
    const cookie = cookieOf(await signIn(d.deviceId));
    const headers = { authorization: "Basic dXNlcjpwYXNz" };
    for (const path of ["/v1/driver/session", "/v1/missions"]) {
      expect((await call("GET", path, { cookie, headers })).statusCode, path).toBe(200);
      expect((await call("GET", path, { headers })).statusCode, path).toBe(401);
    }
    // the sign-out ends the cookie's session
    const out = await call("DELETE", "/v1/sessions", { cookie, headers });
    expect(out.statusCode).toBe(204);
    expect((await call("GET", "/v1/driver/session", { cookie, headers })).statusCode).toBe(401);
  });

  it("sign-out with the bearer ends that session only (DELETE /v1/sessions lists driverBearer)", async () => {
    const d = await driverWithPhone();
    const token = (await signIn(d.deviceId, PIN, "bearer")).json().session_token as string;
    const cookie = cookieOf(await signIn(d.deviceId));
    const out = await call("DELETE", "/v1/sessions", { bearer: token, cookie });
    expect(out.statusCode).toBe(204);
    expect((await call("GET", "/v1/driver/session", { bearer: token })).statusCode).toBe(401);
    // the cookie sent beside it is another session: left alone, and not cleared
    expect(out.headers["set-cookie"]).toBeUndefined();
    expect((await call("GET", "/v1/driver/session", { cookie })).statusCode).toBe(200);
  });

  it("a new session id at each sign-in; the cookie sent with the sign-in is ended (no fixation)", async () => {
    const d = await driverWithPhone();
    const first = cookieOf(await signIn(d.deviceId));
    const again = await call("POST", "/v1/driver/sessions", {
      body: { device_id: d.deviceId, pin: PIN },
      cookie: first,
    });
    expect(again.statusCode).toBe(201);
    expect(cookieOf(again)).not.toBe(first);
    expect((await call("GET", "/v1/driver/session", { cookie: first })).statusCode).toBe(401);
  });

  it("the stored PIN hash is not a hash of the bare PIN (it is keyed with the API's secret)", async () => {
    const d = await driverWithPhone();
    const stored = (await q("select pin_hash from core.driver_devices where id = $1", [d.device]))
      .rows[0].pin_hash as string;
    expect(stored).toMatch(/^\$argon2id\$/);
    expect(await passwords.verify(stored, PIN)).toBe(false);
    expect((await signIn(d.deviceId)).statusCode).toBe(201);
  });

  it("unknown or removed device: the same 404 before any PIN check", async () => {
    const d = await driverWithPhone();
    const unknown = await signIn(crypto.randomUUID());
    await q("update core.driver_devices set removed_at = now() where id = $1", [d.device]);
    const removed = await signIn(d.deviceId);
    expect([unknown.statusCode, removed.statusCode]).toEqual([404, 404]);
    expect(removed.json().error).toEqual({
      ...unknown.json().error,
      trace_id: removed.json().error.trace_id,
    });
  });

  it("SEC5 the cookie sign-in takes the origin of the host it was sent to; the Android app sends none", async () => {
    const d = await driverWithPhone();
    const from = (host: string, transport: "cookie" | "bearer", origin?: string) =>
      call("POST", "/v1/driver/sessions", {
        body: { device_id: d.deviceId, pin: PIN, transport },
        ip: freshIp(),
        headers: { "x-gofast-door": "public", host, ...(origin ? { origin } : {}) },
      });
    const refused = await from("other.gofast.example", "cookie", ORIGIN);
    expect([refused.statusCode, refused.headers["set-cookie"]]).toEqual([403, undefined]);
    expect((await from("gofast.example", "cookie", ORIGIN)).statusCode).toBe(201);
    expect((await from("gofast.example", "bearer")).statusCode).toBe(201);
  });

  it("login CSRF: the cookie sign-in needs an allowed Origin and JSON (403, nothing set); the bearer sign-in does not", async () => {
    const d = await driverWithPhone();
    const body = { device_id: d.deviceId, pin: PIN };
    for (const headers of [{}, { origin: "https://evil.example" }] as Record<string, string>[]) {
      const r = await call("POST", "/v1/driver/sessions", { body, ip: freshIp(), headers });
      expect([r.statusCode, r.headers["set-cookie"]]).toEqual([403, undefined]);
    }
    const form = await app.inject({
      method: "POST",
      url: "/v1/driver/sessions",
      remoteAddress: freshIp(),
      headers: { origin: ORIGIN, "content-type": "text/plain" },
      payload: JSON.stringify(body),
    });
    // SEC1: a body that is not JSON is refused before any other check.
    expect([form.statusCode, form.headers["set-cookie"]]).toEqual([415, undefined]);
    const bearer = await call("POST", "/v1/driver/sessions", {
      body: { ...body, transport: "bearer" },
      ip: freshIp(),
    });
    expect(bearer.statusCode).toBe(201);
  });

  it("sign-in misses count per IP: unknown phones answer 404, then 429 past the limit (supervisor on #205, M1)", async () => {
    const from = freshIp();
    for (let i = 0; i < DRIVER_LIMITS.signInPerIp.limit; i += 1)
      expect((await signIn(crypto.randomUUID(), PIN, "cookie", from)).statusCode).toBe(404);
    const r = await signIn(crypto.randomUUID(), PIN, "cookie", from);
    expect(r.statusCode).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    expect(r.headers.date).toBeTruthy();
  });

  it("a wrong PIN is 401 pin invalidCredentials; a PIN of another length too (not a 400)", async () => {
    const d = await driverWithPhone();
    for (const pin of ["0000", "12", "123456789"]) {
      const r = await signIn(d.deviceId, pin, "cookie", freshIp());
      expect(r.headers.date).toBeTruthy();
      expect([pin, r.statusCode, r.json().error.fields]).toEqual([
        pin,
        401,
        [{ name: "pin", reason: "invalidCredentials" }],
      ]);
    }
    expect((await signIn(d.deviceId, "12a4")).statusCode).toBe(400);
  });
});

/** The per-device sign-in window lives in Redis in real time; a test ends it as the 15 minutes would. */
const endDeviceWindows = async () => {
  for (const k of await redis.keys("rl:driver-login-device:*")) await redis.del(k);
};

describe("GH-205 LIV-01: the PIN lock, per driver (domain values)", () => {
  it(`${DRIVER_PIN_MAX_ATTEMPTS} wrong PINs lock: 429 with Retry-After even with the right PIN, the hint shows locked_until; the lock ends`, async () => {
    const d = await driverWithPhone();
    for (let i = 0; i < DRIVER_PIN_MAX_ATTEMPTS; i += 1)
      expect((await signIn(d.deviceId, "0000", "cookie", freshIp())).statusCode).toBe(401);
    // RV-12: end the per-device window, so the 429 below can only come from the per-driver lock
    await endDeviceWindows();
    const locked = await signIn(d.deviceId, PIN, "cookie", freshIp());
    expect(locked.statusCode).toBe(429);
    expect(Number(locked.headers["retry-after"])).toBe(DRIVER_PIN_LOCK_MS / 1000);
    expect(locked.headers["set-cookie"]).toBeUndefined();
    // a locked call is answered before the limits and the PIN hash: it is not counted against the phone
    expect(await redis.keys("rl:driver-login-device:*")).toEqual([]);
    const hint = await call("GET", `/v1/driver/devices/${d.deviceId}`, { ip: freshIp() });
    expect(hint.json().locked_until).toBe(new Date(clock.now + DRIVER_PIN_LOCK_MS).toISOString());
    clock.now += DRIVER_PIN_LOCK_MS;
    try {
      // the per-device window is real time in Redis: end it as the 15 minutes would
      await endDeviceWindows();
      expect((await signIn(d.deviceId, PIN, "cookie", freshIp())).statusCode).toBe(201);
      expect(
        (await call("GET", `/v1/driver/devices/${d.deviceId}`, { ip: freshIp() })).json()
          .locked_until,
      ).toBeNull();
    } finally {
      clock.now -= DRIVER_PIN_LOCK_MS;
    }
  });

  it("wrong PINs sent at once are all counted (no lost update)", async () => {
    const d = await driverWithPhone();
    const tries = await Promise.all(
      Array.from({ length: DRIVER_PIN_MAX_ATTEMPTS }, () =>
        signIn(d.deviceId, "0000", "cookie", freshIp()),
      ),
    );
    expect(tries.map((t) => t.statusCode)).toEqual(Array(DRIVER_PIN_MAX_ATTEMPTS).fill(401));
    await endDeviceWindows();
    expect((await signIn(d.deviceId, PIN, "cookie", freshIp())).statusCode).toBe(429);
  });

  it("a right PIN resets the count", async () => {
    const d = await driverWithPhone();
    for (let i = 0; i < DRIVER_PIN_MAX_ATTEMPTS - 1; i += 1)
      await signIn(d.deviceId, "0000", "cookie", freshIp());
    expect((await signIn(d.deviceId, PIN, "cookie", freshIp())).statusCode).toBe(201);
    for (let i = 0; i < DRIVER_PIN_MAX_ATTEMPTS - 1; i += 1)
      expect((await signIn(d.deviceId, "0000", "cookie", freshIp())).statusCode).toBe(401);
    expect((await signIn(d.deviceId, PIN, "cookie", freshIp())).statusCode).toBe(201);
  });
});

describe("GH-205 LIV-01: the per-device and per-IP limits (team decision #189)", () => {
  it("sign-in per phone: past the limit 429 with Retry-After, even with the right PIN and no PIN lock", async () => {
    const d = await driverWithPhone();
    for (let i = 0; i < DRIVER_LIMITS.signInPerDevice.limit; i += 1)
      await signIn(d.deviceId, "0000", "cookie", freshIp());
    // end the per-driver lock, so the 429 below can only come from the phone's limit
    for (const k of await redis.keys("pin:*")) await redis.del(k);
    const r = await signIn(d.deviceId, PIN, "cookie", freshIp());
    expect(r.statusCode).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("sign-in per IP: past the limit 429 from that address only (wrong PINs spread over drivers, none locked)", async () => {
    const from = freshIp();
    const perDriver = DRIVER_PIN_MAX_ATTEMPTS - 1;
    const drivers: Awaited<ReturnType<typeof driverWithPhone>>[] = [];
    for (let i = 0; i < Math.ceil(DRIVER_LIMITS.signInPerIp.limit / perDriver); i += 1)
      drivers.push(await driverWithPhone());
    let sent = 0;
    for (const d of drivers)
      for (let i = 0; i < perDriver && sent < DRIVER_LIMITS.signInPerIp.limit; i += 1, sent += 1)
        expect((await signIn(d.deviceId, "0000", "cookie", from)).statusCode).toBe(401);
    const fresh = await driverWithPhone();
    const r = await signIn(fresh.deviceId, PIN, "cookie", from);
    expect(r.statusCode).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    expect((await signIn(fresh.deviceId, PIN, "cookie", freshIp())).statusCode).toBe(201);
  });

  it("hint per phone: past the limit 429, from any address", async () => {
    const d = await driverWithPhone();
    for (let i = 0; i < DRIVER_LIMITS.hintPerDevice.limit; i += 1)
      expect(
        (await call("GET", `/v1/driver/devices/${d.deviceId}`, { ip: freshIp() })).statusCode,
      ).toBe(200);
    const r = await call("GET", `/v1/driver/devices/${d.deviceId}`, { ip: freshIp() });
    expect(r.statusCode).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
  });
});

describe("GH-205 DR19 DR20: the phones", () => {
  it("removing the phone ends its sessions, both transports (401 on the next call); replay 204; the phone is unknown after", async () => {
    const d = await driverWithPhone();
    const cookie = cookieOf(await signIn(d.deviceId));
    const token = (await signIn(d.deviceId, PIN, "bearer")).json().session_token as string;
    expect((await call("DELETE", `/v1/devices/${d.device}`, { cookie })).statusCode).toBe(204);
    expect((await call("GET", "/v1/driver/session", { cookie })).statusCode).toBe(401);
    expect((await call("GET", "/v1/driver/session", { bearer: token })).statusCode).toBe(401);
    const log = await staff("logistics");
    expect(
      (await call("DELETE", `/v1/devices/${d.device}`, { cookie: log.cookie })).statusCode,
    ).toBe(204);
    expect((await signIn(d.deviceId)).statusCode).toBe(404);
  });

  it("LIV-01 A1b the bearer session lives 12 h, used or not (fixed), then 401", async () => {
    const d = await driverWithPhone();
    const token = (await signIn(d.deviceId, PIN, "bearer")).json().session_token as string;
    const key = sessionKeyOf(token);
    const max = PROVISIONAL.driverSessionHours * 3_600_000;
    const atStart = await redis.pttl(key);
    expect(atStart).toBeGreaterThan(max - 60_000);
    expect(atStart).toBeLessThanOrEqual(max);
    // Nearly over: a request is accepted and does not make it longer.
    await redis.pexpire(key, 60_000);
    expect((await call("GET", "/v1/driver/session", { bearer: token })).statusCode).toBe(200);
    expect(await redis.pttl(key)).toBeLessThanOrEqual(60_000);
    await redis.pexpire(key, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await call("GET", "/v1/driver/session", { bearer: token })).statusCode).toBe(401);
  });

  it("LIV-01 A1b a phone removed by Logistique then enrolled again: the token from before stays 401, though nothing used it in between", async () => {
    const d = await driverWithPhone();
    const token = (await signIn(d.deviceId, PIN, "bearer")).json().session_token as string;
    const log = await staff("logistics");
    expect(
      (await call("DELETE", `/v1/devices/${d.device}`, { cookie: log.cookie })).statusCode,
    ).toBe(204);
    // The same phone comes back (core.driver_register_device inserts a new row with the same hash).
    await q(
      `insert into core.driver_devices (driver_id, device_hash, pin_hash)
       select driver_id, device_hash, pin_hash from core.driver_devices where id = $1`,
      [d.device],
    );
    const again = (await signIn(d.deviceId, PIN, "bearer")).json().session_token as string;
    expect((await call("GET", "/v1/driver/session", { bearer: token })).statusCode).toBe(401);
    expect((await call("GET", "/v1/driver/session", { bearer: again })).statusCode).toBe(200);
  });

  it("list: a driver their own, Logistique and Admin all; newest first with a cursor", async () => {
    const a = await driverWithPhone();
    const b = await driverWithPhone();
    const aCookie = cookieOf(await signIn(a.deviceId));
    const own = await call("GET", "/v1/devices", { cookie: aCookie });
    expect(own.statusCode).toBe(200);
    expect(own.json().items).toEqual([
      {
        id: a.device,
        driver_id: a.driverId,
        label: "Samsung A14",
        enrolled_at: expect.any(String),
        last_seen_at: expect.any(String),
      },
    ]);
    expect(JSON.stringify(own.json())).not.toContain(a.deviceId);
    for (const role of ["logistics", "admin"]) {
      const s = await staff(role);
      const all = await call("GET", "/v1/devices?limit=100", { cookie: s.cookie });
      const ids = (all.json().items as { id: string }[]).map((i) => i.id);
      expect(ids).toEqual(expect.arrayContaining([a.device, b.device]));
      const first = await call("GET", "/v1/devices?limit=1", { cookie: s.cookie });
      const next = await call(
        "GET",
        `/v1/devices?limit=1&cursor=${first.json().next_cursor as string}`,
        { cookie: s.cookie },
      );
      expect(next.json().items[0].id).not.toBe(first.json().items[0].id);
      expect(
        (await call("GET", "/v1/devices?cursor=bm9wZQ", { cookie: s.cookie })).statusCode,
      ).toBe(400);
    }
  });

  it("DR19 DR20: every role outside the routes' x-roles gets 403 on the list, the removal (nothing written) and the driver session", async () => {
    const d = await driverWithPhone();
    for (const role of OTHER_ROLES) {
      const s = await staff(role);
      expect([role, (await call("GET", "/v1/devices", { cookie: s.cookie })).statusCode]).toEqual([
        role,
        403,
      ]);
      expect([
        role,
        (await call("DELETE", `/v1/devices/${d.device}`, { cookie: s.cookie })).statusCode,
      ]).toEqual([role, 403]);
      expect([
        role,
        (await call("GET", "/v1/driver/session", { cookie: s.cookie })).statusCode,
      ]).toEqual([role, 403]);
    }
    expect(
      (await q("select removed_at from core.driver_devices where id = $1", [d.device])).rows[0]
        .removed_at,
    ).toBeNull();
    for (const role of ["logistics", "admin"])
      expect(
        (await call("GET", "/v1/driver/session", { cookie: (await staff(role)).cookie }))
          .statusCode,
      ).toBe(403);
  });

  it("a driver cannot remove another driver's phone (404, nothing written), even once it is removed", async () => {
    const a = await driverWithPhone();
    const b = await driverWithPhone();
    const aCookie = cookieOf(await signIn(a.deviceId));
    expect((await call("DELETE", `/v1/devices/${b.device}`, { cookie: aCookie })).statusCode).toBe(
      404,
    );
    expect(
      (await q("select removed_at from core.driver_devices where id = $1", [b.device])).rows[0]
        .removed_at,
    ).toBeNull();
    await q("update core.driver_devices set removed_at = now() where id = $1", [b.device]);
    expect((await call("DELETE", `/v1/devices/${b.device}`, { cookie: aCookie })).statusCode).toBe(
      404,
    );
  });

  it("a driver session with no phone is refused (401)", async () => {
    // a driver session that was not made by the phone sign-in (no phone bound): refused and ended
    const d = await driverWithPhone();
    const from = (
      await q(
        "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
        [d.driverId],
      )
    ).rows[0].v as string;
    const bare = await new SessionStore(redis).create(d.driverId, true, from);
    expect((await call("GET", "/v1/driver/session", { cookie: bare })).statusCode).toBe(401);
  });

  it("a session refused for another reason (the account is no longer a driver) does not touch last_seen_at", async () => {
    const d = await driverWithPhone();
    const cookie = cookieOf(await signIn(d.deviceId));
    await q("update core.accounts set role = 'agent' where id = $1", [d.driverId]);
    expect((await call("GET", "/v1/driver/session", { cookie })).statusCode).toBe(401);
    expect(
      (await q("select last_seen_at from core.driver_devices where id = $1", [d.device])).rows[0]
        .last_seen_at,
    ).toBeNull();
  });

  it("last_seen_at is set by a request of the phone's session", async () => {
    const d = await driverWithPhone();
    const cookie = cookieOf(await signIn(d.deviceId));
    await call("GET", "/v1/driver/session", { cookie });
    expect(
      (await q("select last_seen_at from core.driver_devices where id = $1", [d.device])).rows[0]
        .last_seen_at,
    ).toEqual(new Date(clock.now));
  });
});

describe("GH-205: the PIN and the phone's device_id are never logged", () => {
  it("no log line of a sign-in, a wrong PIN, a hint or a removal holds either", async () => {
    const lines: string[] = [];
    const spies = (["log", "error", "warn", "debug", "verbose"] as const).map((level) =>
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      }),
    );
    try {
      const d = await driverWithPhone();
      await call("GET", `/v1/driver/devices/${d.deviceId}`, { ip: freshIp() });
      await signIn(d.deviceId, "9999", "cookie", freshIp());
      const cookie = cookieOf(await signIn(d.deviceId, PIN, "cookie", freshIp()));
      const token = (await signIn(d.deviceId, PIN, "bearer", freshIp())).json()
        .session_token as string;
      await call("GET", "/v1/driver/session", { bearer: token });
      await call("DELETE", `/v1/devices/${d.device}`, { cookie });
      await call("GET", "/v1/driver/session", { bearer: token });
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line).not.toContain(d.deviceId);
        expect(line).not.toContain(token);
        expect(line.toLowerCase()).not.toContain(d.deviceId.slice(0, 8));
        // a trace id is a random UUID and may hold any four digits: look for the PIN as a value, and for the field itself
        for (const pin of [PIN, "9999"])
          expect(line).not.toMatch(new RegExp(`["=:]\\s*"?${pin}\\b`));
        expect(line).not.toMatch(/\bpin\b/i);
      }
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});
