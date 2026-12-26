import { Logger } from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { Keys, sessionKeyOf } from "../auth/crypto.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { RateLimiter } from "../auth/rate-limit.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { enrol } from "../driver/enrol-cli.ts";
import { driverOptions } from "../driver/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account, asApp } from "./cash-seed.ts";
import { stagingEnrol, startRedis, startTestDb, type TestDb } from "./harness.ts";

// LIV-01, AL20 over HTTP: the driver changes the PIN of their phone, and reads the number to call. The session that asked stays open, every
// other one ends, and the wrong PINs count with the sign-in's.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const PIN = "4821";
const NEW_PIN = "7305";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let app: NestFastifyApplication;
let migrator: pg.Client;
// RV-08: the API reads this clock. Ahead of the database's now(), as the phones are enrolled with the database's.
const clock = { now: Date.now() + 3_600_000 };
const passwords = new Passwords();

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 6);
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
type Auth = { cookie?: string; bearer?: string };
let ip = 1;
/** Each call from its own address: the per-IP limits are shared. */
const freshIp = () => `10.1.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (
  method: "GET" | "POST" | "PUT",
  url: string,
  who: Auth = {},
  body?: unknown,
): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: freshIp(),
    payload: body as object | undefined,
    headers: {
      origin: ORIGIN,
      ...(who.cookie ? { cookie: `session=${who.cookie}` } : {}),
      ...(who.bearer ? { authorization: `Bearer ${who.bearer}` } : {}),
    },
  }) as unknown as Promise<Res>;

let seq = 0;
async function driverWithPhone() {
  seq += 1;
  const done = await enrol(
    migrator,
    new Keys(SECRET),
    passwords,
    { name: "Sami Trabelsi", phone: `+2165${String(3000000 + seq)}`, label: "Samsung A14" },
    PIN,
  );
  const device = (
    await q("select id from core.driver_devices where driver_id = $1 and removed_at is null", [
      done.driverId,
    ])
  ).rows[0].id as string;
  return { ...done, device };
}
type Driver = Awaited<ReturnType<typeof driverWithPhone>>;

const signIn = (d: Driver, pin = PIN, transport: "cookie" | "bearer" = "bearer") =>
  call("POST", "/v1/driver/sessions", {}, { device_id: d.deviceId, pin, transport });
async function session(d: Driver, transport: "cookie" | "bearer" = "bearer"): Promise<Auth> {
  const r = await signIn(d, PIN, transport);
  expect(r.statusCode, r.body).toBe(201);
  if (transport === "bearer") return { bearer: r.json().session_token as string };
  const m = String([r.headers["set-cookie"]].flat()[0]).match(/session=([^;]+)/);
  return { cookie: m![1]! };
}
const change = (who: Auth, current = PIN, next = NEW_PIN) =>
  call("PUT", "/v1/driver/pin", who, { current_pin: current, new_pin: next });
const me = (who: Auth) => call("GET", "/v1/driver/session", who);
const refusal = (r: Res) => [
  r.statusCode,
  r.json().error.code,
  (r.json().error.fields as { name: string; reason: string }[]).map((f) => `${f.name}:${f.reason}`),
];
const deviceRow = async (d: Driver) =>
  (
    await q(
      `select d.pin_hash, d.pin_changed_at, extract(epoch from a.sessions_valid_from)::text as valid_from
         from core.driver_devices d join core.accounts a on a.id = d.driver_id where d.id = $1`,
      [d.device],
    )
  ).rows[0] as { pin_hash: string; pin_changed_at: Date | null; valid_from: string };
const audit = async (d: Driver) =>
  (
    await q(
      "select * from gestion.audit_events where action = 'driver.pin.changed' and entity_id = $1",
      [d.device],
    )
  ).rows;

describe("LIV-01: PUT /v1/driver/pin changes the PIN", () => {
  it.each(["cookie", "bearer"] as const)(
    "%s: 204; the old PIN is refused, the new one signs in; this session stays, the others end",
    async (transport) => {
      const d = await driverWithPhone();
      const other = await session(d);
      const own = await session(d, transport);
      expect((await me(own)).json().pin_changed_at).toBeNull();
      const token = own.cookie ?? own.bearer!;
      const ttl = await redis.pttl(sessionKeyOf(token));

      const r = await change(own);
      expect([r.statusCode, r.body]).toEqual([204, ""]);

      const after = await me(own);
      expect([after.statusCode, after.json().pin_changed_at]).toEqual([
        200,
        new Date(clock.now).toISOString(),
      ]);
      const left = await redis.pttl(sessionKeyOf(token));
      expect(left > 0 && left <= ttl).toBe(true);
      expect((await me(other)).statusCode).toBe(401);
      expect((await signIn(d, PIN)).statusCode).toBe(401);
      expect((await signIn(d, NEW_PIN)).statusCode).toBe(201);

      // a second change from the same session follows as well
      expect((await change(own, NEW_PIN, "1597")).statusCode).toBe(204);
      expect((await me(own)).statusCode).toBe(200);
    },
  );

  it("writes one audit line a change, with the driver and no PIN or hash", async () => {
    const d = await driverWithPhone();
    await change(await session(d));
    const [row, ...more] = await audit(d);
    expect(more).toEqual([]);
    expect(row).toMatchObject({
      actor_id: d.driverId,
      actor_role: "driver",
      entity: "driver_device",
      details: { driver_id: d.driverId },
    });
    const line = JSON.stringify(row);
    for (const secret of [(await deviceRow(d)).pin_hash, "argon2"])
      expect(line).not.toContain(secret);
    for (const pin of [PIN, NEW_PIN]) expect(line).not.toMatch(new RegExp(`[":]\\s*"?${pin}\\b`));
  });

  it("opens the driver's account to the writer role for the change alone", async () => {
    const d = await driverWithPhone();
    const c = new pg.Client({ connectionString: testDb.url("postgres") });
    await c.connect();
    try {
      await c.query("begin");
      await c.query("set local role fastgo_driver_writer");
      await c.query(
        "select set_config('app.user_id', $1, true), set_config('app.role', 'driver', true)",
        [d.driverId],
      );
      const at = new Date(clock.now).toISOString();
      await c.query(
        "select * from core.change_driver_pin($1, (select pin_hash from core.driver_devices where id = $1), 'x', $2)",
        [d.device, at],
      );
      // closed again in the same transaction
      await expect(
        c.query("update core.accounts set sessions_valid_from = now() where id = $1", [d.driverId]),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await c.query("rollback").catch(() => undefined);
      await c.end();
    }
  });

  it("leaves another driver's phone and session as they were", async () => {
    const d = await driverWithPhone();
    const stranger = await driverWithPhone();
    const theirs = await session(stranger);
    const before = await deviceRow(stranger);
    expect((await change(await session(d))).statusCode).toBe(204);
    expect(await deviceRow(stranger)).toEqual(before);
    expect((await me(theirs)).statusCode).toBe(200);
  });
});

describe("LIV-01: the refusals of a PIN change", () => {
  it("a wrong current PIN, of any length: 422, nothing changes, the session stays", async () => {
    const d = await driverWithPhone();
    const own = await session(d);
    const before = await deviceRow(d);
    for (const wrong of ["0000", "123"])
      expect(refusal(await change(own, wrong))).toEqual([
        422,
        "RULE_REFUSED",
        ["current_pin:wrong"],
      ]);
    expect(await deviceRow(d)).toEqual(before);
    expect((await me(own)).statusCode).toBe(200);
  });

  it("the same PIN twice 422; a new PIN of another length or not digits 400", async () => {
    const own = await session(await driverWithPhone());
    expect(refusal(await change(own, PIN, PIN))).toEqual([
      422,
      "RULE_REFUSED",
      ["new_pin:unchanged"],
    ]);
    for (const next of ["123", "12345"])
      expect(refusal(await change(own, PIN, next))).toEqual([
        400,
        "VALIDATION_FAILED",
        ["new_pin:invalid"],
      ]);
    const letters = await change(own, PIN, "abcd");
    expect(letters.statusCode).toBe(400);
    expect(letters.body).not.toContain("abcd");
  });

  it("the wrong PINs count with the sign-in's: 2 there and 3 here lock both, even the right PIN", async () => {
    const d = await driverWithPhone();
    const own = await session(d);
    for (let i = 0; i < 2; i += 1) expect((await signIn(d, "0000")).statusCode).toBe(401);
    for (let i = 0; i < 3; i += 1) expect((await change(own, "0000")).statusCode).toBe(422);
    for (const r of [await change(own), await signIn(d)]) {
      expect(r.statusCode).toBe(429);
      expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    }
    expect((await deviceRow(d)).pin_changed_at).toBeNull();
  });

  it("5 wrong here lock the sign-in too", async () => {
    const d = await driverWithPhone();
    const own = await session(d);
    for (let i = 0; i < 5; i += 1) expect((await change(own, "0000")).statusCode).toBe(422);
    for (const r of [await change(own), await signIn(d)]) {
      expect(r.statusCode).toBe(429);
      expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    }
  });

  it("a right PIN clears the count and the limit of this route", async () => {
    const d = await driverWithPhone();
    const own = await session(d);
    for (let i = 0; i < 4; i += 1) expect((await change(own, "0000")).statusCode).toBe(422);
    expect((await change(own)).statusCode).toBe(204);
    for (let i = 0; i < 4; i += 1) expect((await change(own, "0000", PIN)).statusCode).toBe(422);
    expect((await change(own, NEW_PIN, PIN)).statusCode).toBe(204);
  });

  it("two changes at once: one 204, one 409, and the winner's PIN is the one that works", async () => {
    const d = await driverWithPhone();
    const sessions = [await session(d), await session(d)];
    const pins = ["1111", "2222"];
    // Both hash their new PIN after they verified the old one: hold them there until the two have.
    const real = passwords.hash.bind(passwords);
    let waiting = 0;
    let release: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    const spy = vi.spyOn(passwords, "hash").mockImplementation(async (secret) => {
      if (++waiting === 2) release();
      await both;
      return real(secret);
    });
    const answers = await Promise.all(sessions.map((s, i) => change(s, PIN, pins[i]!)));
    spy.mockRestore();
    expect(answers.map((r) => r.statusCode).sort()).toEqual([204, 409]);
    const won = answers.findIndex((r) => r.statusCode === 204);
    expect(refusal(answers[1 - won]!)).toEqual([409, "STATE_CONFLICT", ["request:busy"]]);
    expect((await me(sessions[won]!)).statusCode).toBe(200);
    expect((await me(sessions[1 - won]!)).statusCode).toBe(401);
    expect((await signIn(d, pins[won]!)).statusCode).toBe(201);
    expect((await signIn(d, pins[1 - won]!)).statusCode).toBe(401);
    expect(await audit(d)).toHaveLength(1);
  });

  it.each([
    ["Redis fails", 500, () => Promise.reject(new Error("redis down"))],
    ["the session is gone", 401, () => Promise.resolve(false)],
  ])("%s when the session is told: %i, and nothing is written", async (_name, status, answer) => {
    const d = await driverWithPhone();
    const own = await session(d);
    const other = await session(d);
    const before = await deviceRow(d);
    const spy = vi.spyOn(SessionStore.prototype, "expectNext").mockImplementationOnce(answer);
    const r = await change(own);
    spy.mockRestore();
    expect(r.statusCode).toBe(status);
    expect(await deviceRow(d)).toEqual(before);
    expect(await audit(d)).toEqual([]);
    for (const s of [own, other]) expect((await me(s)).statusCode).toBe(200);
    expect((await signIn(d)).statusCode).toBe(201);
  });

  it("still 204 when ending the other sessions fails: the database refuses them", async () => {
    const d = await driverWithPhone();
    const own = await session(d);
    const other = await session(d);
    const spy = vi
      .spyOn(SessionStore.prototype, "end")
      .mockRejectedValueOnce(new Error("redis down"));
    expect((await change(own)).statusCode).toBe(204);
    spy.mockRestore();
    expect((await me(other)).statusCode).toBe(401);
    expect((await me(own)).statusCode).toBe(200);
  });

  it("a sign-in with the new PIN right after the commit keeps its session", async () => {
    const d = await driverWithPhone();
    const own = await session(d);
    const other = await session(d);
    // The limiter's reset is the first step after the commit: whatever lists the sessions from there on finds the late one.
    const real = RateLimiter.prototype.reset;
    let late: Auth | undefined;
    const spy = vi.spyOn(RateLimiter.prototype, "reset").mockImplementation(async function (
      this: RateLimiter,
      key: string,
    ) {
      if (key.startsWith("rl:driver-pin-change:") && !late)
        late = { bearer: (await signIn(d, NEW_PIN)).json().session_token as string };
      return real.call(this, key);
    });
    expect((await change(own)).statusCode).toBe(204);
    spy.mockRestore();
    expect((await me(late!)).statusCode).toBe(200);
    expect((await me(other)).statusCode).toBe(401);
  });

  it("no session 401, a removed phone 401, any other role 403", async () => {
    expect((await change({})).statusCode).toBe(401);
    const d = await driverWithPhone();
    const own = await session(d);
    for (const role of ["individual", "agent", "operations", "logistics", "admin", "management"]) {
      const id = await account(testDb, role);
      const from = (
        await q(
          "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
          [id],
        )
      ).rows[0].v as string;
      const cookie = await new SessionStore(redis).create(id, role !== "individual", from);
      expect((await change({ cookie })).statusCode, role).toBe(403);
    }
    await q("update core.driver_devices set removed_at = now() where id = $1", [d.device]);
    expect((await change(own)).statusCode).toBe(401);
  });

  it("no log line holds a PIN or its hash", async () => {
    const lines: string[] = [];
    const spies = (["log", "error", "warn", "debug", "verbose"] as const).map((level) =>
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      }),
    );
    try {
      const own = await session(await driverWithPhone());
      await change(own, "9999");
      await change(own, PIN, "123456");
      vi.spyOn(SessionStore.prototype, "expectNext").mockRejectedValueOnce(new Error("redis down"));
      await change(own);
      await change(own);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        // Ids may hold four digits in a row by chance.
        const said = line.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, "<id>");
        for (const pin of [PIN, NEW_PIN, "9999", "123456"])
          expect(said).not.toMatch(new RegExp(`\\b${pin}\\b`));
        expect(said).not.toContain("$argon2");
      }
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});

describe("AL20: the number a driver calls", () => {
  it("is null until asked and approved, then in the session and in the sign-in answer", async () => {
    const d = await driverWithPhone();
    const first = await signIn(d);
    expect([first.json().manager_phone, first.json().pin_changed_at]).toEqual([null, null]);
    const own: Auth = { bearer: first.json().session_token as string };
    expect((await me(own)).json().manager_phone).toBeNull();

    const admin = await account(testDb, "admin");
    const management = await account(testDb, "management");
    const ask = (value: number) =>
      asApp(
        testDb,
        { user: admin, role: "admin" },
        "select gestion.request_setting_change('driver_manager_phone', null, $1, null, now()) as id",
        [value],
      );
    await expect(ask(21700000000)).rejects.toMatchObject({ code: "22023" });
    const [asked] = await ask(21671234567);
    await asApp(
      testDb,
      { user: management, role: "management" },
      "select gestion.approve_setting_change($1, now())",
      [asked!.id],
    );
    expect((await me(own)).json().manager_phone).toBe("+21671234567");
    expect((await signIn(d)).json().manager_phone).toBe("+21671234567");
  });
});
