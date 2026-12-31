import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { Keys } from "../auth/crypto.ts";
import { runSmsOutbox } from "../auth/outbox-worker.ts";
import { Passwords } from "../auth/password.ts";
import { PhoneChecks, type Purpose } from "../auth/phone-check.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { SmsSender } from "../auth/sms.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { meOptions } from "../me/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { nextCodeMinute, startRedis, startTestDb, type TestDb } from "./harness.ts";

// SEC4 (R101, R103, R105, ESP-02): the limits of the password sign-in, what an unproved e-mail does, the rule of a new password, and the
// check that closes an account. Fake names, Tunisian-format fake phones, example.tn e-mails.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const PASSWORD = "correct horse battery";
const WRONG = "wrong horse battery";

class CaptureSms extends SmsSender {
  sent: { phone: string; text: string }[] = [];
  override async send(phone: string, text: string): Promise<void> {
    this.sent.push({ phone, text });
  }
  codeFor(phone: string): string {
    const m = [...this.sent]
      .reverse()
      .find((s) => s.phone === phone)
      ?.text.match(/\d{6}/);
    if (!m) throw new Error("no code sent");
    return m[0];
  }
}

/** Counts the hashes worked out, a real one and a dummy one alike. */
class CountingPasswords extends Passwords {
  checks = 0;
  override verify(stored: string, password: string): Promise<boolean> {
    this.checks += 1;
    return super.verify(stored, password);
  }
}

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let app: NestFastifyApplication;
let passwordHash: string;
let checks: PhoneChecks;
const sms = new CaptureSms();
const passwords = new CountingPasswords();

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 6);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  await passwords.ready();
  passwordHash = await passwords.hash(PASSWORD);
  checks = new PhoneChecks(redis, new Keys(SECRET));
  const deps = {
    db: appDb,
    redis,
    authSecret: SECRET,
    totpKey: Buffer.alloc(32, 3),
    passwords,
  };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, meOptions(deps));
  app = await createApp(
    { trustProxy: false },
    { ...auth, controllers: merged.controllers, providers: merged.providers },
  );
}, 240_000);

afterAll(async () => {
  await app?.close();
  redis?.disconnect();
  await appDb?.close().catch(() => undefined);
  await workerDb?.close().catch(() => undefined);
  await stopRedis?.();
  await testDb?.stop();
});

const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
type Res = { statusCode: number; headers: Record<string, unknown>; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
let ipSeq = 0;
const freshIp = () => {
  ipSeq += 1;
  return `10.44.${Math.floor(ipSeq / 250)}.${ipSeq % 250}`;
};
const call = (
  method: "POST" | "GET" | "DELETE",
  url: string,
  opts: { body?: unknown; cookie?: string; ip?: string } = {},
): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: opts.ip ?? freshIp(),
    payload: opts.body as object | undefined,
    headers: { origin: ORIGIN, ...(opts.cookie ? { cookie: `session=${opts.cookie}` } : {}) },
  }) as unknown as Promise<Res>;

let seq = 0;
const nextPhone = () => `+2162${String(6000000 + (seq += 1))}`;
const nextEmail = (tag = "p") => `${tag}-${(seq += 1)}@example.tn`;

async function sessionFor(id: string): Promise<string> {
  const from = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return new SessionStore(redis).create(id, false, from);
}

type Who = { id: string; cookie: string; phone: string; email: string };
/** A private customer with a proved e-mail and a password, unless said otherwise. */
async function person(
  o: { email?: string; proved?: boolean; password?: boolean; staff?: boolean } = {},
): Promise<Who> {
  const phone = nextPhone();
  const email = o.email ?? nextEmail();
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at, email, email_verified_at, password_hash)
       values ($1, $2, 'Client Test', $3, now(), $4, $5, $6) returning id`,
      [
        o.staff ? "staff" : "customer",
        o.staff ? "agent" : "individual",
        phone,
        email,
        o.proved === false ? null : new Date(),
        o.password === false ? null : passwordHash,
      ],
    )
  ).rows[0].id as string;
  return { id, phone, email, cookie: await sessionFor(id) };
}
const accountRow = async (id: string) =>
  (await q("select * from core.accounts where id = $1", [id])).rows[0];

/** One after the other: the test's own connection runs one query at a time. */
const accountRows = async (ids: string[]) => {
  const out = [];
  for (const id of ids) out.push(await accountRow(id));
  return out;
};

const signIn = (identifier: string, password = PASSWORD, ip?: string) =>
  call("POST", "/v1/sessions", { body: { identifier, password }, ip });
const wrong = async (identifier: string, times: number, ip?: string) => {
  const out: number[] = [];
  for (let i = 0; i < times; i += 1)
    out.push((await signIn(identifier, WRONG, ip ?? freshIp())).statusCode);
  return out;
};
const times = (n: number, status: number) => Array<number>(n).fill(status);
const wait = (r: Res) => Number(r.headers["retry-after"]);
const fields = (r: Res) => [r.statusCode, r.json().error?.fields];

/** The proof of a phone, as `POST /v1/phone-checks/verify` gives it, without the SMS. */
async function proof(phone: string, purpose: Purpose): Promise<string> {
  await nextCodeMinute(redis);
  expect((await checks.send(phone, purpose, "123456")).ok).toBe(true);
  const r = await checks.verify(phone, purpose, "123456");
  if (!r.ok) throw new Error(r.reason);
  return r.checkId;
}
const reset = async (phone: string, password: string, id?: string) =>
  call("POST", "/v1/password-resets", {
    body: { phone, phone_check_id: id ?? (await proof(phone, "reset")), new_password: password },
  });

describe("SEC4 R101: wrong passwords count on the account", () => {
  it("SEC4 R101 its phone and its e-mail share 5 tries from one address; another address still signs in", async () => {
    const who = await person();
    const ip = freshIp();
    expect(await wrong(who.phone, 3, ip)).toEqual(times(3, 401));
    expect(await wrong(who.email.toUpperCase(), 2, ip)).toEqual(times(2, 401));
    for (const typed of [who.phone, who.email, who.phone.slice(4)]) {
      const refused = await signIn(typed, PASSWORD, ip);
      expect([typed, refused.statusCode]).toEqual([typed, 429]);
      expect(wait(refused)).toBeGreaterThan(14 * 60);
    }
    expect((await signIn(who.email, PASSWORD)).statusCode).toBe(201);
    expect((await signIn(who.phone, PASSWORD, ip)).statusCode).toBe(429);
  });

  it("SEC4 R101 the 15 minutes start at the 5th wrong one, not at the first", async () => {
    const who = await person();
    const ip = freshIp();
    await redis.flushall();
    expect(await wrong(who.phone, 4, ip)).toEqual(times(4, 401));
    const [key] = await redis.keys("rl:login-address:*");
    await redis.pexpire(key!, 60_000);
    expect(await wrong(who.phone, 1, ip)).toEqual([401]);
    expect(wait(await signIn(who.phone, PASSWORD, ip))).toBeGreaterThan(14 * 60);
  });

  it("SEC4 R101 tries sent together cannot pass the 5", async () => {
    const who = await person();
    const ip = freshIp();
    const all = await Promise.all(
      Array.from({ length: 12 }, (_, i) => signIn(i % 2 ? who.phone : who.email, WRONG, ip)),
    );
    expect(all.filter((r) => r.statusCode === 401)).toHaveLength(5);
    expect(all.filter((r) => r.statusCode === 429)).toHaveLength(7);
  });

  it("SEC4 R101 two IPv6 addresses of one /64 are one address; another /64 is not", async () => {
    const who = await person();
    expect(await wrong(who.phone, 3, "2001:db8:44:1::1")).toEqual(times(3, 401));
    expect(await wrong(who.phone, 2, "2001:db8:44:1:ffff::2")).toEqual(times(2, 401));
    expect((await signIn(who.phone, PASSWORD, "2001:db8:44:1::3")).statusCode).toBe(429);
    expect((await signIn(who.phone, PASSWORD, "2001:db8:44:2::1")).statusCode).toBe(201);
  });

  it("SEC4 R101 tries sent together from many addresses cannot pass the 20 of the day", async () => {
    const who = await person();
    const before = passwords.checks;
    const all = await Promise.all(
      Array.from({ length: 30 }, () => signIn(who.phone, WRONG, freshIp())),
    );
    expect(all.filter((r) => r.statusCode === 401)).toHaveLength(20);
    expect(all.filter((r) => r.statusCode === 429)).toHaveLength(10);
    expect(passwords.checks - before).toBe(20);
  });

  it("SEC4 R101 20 wrong ones in a day, from any address, close it for the rest of the day; one address alone cannot", async () => {
    const who = await person();
    const ip = freshIp();
    // the tries the first limit refuses do not count in the day
    expect(await wrong(who.phone, 15, ip)).toEqual([...times(5, 401), ...times(10, 429)]);
    expect(await wrong(who.email, 14)).toEqual(times(14, 401));
    // a right one neither counts nor clears the wrong ones of the day
    expect((await signIn(who.phone)).statusCode).toBe(201);
    expect(await wrong(who.phone, 1)).toEqual([401]);
    for (const typed of [who.phone, who.email]) {
      const closed = await signIn(typed);
      expect(closed.statusCode).toBe(429);
      expect(wait(closed)).toBeGreaterThan(23 * 3600);
      expect(wait(closed)).toBeLessThanOrEqual(24 * 3600);
    }
    // an open session is not concerned
    expect((await call("GET", "/v1/me", { cookie: who.cookie })).statusCode).toBe(200);
  });

  it("SEC4 R101 R102 a password reset by SMS code clears both counts, from every address", async () => {
    const who = await person();
    const ip = freshIp();
    await wrong(who.phone, 5, ip);
    await wrong(who.phone, 15);
    expect((await signIn(who.phone)).statusCode).toBe(429);
    const fresh = "another long passphrase";
    expect((await reset(who.phone, fresh)).statusCode).toBe(204);
    expect((await signIn(who.phone, fresh, ip)).statusCode).toBe(201);
    expect((await signIn(who.email, fresh)).statusCode).toBe(201);
  });

  it("SEC4 R101 an identifier with no account answers the same all along: status, body, wait and work", async () => {
    const known = await person();
    const typedOnly = await person({ proved: false });
    const noPassword = await person({ password: false });
    const staff = await person({ staff: true });
    const run = async (identifier: string) => {
      const ip = freshIp();
      const seen: unknown[] = [];
      const one = async (from: string) => {
        const before = passwords.checks;
        const r = await signIn(identifier, WRONG, from);
        const { trace_id, ...error } = r.json().error;
        expect(typeof trace_id).toBe("string");
        seen.push([
          r.statusCode,
          error,
          Math.ceil(wait(r) / 60) || null,
          passwords.checks - before,
        ]);
      };
      for (let i = 0; i < 6; i += 1) await one(ip);
      for (let i = 0; i < 16; i += 1) await one(freshIp());
      return seen;
    };
    const expected = await run(nextPhone());
    expect(expected.map((s) => (s as unknown[])[0])).toEqual([
      ...times(5, 401),
      429,
      ...times(15, 401),
      429,
    ]);
    for (const identifier of [
      nextEmail("nobody"),
      "not a phone",
      known.phone,
      typedOnly.email,
      noPassword.phone,
      staff.email,
    ])
      expect([identifier, await run(identifier)]).toEqual([identifier, expected]);
    expect((await run(known.email))[0]).toEqual([429, ...(expected.at(-1) as unknown[]).slice(1)]);
  });

  it("SEC4 T60 tries on the customer route do not touch the limits of the back-office sign-in", async () => {
    const staff = await person({ staff: true });
    await wrong(staff.email, 21);
    expect((await signIn(staff.email)).statusCode).toBe(429);
    const r = await call("POST", "/v1/staff/sessions", {
      body: { identifier: staff.email, password: PASSWORD, code: "000000" },
    });
    expect(r.statusCode).toBe(401);
  });

  it("SEC4 R101 the audit says once that a day is closed, with no name", async () => {
    const who = await person();
    await wrong(who.phone, 20);
    const count = async () =>
      (
        await q(
          "select count(*)::int as n from gestion.audit_events where action = 'signin.limited' and details = '{\"scope\":\"day\"}' and entity_id is null and actor_id is null",
        )
      ).rows[0].n as number;
    const before = await count();
    for (let i = 0; i < 3; i += 1) await signIn(who.phone);
    expect(await count()).toBe(before + 1);
  });
});

describe("SEC4 R101 R103: an e-mail counts once it is proved", () => {
  it("SEC4 R101 a typed e-mail signs nobody in; the same one proved does; a staff one is always held", async () => {
    const who = await person({ proved: false });
    expect(fields(await signIn(who.email))).toEqual([
      401,
      [{ name: "identifier", reason: "invalidCredentials" }],
    ]);
    expect((await signIn(who.phone)).statusCode).toBe(201);
    await q("update core.accounts set email_verified_at = now() where id = $1", [who.id]);
    expect((await signIn(who.email.toUpperCase())).statusCode).toBe(201);
  });

  it("SEC4 R101 two accounts may type one e-mail; two cannot have it proved, nor a staff account and another", async () => {
    const email = nextEmail("shared");
    const first = await person({ email, proved: false });
    const second = await person({ email: email.toUpperCase(), proved: false });
    const third = await person({ email });
    for (const id of [first.id, second.id])
      await expect(
        q("update core.accounts set email_verified_at = now() where id = $1", [id]),
      ).rejects.toMatchObject({ constraint: "accounts_email_key" });
    await expect(person({ email, staff: true, proved: false })).rejects.toMatchObject({
      constraint: "accounts_email_key",
    });
    // the sign-in goes to the one that proved it
    const r = await signIn(email);
    expect([r.statusCode, r.json().account_id]).toEqual([201, third.id]);
  });

  it("SEC4 R101 a sign-up answers the same for a free, a typed, a proved and a staff e-mail, and takes nothing from the holder", async () => {
    const holders = [
      await person({ proved: false }),
      await person(),
      await person({ staff: true, proved: false }),
    ];
    const before = await accountRows(holders.map((h) => h.id));
    for (const kind of ["customer", "merchant"])
      for (const email of [nextEmail("free"), ...holders.map((h) => h.email)]) {
        const phone = nextPhone();
        const r = await call("POST", "/v1/accounts", {
          body: {
            kind,
            name: "Client Test",
            phone,
            phone_check_id: await proof(phone, "signUp"),
            password: PASSWORD,
            locale: "fr",
            terms_accepted: true,
            email,
          },
        });
        expect([email, r.statusCode]).toEqual([email, 201]);
        expect(r.json()).toMatchObject({ email, email_verified: false, phone, password_set: true });
      }
    expect(await accountRows(holders.map((h) => h.id))).toEqual(before);
  });

  it("SEC4 R101 who proves an e-mail takes it from every account that only typed it", async () => {
    const email = nextEmail("many");
    const typed = [
      await person({ email, proved: false }),
      await person({ email: email.toUpperCase(), proved: false }),
      await person({ email, proved: false }),
    ];
    const who = typed[1]!;
    await appDb.withActor({ userId: who.id, accountId: who.id, role: "individual" }, (tx) =>
      tx.execute(`select core.set_verified_email('${email}', now())`),
    );
    const left = await accountRows(typed.map((t) => t.id));
    expect(left.map((r) => [r.email, r.email_verified_at !== null])).toEqual([
      [null, false],
      [email, true],
      [null, false],
    ]);
    const audit = await q(
      "select entity_id from gestion.audit_events where action = 'account.email.released' and entity_id = any($1)",
      [typed.map((t) => t.id)],
    );
    expect(audit.rows.map((r) => r.entity_id).sort()).toEqual([typed[0]!.id, typed[2]!.id].sort());
  });
});

describe("SEC4 R101: a new password", () => {
  const EASY = ["aaaaaaaaaa", "1234567890", "abcdefghij", "Manchester"];

  it("SEC4 R101 a sign-up refuses an easy one, the own phone and the own e-mail name, and keeps the phone proof", async () => {
    const phone = nextPhone();
    const id = await proof(phone, "signUp");
    const ip = freshIp();
    const signUp = (password: string, from: string) =>
      call("POST", "/v1/accounts", {
        ip: from,
        body: {
          kind: "customer",
          name: "Client Test",
          phone,
          phone_check_id: id,
          password,
          locale: "fr",
          terms_accepted: true,
          email: "amel.bensalah@example.tn",
        },
      });
    for (const password of [...EASY, phone, "Amel.BenSalah"])
      expect([password, ...fields(await signUp(password, freshIp()))]).toEqual([
        password,
        422,
        [{ name: "password", reason: "passwordTooEasy" }],
      ]);
    expect(fields(await signUp("aaaaaaaaa", ip))).toEqual([
      422,
      [{ name: "password", reason: "passwordTooShort" }],
    ]);
    expect((await signUp(PASSWORD, ip)).statusCode).toBe(201);
  });

  it("SEC4 R101 R102 a reset refuses the same, and keeps the proof; the e-mail is compared for the holder of a proof only", async () => {
    const name = `amel.bensalah.${(seq += 1)}`;
    const who = await person({ email: `${name}@example.tn` });
    const id = await proof(who.phone, "reset");
    for (const password of [...EASY, who.phone, name.toUpperCase()])
      expect([password, ...fields(await reset(who.phone, password, id))]).toEqual([
        password,
        422,
        [{ name: "new_password", reason: "passwordTooEasy" }],
      ]);
    // no proof: nothing says that this phone has an account with that e-mail
    expect(fields(await reset(who.phone, name, crypto.randomUUID()))).toEqual([
      422,
      [{ name: "phone_check_id", reason: "invalid" }],
    ]);
    expect((await signIn(who.phone)).statusCode).toBe(201);
    expect((await reset(who.phone, "another long passphrase", id)).statusCode).toBe(204);
    // a phone with no account: the same answer, whatever the name
    expect((await reset(nextPhone(), name)).statusCode).toBe(204);
  });
});

describe("SEC4 ESP-02 R105: closing an account asks for its password, or an SMS code when it has none", () => {
  const close = (who: Who, body?: unknown, ip?: string) =>
    call("DELETE", "/v1/me", { cookie: who.cookie, body, ip });
  const status = async (who: Who) => (await accountRow(who.id)).status;
  async function codeOf(who: Who): Promise<string> {
    await nextCodeMinute(redis);
    const sent = await call("POST", "/v1/me/closing-codes", { cookie: who.cookie });
    expect([sent.statusCode, Object.keys(sent.json()).sort()]).toEqual([
      202,
      ["expires_at", "resend_at"],
    ]);
    await runSmsOutbox(workerDb, sms);
    return sms.codeFor(who.phone);
  }
  const other = (code: string) => (code === "000000" ? "111111" : "000000");

  it("SEC4 ESP-02 no proof, or two, is 400; the session alone closes nothing", async () => {
    const who = await person();
    for (const body of [
      undefined,
      {},
      { password: PASSWORD, phone_code: "123456" },
      { phone_code: "abc" },
    ])
      expect((await close(who, body)).statusCode).toBe(400);
    expect(await status(who)).toBe("active");
  });

  it("SEC4 ESP-02 R105 the right password closes; a wrong one counts with those of the sign-in, then 429", async () => {
    const who = await person();
    const ip = freshIp();
    expect((await call("GET", "/v1/me", { cookie: who.cookie })).json().password_set).toBe(true);
    expect(await wrong(who.phone, 2, ip)).toEqual([401, 401]);
    for (let i = 0; i < 3; i += 1)
      expect(fields(await close(who, { password: WRONG }, ip))).toEqual([
        422,
        [{ name: "password", reason: "wrong" }],
      ]);
    const limited = await close(who, { password: PASSWORD }, ip);
    expect(limited.statusCode).toBe(429);
    expect(wait(limited)).toBeGreaterThan(14 * 60);
    expect((await signIn(who.email, PASSWORD, ip)).statusCode).toBe(429);
    expect(await status(who)).toBe("active");
    expect((await call("GET", "/v1/me", { cookie: who.cookie })).statusCode).toBe(200);
    expect((await close(who, { password: PASSWORD })).statusCode).toBe(204);
    expect(await status(who)).toBe("closed");
    expect((await close(who, { password: PASSWORD })).statusCode).toBe(401);
  });

  it("SEC4 ESP-02 an account with a password gets no SMS and closes with no code", async () => {
    const who = await person();
    const before = (await q("select count(*)::int as n from core.outbox")).rows[0].n;
    const refused = [422, [{ name: "password", reason: "required" }]];
    expect(fields(await call("POST", "/v1/me/closing-codes", { cookie: who.cookie }))).toEqual(
      refused,
    );
    expect(fields(await close(who, { phone_code: "123456" }))).toEqual(refused);
    expect((await q("select count(*)::int as n from core.outbox")).rows[0].n).toBe(before);
    expect(await status(who)).toBe("active");
  });

  it("SEC4 ESP-02 R105 with no password: the code sent to its own phone closes it, once, and no other code does", async () => {
    const who = await person({ password: false });
    const stranger = await person({ password: false });
    expect((await call("GET", "/v1/me", { cookie: who.cookie })).json().password_set).toBe(false);
    expect(fields(await close(who, { password: PASSWORD }))).toEqual([
      422,
      [{ name: "phone_code", reason: "required" }],
    ]);
    const none = [422, [{ name: "phone_code", reason: "noCode", details: { attempts_left: 0 } }]];
    expect(fields(await close(who, { phone_code: "123456" }))).toEqual(none);
    // a code of another purpose on the same phone
    await nextCodeMinute(redis);
    await checks.send(who.phone, "appSignIn", "123456");
    expect(fields(await close(who, { phone_code: "123456" }))).toEqual(none);
    const code = await codeOf(who);
    expect(fields(await close(stranger, { phone_code: code }))).toEqual(none);
    expect(fields(await close(who, { phone_code: other(code) }))).toEqual([
      422,
      [{ name: "phone_code", reason: "wrong", details: { attempts_left: 4 } }],
    ]);
    expect((await close(who, { phone_code: code })).statusCode).toBe(204);
    expect([await status(who), await status(stranger)]).toEqual(["closed", "active"]);
  });

  it("SEC4 ESP-02 R105 the SMS code has its own limits: the closed password sign-in does not hold it back, and a wrong one closes nothing there", async () => {
    const who = await person({ password: false });
    expect(await wrong(who.phone, 20)).toEqual(times(20, 401));
    expect((await signIn(who.phone, WRONG)).statusCode).toBe(429);
    const code = await codeOf(who);
    await redis.del(...(await redis.keys("rl:login-*")));
    expect((await close(who, { phone_code: other(code) })).statusCode).toBe(422);
    expect(await redis.keys("rl:login-*")).toEqual([]);
    await wrong(who.phone, 20);
    expect((await close(who, { phone_code: code })).statusCode).toBe(204);
    expect(await status(who)).toBe("closed");
  });

  it("SEC4 ESP-02 R105 five wrong codes lock the code, with the wait", async () => {
    const who = await person({ password: false });
    const code = await codeOf(who);
    for (let i = 0; i < 5; i += 1) await close(who, { phone_code: other(code) });
    const locked = await close(who, { phone_code: code });
    expect(locked.statusCode).toBe(429);
    expect(wait(locked)).toBeGreaterThan(0);
    expect(await status(who)).toBe("active");
  });

  it("SEC4 ESP-02 the code's route needs a session", async () => {
    expect((await call("POST", "/v1/me/closing-codes")).statusCode).toBe(401);
  });
});
