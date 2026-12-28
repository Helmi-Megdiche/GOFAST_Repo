import { CODE_LOCK_MS, CODE_VALIDITY_MS } from "@fastgo/domain";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { Keys } from "../auth/crypto.ts";
import { runSmsOutbox } from "../auth/outbox-worker.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { codeText, SmsSender } from "../auth/sms.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { pgCode } from "../db/retry.ts";
import { enrol } from "../driver/enrol-cli.ts";
import { pinKeyOf } from "../driver/driver.service.ts";
import { driverOptions } from "../driver/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { PROVISIONAL } from "../provisional.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// Slice RA1 (LIV-01, BO-11, DR19, DR20, #189): Logistics creates a driver and opens the registration of their phone; at first launch the
// driver gets an SMS code, enrols the phone and picks the PIN. Fake names, Tunisian-format fake phones.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const PIN = "4821";
const HOUR = 3_600_000;

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let workerDb: Db;
let app: NestFastifyApplication;
let migrator: pg.Client;
// RV-08: the API reads this clock. Ahead of the database's now(), so removed_at and last_seen_at are after enrolled_at.
const clock = { now: Date.now() + HOUR };
const passwords = new Passwords();

class Outbox extends SmsSender {
  sent: { phone: string; text: string }[] = [];
  override async send(phone: string, text: string): Promise<void> {
    this.sent.push({ phone, text });
  }
}
const sms = new Outbox();

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 6);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  migrator = new pg.Client({ connectionString: testDb.url("fastgo_migrator") });
  await migrator.connect();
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
  await workerDb?.close().catch(() => undefined);
  await stopRedis?.();
  await testDb?.stop();
});

const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
type Res = { statusCode: number; headers: Record<string, unknown>; json: () => any; body: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
let ip = 1;
const freshIp = () => `10.1.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (
  method: "GET" | "POST" | "DELETE",
  url: string,
  opts: { body?: unknown; cookie?: string; ip?: string; headers?: Record<string, string> } = {},
): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: opts.ip ?? freshIp(),
    payload: opts.body as object | undefined,
    headers: {
      origin: ORIGIN,
      ...(opts.cookie ? { cookie: `session=${opts.cookie}` } : {}),
      ...opts.headers,
    },
  }) as unknown as Promise<Res>;

let seq = 0;
const phone = () => `+2165${String(3000000 + ++seq)}`;
const deviceId = () => crypto.randomUUID();

type Who = { id: string; cookie: string };
/** A signed-in account of any role, seeded as superuser. */
async function account(role: string): Promise<Who> {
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

const create = (who: Who, name: string, number: string) =>
  call("POST", "/v1/drivers", { cookie: who.cookie, body: { name, phone: number } });
const open = (who: Who, id: string, number: string) =>
  call("POST", `/v1/drivers/${id}/phone-registration`, {
    cookie: who.cookie,
    body: { phone: number },
  });
const read = (who: Who, id: string) => call("GET", `/v1/drivers/${id}`, { cookie: who.cookie });

/** A driver made through the API, with their registration opened. */
async function opened(name = "Sami Trabelsi") {
  const staff = await account("logistics");
  const number = phone();
  const made = await create(staff, name, number);
  expect(made.statusCode, made.body).toBe(201);
  const id = made.json().driver_id as string;
  const r = await open(staff, id, number);
  expect(r.statusCode, r.body).toBe(200);
  return { staff, id, number };
}

const askCode = (number: string, ip?: string, locale?: string) =>
  call("POST", "/v1/driver/registrations/code", {
    body: { phone: number },
    ip,
    ...(locale ? { headers: { "accept-language": locale } } : {}),
  });
async function drain() {
  for (let i = 0; i < 4; i += 1) await runSmsOutbox(workerDb, sms);
}
const codesTo = (number: string) =>
  sms.sent.filter((m) => m.phone === number).map((m) => /\d{6}/.exec(m.text)![0]);
/** Past the resend delay; the send window and a lock are Redis TTLs, so their keys go. */
async function freeCodes() {
  clock.now += 2 * 60_000;
  const keys = [...(await redis.keys("pcs:*")), ...(await redis.keys("pcl:*"))];
  if (keys.length) await redis.del(...keys);
}
/** Asks for a code and reads it from the SMS. */
async function codeFor(number: string): Promise<string> {
  await freeCodes();
  const before = codesTo(number).length;
  const r = await askCode(number);
  expect(r.statusCode, r.body).toBe(202);
  await drain();
  const all = codesTo(number);
  expect(all.length).toBe(before + 1);
  return all.at(-1)!;
}
const wrongOf = (code: string) => (code === "000000" ? "111111" : "000000");
type Reg = { phone: string; code: string; device_id: string; pin: string; platform: string };
const register = (body: Partial<Reg> & { phone: string; code: string }, ip?: string) =>
  call("POST", "/v1/driver/registrations", {
    body: { device_id: deviceId(), pin: PIN, platform: "android", ...body },
    ip,
  });
const signIn = (device: string, pin = PIN) =>
  call("POST", "/v1/driver/sessions", { body: { device_id: device, pin } });
const sessionOf = (res: Res): string => {
  const m = [res.headers["set-cookie"]]
    .flat()
    .join(";")
    .match(/session=([^;]+)/);
  if (!m?.[1]) throw new Error("no session cookie");
  return m[1];
};
const audit = async (action: string, driver: string) =>
  (
    await q(
      `select actor_id, actor_role, entity, entity_id, details from gestion.audit_events
        where action = $1 and (entity_id = $2 or details ->> 'driver_id' = $2) order by id`,
      [action, driver],
    )
  ).rows;
const registration = async (driver: string) =>
  (await q("select * from core.driver_phone_registrations where driver_id = $1", [driver])).rows[0];
const counts = async () =>
  (
    await q(`select (select count(*) from core.accounts) as accounts,
                    (select count(*) from core.driver_phone_registrations) as registrations,
                    (select count(*) from gestion.audit_events) as audit`)
  ).rows[0];
const errorOf = (r: Res) => {
  const e = r.json().error;
  return [r.statusCode, e.code, e.fields?.[0]?.name, e.fields?.[0]?.reason];
};

describe("LIV-01 BO-11: the driver's first launch", () => {
  it("LIV-01 BO-11 DR19: Logistics creates a driver and opens the registration, the driver gets the code, enrols and signs in with the PIN", async () => {
    const staff = await account("logistics");
    const number = phone();
    const made = await create(staff, "  Mohamed Ben Ali  ", number);
    expect(made.statusCode, made.body).toBe(201);
    const id = made.json().driver_id as string;
    expect(made.json()).toEqual({
      driver_id: id,
      name: "Mohamed Ben Ali",
      phone: number,
      on_duty: false,
      last_seen_at: null,
      device_platform: null,
      vehicle_kind: null,
      vehicle: null,
      zones: [],
      licence_until: null,
      insurance_until: null,
      inspection_until: null,
      papers: { licence: "missing", insurance: "missing", inspection: "missing" },
      renewals: [],
      phone_registration_until: null,
      access_closed_at: null,
    });
    const r = await open(staff, id, number);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().phone_registration_until).toBe(
      new Date(clock.now + PROVISIONAL.driverRegistrationHours * HOUR).toISOString(),
    );

    const code = await codeFor(number);
    const device = deviceId();
    const done = await register({ phone: number, code, device_id: device, platform: "ios" });
    expect([done.statusCode, done.json()]).toEqual([
      201,
      { first_name: "Mohamed", locked_until: null },
    ]);
    expect(done.headers["set-cookie"]).toBeUndefined();
    expect(done.body).not.toContain(device);

    const signed = await signIn(device);
    expect(signed.statusCode, signed.body).toBe(201);
    const me = await call("GET", "/v1/driver/session", { cookie: sessionOf(signed) });
    expect([me.statusCode, me.json().driver_id]).toEqual([200, id]);
    const row = (await read(staff, id)).json();
    expect([row.device_platform, row.phone_registration_until]).toEqual(["ios", null]);
    expect(await registration(id)).toBeUndefined();

    expect(await audit("driver.account.created", id)).toEqual([
      {
        actor_id: staff.id,
        actor_role: "logistics",
        entity: "account",
        entity_id: id,
        details: {},
      },
    ]);
    expect(await audit("driver.phone.registrationOpened", id)).toEqual([
      {
        actor_id: staff.id,
        actor_role: "logistics",
        entity: "account",
        entity_id: id,
        details: { driver_id: id, phone_changed: false },
      },
    ]);
    const enrolled = await audit("driver.device.enrolled", id);
    expect(enrolled).toEqual([
      {
        actor_id: null,
        actor_role: null,
        entity: "driver_device",
        entity_id: expect.any(String),
        details: { driver_id: id, via: "sms" },
      },
    ]);
    expect(JSON.stringify(enrolled)).not.toContain(device);
  });

  it("LIV-01: the SMS is in the language of Accept-Language", async () => {
    const d = await opened();
    await freeCodes();
    expect((await askCode(d.number, undefined, "en-GB,en;q=0.9")).statusCode).toBe(202);
    await drain();
    const text = sms.sent.filter((m) => m.phone === d.number).at(-1)!.text;
    expect(text).toBe(codeText("en", /\d{6}/.exec(text)![0], CODE_VALIDITY_MS / 60_000));
  });

  it("LIV-01: the same answer for a phone with no registration, a customer's phone and an open one; no SMS for the first two", async () => {
    const d = await opened();
    const customer = phone();
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Client Test', $1)`,
      [customer],
    );
    const nobody = phone();
    await freeCodes();
    const answers = [];
    for (const n of [nobody, customer, d.number]) {
      const r = await askCode(n);
      answers.push([r.statusCode, Object.keys(r.json()).sort(), r.json()]);
    }
    expect(answers[0]).toEqual(answers[2]);
    expect(answers[1]).toEqual(answers[2]);
    await drain();
    expect([codesTo(nobody).length, codesTo(customer).length, codesTo(d.number).length]).toEqual([
      0, 0, 1,
    ]);
    // The limits are the same for the three too: a second send at once is refused for each.
    for (const n of [nobody, customer, d.number]) expect((await askCode(n)).statusCode).toBe(429);
    // A wrong code answers the same whether or not a registration is open.
    const bodies = [];
    for (const n of [nobody, d.number]) {
      const sent = codesTo(d.number).at(-1)!;
      const r = await register({ phone: n, code: wrongOf(sent) });
      const e = r.json().error;
      bodies.push([r.statusCode, e.code, e.fields]);
    }
    expect(bodies[0]).toEqual(bodies[1]);
    expect(bodies[0]![0]).toBe(422);
  });

  it("LIV-01: a wrong code counts, the number locks (429), the 10th wrong code closes the registration and the right code then fails", async () => {
    const d = await opened();
    let code = await codeFor(d.number);
    const first = await register({ phone: d.number, code: wrongOf(code) });
    expect(errorOf(first)).toEqual([422, "RULE_REFUSED", "code", "wrong"]);
    const left = first.json().error.fields[0].details.attempts_left as number;
    expect(left).toBeGreaterThan(0);
    expect((await registration(d.id)).failed_attempts).toBe(1);
    for (let i = 0; i < left; i += 1) await register({ phone: d.number, code: wrongOf(code) });
    const locked = await register({ phone: d.number, code });
    expect(locked.statusCode).toBe(429);
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
    // A code refused by the lock is not a guess: nothing is counted.
    expect((await registration(d.id)).failed_attempts).toBe(left + 1);

    let count = left + 1;
    while (count < PROVISIONAL.driverRegistrationMaxWrongCodes) {
      code = await codeFor(d.number);
      for (let i = 0; i <= left && count < PROVISIONAL.driverRegistrationMaxWrongCodes; i += 1) {
        const r = await register({ phone: d.number, code: wrongOf(code) });
        expect(errorOf(r)).toEqual([422, "RULE_REFUSED", "code", "wrong"]);
        count += 1;
      }
    }
    expect(await registration(d.id)).toBeUndefined();
    expect((await read(d.staff, d.id)).json().phone_registration_until).toBeNull();
    expect(await audit("driver.phone.registrationClosed", d.id)).toEqual([
      {
        actor_id: null,
        actor_role: null,
        entity: "account",
        entity_id: d.id,
        details: { driver_id: d.id, reason: "tooManyCodes" },
      },
    ]);
    // No SMS leaves any more, and a code of before is refused.
    await freeCodes();
    const before = codesTo(d.number).length;
    await askCode(d.number);
    await drain();
    expect(codesTo(d.number).length).toBe(before);
    expect((await register({ phone: d.number, code })).statusCode).toBe(422);
    expect(
      (await q("select 1 from core.driver_devices where driver_id = $1", [d.id])).rowCount,
    ).toBe(0);
  });

  it("LIV-01: the registration ends after its hours, even with a live code", async () => {
    const d = await opened();
    clock.now += PROVISIONAL.driverRegistrationHours * HOUR - 4 * 60_000;
    const code = await codeFor(d.number);
    clock.now += 3 * 60_000;
    expect((await read(d.staff, d.id)).json().phone_registration_until).toBeNull();
    const r = await register({ phone: d.number, code });
    expect(errorOf(r)).toEqual([422, "RULE_REFUSED", "code", "noCode"]);
    expect(
      (await q("select 1 from core.driver_devices where driver_id = $1", [d.id])).rowCount,
    ).toBe(0);
  });

  it("LIV-01: a code of another purpose is refused, and this code is no phone check", async () => {
    const d = await opened();
    await freeCodes();
    const other = await call("POST", "/v1/phone-checks", {
      body: { phone: d.number, purpose: "order" },
    });
    expect(other.statusCode).toBe(202);
    await drain();
    const orderCode = codesTo(d.number).at(-1)!;
    const r = await register({ phone: d.number, code: orderCode });
    expect([r.statusCode, r.json().error.fields[0].name]).toEqual([422, "code"]);

    const code = await codeFor(d.number);
    const asCheck = await call("POST", "/v1/phone-checks/verify", {
      body: { phone: d.number, purpose: "order", code },
    });
    expect(asCheck.statusCode).toBe(422);
    const own = await call("POST", "/v1/phone-checks/verify", {
      body: { phone: d.number, purpose: "driverRegistration", code },
    });
    expect(own.statusCode).toBe(400);
    expect(
      (
        await call("POST", "/v1/phone-checks", {
          body: { phone: d.number, purpose: "driverRegistration" },
        })
      ).statusCode,
    ).toBe(400);
  });

  it("LIV-01 BO-11: reopening with another number moves the driver's number and kills the old number's code", async () => {
    const d = await opened();
    const oldCode = await codeFor(d.number);
    const next = phone();
    const r = await open(d.staff, d.id, next);
    expect([r.statusCode, r.json().phone]).toEqual([200, next]);
    expect(
      (await audit("driver.phone.registrationOpened", d.id)).map((a) => a.details),
    ).toContainEqual({ driver_id: d.id, phone_changed: true });
    const refused = await register({ phone: d.number, code: oldCode });
    expect(errorOf(refused)).toEqual([422, "RULE_REFUSED", "code", "noCode"]);
    const done = await register({ phone: next, code: await codeFor(next) });
    expect(done.statusCode, done.body).toBe(201);
  });

  it("LIV-01: reopening starts the wrong codes again from zero", async () => {
    const d = await opened();
    const failed = async () =>
      (
        await q(
          "select failed_attempts from core.driver_phone_registrations where driver_id = $1",
          [d.id],
        )
      ).rows[0].failed_attempts;
    const code = await codeFor(d.number);
    await register({ phone: d.number, code: code === "000000" ? "111111" : "000000" });
    expect(await failed()).toBe(1);
    expect((await open(d.staff, d.id, d.number)).statusCode).toBe(200);
    expect(await failed()).toBe(0);
  });

  it("LIV-01 #732: ten wrong codes close the registration; once staff reopen it, the driver enrols the same day", async () => {
    const d = await opened();
    for (let tries = 0; tries < PROVISIONAL.driverRegistrationMaxWrongCodes; tries += 1) {
      const code = await codeFor(d.number);
      await register({ phone: d.number, code: code === "000000" ? "111111" : "000000" });
    }
    expect((await open(d.staff, d.id, d.number)).statusCode).toBe(200);
    // `freeCodes` stands for the quarter of an hour of the lock, so the lock must be no longer.
    for (const lock of await redis.keys("pcl:*"))
      expect(await redis.pttl(lock)).toBeLessThanOrEqual(CODE_LOCK_MS);
    const code = await codeFor(d.number);
    expect((await register({ phone: d.number, code })).statusCode).toBeLessThan(300);
  });

  it("LIV-01: two enrolments at once: exactly one wins", async () => {
    const d = await opened();
    const code = await codeFor(d.number);
    // The code is single use in Redis, so the race is run on the definer itself too.
    const hashes = ["A".repeat(43), "B".repeat(43)];
    const results = await Promise.all(
      hashes.map((hash) =>
        db.withNoActor(async (tx) =>
          tx.execute(
            sql`select core.driver_register_device(${d.number}, ${hash}, 'x', 'android', ${new Date(clock.now).toISOString()}::timestamptz) as id`,
          ),
        ),
      ),
    );
    expect(results.map((r) => (r.rows[0] as { id: string | null }).id).filter(Boolean)).toEqual([
      d.id,
    ]);
    expect(
      (await q("select 1 from core.driver_devices where driver_id = $1", [d.id])).rowCount,
    ).toBe(1);
    const late = await register({ phone: d.number, code });
    expect(errorOf(late)).toEqual([422, "RULE_REFUSED", "code", "noCode"]);
  });

  it("LIV-01 DR20: an active phone refuses reopening; once removed, the same phone enrols again with a new PIN and the old PIN and session are dead", async () => {
    const d = await opened();
    const device = deviceId();
    expect(
      (await register({ phone: d.number, code: await codeFor(d.number), device_id: device }))
        .statusCode,
    ).toBe(201);
    const old = sessionOf(await signIn(device));
    const before = await counts();
    const refused = await open(d.staff, d.id, d.number);
    expect(errorOf(refused)).toEqual([409, "STATE_CONFLICT", "phone", "activePhone"]);
    expect(await counts()).toEqual(before);

    // Wrong PINs leave a count and a lock; the new registration clears them.
    for (let i = 0; i < 5; i += 1) await signIn(device, "0000");
    expect((await signIn(device)).statusCode).toBe(429);
    const pinKey = pinKeyOf(new Keys(SECRET), d.id);
    expect(await redis.exists(pinKey)).toBe(1);

    const id = (
      await q("select id from core.driver_devices where driver_id = $1 and removed_at is null", [
        d.id,
      ])
    ).rows[0].id;
    const admin = await account("admin");
    expect((await call("DELETE", `/v1/devices/${id}`, { cookie: admin.cookie })).statusCode).toBe(
      204,
    );
    expect((await open(d.staff, d.id, d.number)).statusCode).toBe(200);
    const again = await register({
      phone: d.number,
      code: await codeFor(d.number),
      device_id: device,
      pin: "7306",
    });
    expect([again.statusCode, again.json().locked_until]).toEqual([201, null]);
    expect(await redis.exists(pinKey)).toBe(0);
    // At once: neither the driver's lock nor this phone's five tries follow the new PIN.
    expect((await signIn(device, "7306")).statusCode).toBe(201);
    expect((await signIn(device)).statusCode).toBe(401);
    expect((await call("GET", "/v1/driver/session", { cookie: old })).statusCode).toBe(401);
  });

  it("LIV-01: a device_id already on an active phone, or a PIN of another length, does not spend the code", async () => {
    const a = await opened();
    const taken = deviceId();
    expect(
      (await register({ phone: a.number, code: await codeFor(a.number), device_id: taken }))
        .statusCode,
    ).toBe(201);
    const b = await opened();
    const code = await codeFor(b.number);
    const dup = await register({ phone: b.number, code, device_id: taken.toUpperCase() });
    expect(errorOf(dup)).toEqual([422, "RULE_REFUSED", "device_id", "deviceTaken"]);
    for (const pin of ["123", "12345"]) {
      const bad = await register({ phone: b.number, code, pin });
      expect(errorOf(bad)).toEqual([400, "VALIDATION_FAILED", "pin", "invalid"]);
    }
    expect((await register({ phone: b.number, code })).statusCode).toBe(201);
  });

  it("LIV-01: the enrolment is limited per IP", async () => {
    const from = freshIp();
    let last = 0;
    for (let i = 0; i < 31; i += 1)
      last = (await register({ phone: phone(), code: "000000" }, from)).statusCode;
    expect(last).toBe(429);
  });
});

describe("BO-11 DR19: the two staff writes", () => {
  it("BO-11 DR19: phoneTaken on create and on open writes nothing; a blank name is 400; an unknown or closed driver is 404", async () => {
    const d = await opened();
    const customer = phone();
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', 'Client Test', $1)`,
      [customer],
    );
    const before = await counts();
    for (const n of [d.number, customer])
      expect(errorOf(await create(d.staff, "Ali Test", n))).toEqual([
        422,
        "RULE_REFUSED",
        "phone",
        "phoneTaken",
      ]);
    expect(errorOf(await open(d.staff, d.id, customer))).toEqual([
      422,
      "RULE_REFUSED",
      "phone",
      "phoneTaken",
    ]);
    expect(errorOf(await create(d.staff, "   ", phone()))).toEqual([
      400,
      "VALIDATION_FAILED",
      "name",
      "required",
    ]);
    expect((await create(d.staff, "a\u0000b", phone())).statusCode).toBe(400);
    for (const id of [crypto.randomUUID(), d.staff.id]) {
      expect((await open(d.staff, id, phone())).statusCode).toBe(404);
      expect((await read(d.staff, id)).statusCode).toBe(404);
    }
    expect(await counts()).toEqual(before);
    expect((await read(d.staff, d.id)).json().phone).toBe(d.number);
  });

  it("BO-11 (RV-23): a driver account with no phone is not listed; opening a registration gives it one", async () => {
    const staff = await account("admin");
    const bare = await account("driver");
    expect((await read(staff, bare.id)).statusCode).toBe(404);
    const number = phone();
    const r = await open(staff, bare.id, number);
    expect([r.statusCode, r.json().phone]).toEqual([200, number]);
    expect((await audit("driver.phone.registrationOpened", bare.id))[0]!.details).toEqual({
      driver_id: bare.id,
      phone_changed: true,
    });
  });

  it("BO-11 DR19: twice the same create at once: one driver, one phoneTaken", async () => {
    const staff = await account("admin");
    const number = phone();
    const r = await Promise.all([
      create(staff, "Ali Test", number),
      create(staff, "Ali Test", number),
    ]);
    expect(r.map((x) => x.statusCode).sort()).toEqual([201, 422]);
  });

  it("BO-11 DR19: 20 calls of the two writes together by one person in a rolling hour, then 429; another person still can", async () => {
    const staff = await account("logistics");
    const number = phone();
    const id = (await create(staff, "Ali Test", number)).json().driver_id as string;
    for (let i = 1; i < PROVISIONAL.driverStaffWrites.limit; i += 1)
      expect((await open(staff, id, number)).statusCode).toBe(200);
    const before = await counts();
    for (const r of [await open(staff, id, number), await create(staff, "Ali Test", phone())]) {
      expect(r.statusCode).toBe(429);
      expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    }
    expect(await counts()).toEqual(before);
    expect((await open(await account("logistics"), id, number)).statusCode).toBe(200);
    clock.now += HOUR + 1000;
    expect((await open(staff, id, number)).statusCode).toBe(200);
  });

  async function enrolledDriver(): Promise<Who> {
    const d = await opened();
    const device = deviceId();
    await register({ phone: d.number, code: await codeFor(d.number), device_id: device });
    return { id: d.id, cookie: sessionOf(await signIn(device)) };
  }
  const ROLES = [
    "individual",
    "merchant",
    "agent",
    "operations",
    "logistics",
    "customer_service",
    "accountant",
    "management",
    "admin",
    "cashier",
    "hr",
    "driver",
  ];
  it("DR19 DR20: every role and no session on the four routes and on the devices list", async () => {
    const d = await opened();
    for (const role of ROLES) {
      // A driver's session lives only with an enrolled phone.
      const who = role === "driver" ? await enrolledDriver() : await account(role);
      const readers = ["management", "operations", "logistics", "admin"].includes(role);
      const writers = ["logistics", "admin"].includes(role);
      const got = [
        (await call("GET", "/v1/drivers", { cookie: who.cookie })).statusCode,
        (await read(who, d.id)).statusCode,
        (await create(who, "Ali Test", phone())).statusCode,
        (await open(who, d.id, d.number)).statusCode,
      ];
      expect(got, role).toEqual([
        readers ? 200 : 403,
        readers ? 200 : 403,
        writers ? 201 : 403,
        writers ? 200 : 403,
      ]);
    }
    for (const r of [
      await call("GET", "/v1/drivers"),
      await call("GET", `/v1/drivers/${d.id}`),
      await call("POST", "/v1/drivers", { body: { name: "Ali", phone: phone() } }),
      await call("POST", `/v1/drivers/${d.id}/phone-registration`, { body: { phone: d.number } }),
    ])
      expect(r.statusCode).toBe(401);
  });

  it("DR19: the database reads the stored role, not the session's (a demoted or disabled staff member)", async () => {
    const d = await opened();
    const demoted = await account("logistics");
    await q("update core.accounts set role = 'agent' where id = $1", [demoted.id]);
    const disabled = await account("admin");
    await q("update core.accounts set status = 'closed', closed_at = now() where id = $1", [
      disabled.id,
    ]);
    expect((await create(demoted, "Ali Test", phone())).statusCode).toBe(403);
    expect((await create(disabled, "Ali Test", phone())).statusCode).toBe(401);
    const at = new Date(clock.now).toISOString();
    const before = await counts();
    for (const userId of [demoted.id, disabled.id]) {
      for (const work of [
        sql`select core.create_driver('Ali Test', ${phone()})`,
        sql`select core.open_driver_registration(${d.id}::uuid, ${d.number}, ${at}::timestamptz, ${at}::timestamptz + interval '1 hour')`,
        sql`select * from core.driver_list_rows(null, null, null, 10, ${at}::timestamptz, 30, false)`,
      ]) {
        // The session says logistics; the stored account says otherwise.
        const error = await db
          .withActor({ userId, accountId: userId, role: "logistics" }, (tx) => tx.execute(work))
          .then(
            () => undefined,
            (e: unknown) => e,
          );
        expect(pgCode(error)).toBe("42501");
      }
    }
    expect(await counts()).toEqual(before);
  });

  it("BO-11: the definers of 0106 are executable by the app only, never by the worker, the read-only login or PUBLIC", async () => {
    const rows = (
      await q(
        `select p.proname, has_function_privilege('fastgo_app', p.oid, 'execute') as app,
                has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
                has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro,
                coalesce((select bool_or(a.grantee = 0) from aclexplode(p.proacl) a), false) as public_grant
           from pg_proc p where p.pronamespace = 'core'::regnamespace
            and p.proname in ('create_driver', 'open_driver_registration', 'driver_list_rows', 'driver_registration_open',
                              'driver_registration_wrong_code', 'driver_register_device', 'driver_staff_actor')
          order by 1`,
      )
    ).rows;
    expect(rows).toHaveLength(7);
    for (const r of rows)
      expect(r, r.proname).toMatchObject({
        app: r.proname !== "driver_staff_actor",
        worker: false,
        ro: false,
        public_grant: false,
      });
  });

  it("LIV-01: the staging command still refuses without its switch", async () => {
    await expect(
      enrol(
        migrator,
        new Keys(SECRET),
        passwords,
        { name: "Ali Test", phone: phone(), label: undefined },
        PIN,
      ),
    ).rejects.toThrow(/staging only/);
  });
});

describe("BO-11 DR19: the drivers list", () => {
  it("BO-11 DR19: pages by name then id; the papers are judged on today in Africa/Tunis; Dir and Ops see the platform and last seen", async () => {
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where role = 'driver'",
    );
    const staff = await account("admin");
    const make = async (name: string) =>
      (await create(staff, name, phone())).json().driver_id as string;
    const ids = [await make("Bilel B"), await make("Amine A"), await make("Bilel B")];
    const twins = [ids[0]!, ids[2]!].sort();
    const zone = (
      await q(
        `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
           (gen_random_uuid(), 'Alpha', 'ألفا', 'Alpha', 'Tunis',
            ST_Multi(ST_GeomFromText('POLYGON((10 36, 10.1 36, 10.1 36.1, 10 36.1, 10 36))', 4326))::geography, true) returning id`,
      )
    ).rows[0].id as string;
    // 2030-03-10 23:30 UTC is already 11 March in Tunis (UTC+1): the insurance that ends on the 10th is over, the visit of the 11th holds.
    const keep = clock.now;
    clock.now = Date.parse("2030-03-10T23:30:00Z");
    await q(
      `insert into core.vehicles (driver_id, kind, insurance_until, inspection_until, created_at)
       values ($1, 'moto', '2030-03-10', '2030-03-11', '2026-01-01')`,
      [ids[1]],
    );
    await q("insert into core.driver_zones (driver_id, zone_id) values ($1, $2)", [ids[1], zone]);
    await q(
      `insert into core.driver_devices (driver_id, device_hash, pin_hash, enrolled_at, last_seen_at, platform)
       values ($1, $2, 'x', '2026-01-01', '2026-01-02T10:00:00Z', 'android')`,
      [ids[1], "C".repeat(43)],
    );
    const viewer = await account("management");
    const first = await call("GET", "/v1/drivers?limit=2", { cookie: viewer.cookie });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().items.map((i: { driver_id: string }) => i.driver_id)).toEqual([
      ids[1],
      twins[0],
    ]);
    expect(first.json().items[0]).toMatchObject({
      name: "Amine A",
      vehicle_kind: "moto",
      vehicle: { id: expect.any(String), name: null, plate: null },
      zones: [zone],
      insurance_until: "2030-03-10",
      inspection_until: "2030-03-11",
      papers: { licence: "missing", insurance: "expired", inspection: "ok" },
      device_platform: "android",
      last_seen_at: "2026-01-02T10:00:00.000Z",
    });
    const second = await call("GET", `/v1/drivers?limit=2&cursor=${first.json().next_cursor}`, {
      cookie: viewer.cookie,
    });
    expect(second.json().items.map((i: { driver_id: string }) => i.driver_id)).toEqual([twins[1]]);
    expect(second.json().next_cursor).toBeNull();
    const ops = await account("operations");
    const one = await read(ops, ids[1]!);
    expect([one.json().device_platform, one.json().last_seen_at]).toEqual([
      "android",
      "2026-01-02T10:00:00.000Z",
    ]);
    for (const cursor of [
      "nope",
      Buffer.from('["a\\u0000","x"]').toString("base64url"),
      Buffer.from("[1,2]").toString("base64url"),
    ]) {
      const bad = await call("GET", `/v1/drivers?cursor=${cursor}`, { cookie: viewer.cookie });
      expect(errorOf(bad)).toEqual([400, "VALIDATION_FAILED", "cursor", "invalid"]);
    }
    clock.now = keep;
  });

  it("LIV-01 DR20: GET /v1/devices narrows to driver_id for Logistics, and a driver never sees another's", async () => {
    const a = await opened("Aya Test");
    const b = await opened("Badr Test");
    const deviceA = deviceId();
    expect(
      (await register({ phone: a.number, code: await codeFor(a.number), device_id: deviceA }))
        .statusCode,
    ).toBe(201);
    expect((await register({ phone: b.number, code: await codeFor(b.number) })).statusCode).toBe(
      201,
    );
    const listed = async (cookie: string, query: string) => {
      const r = await call("GET", `/v1/devices${query}`, { cookie });
      expect(r.statusCode, r.body).toBe(200);
      return (r.json().items as { driver_id: string }[]).map((i) => i.driver_id);
    };
    expect(await listed(a.staff.cookie, `?driver_id=${b.id}`)).toEqual([b.id]);
    expect(await listed(a.staff.cookie, `?driver_id=${crypto.randomUUID()}`)).toEqual([]);
    const own = sessionOf(await signIn(deviceA));
    expect(await listed(own, `?driver_id=${a.id}`)).toEqual([a.id]);
    expect(await listed(own, `?driver_id=${b.id}`)).toEqual([]);
    expect((await call("GET", "/v1/devices?driver_id=1", { cookie: own })).statusCode).toBe(400);
  });
});
