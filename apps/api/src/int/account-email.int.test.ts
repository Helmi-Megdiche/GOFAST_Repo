import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runEmailCodes } from "../auth/email-code.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { type DriverBinding, SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { customersOptions } from "../customers/wiring.ts";
import { meOptions } from "../me/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { MIGRATIONS_DIR, migrate } from "../db/migrate.ts";
import { type Email, EmailSender } from "../mail/sender.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// #213 (ESP-01, R101, R103): the e-mail of an account counts only once a code sent to it was typed back. Fake names, Tunisian-format
// fake phones, example.tn e-mails.

const ORIGIN = "https://gofast.example";
const PASSWORD = "correct horse battery";

class CaptureMail extends EmailSender {
  sent: Email[] = [];
  down = false;
  override async send(email: Email): Promise<void> {
    if (this.down) throw new Error("mail down");
    this.sent.push(email);
  }
  codeFor(to: string): string {
    const m = [...this.sent]
      .reverse()
      .find((s) => s.to === to)
      ?.text.match(/\d{6}/);
    if (!m) throw new Error("no code sent");
    return m[0];
  }
}

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let app: NestFastifyApplication;
let passwordHash: string;
const mail = new CaptureMail();
const passwords = new Passwords();

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 6);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  await passwords.ready();
  passwordHash = await passwords.hash(PASSWORD);
  const deps = {
    db: appDb,
    redis,
    authSecret: "s".repeat(40),
    totpKey: Buffer.alloc(32, 3),
    passwords,
  };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, meOptions(deps), customersOptions(deps));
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
  return `10.2.${Math.floor(ipSeq / 250)}.${ipSeq % 250}`;
};
/** A new address per call: the per-IP limits are not what these tests are about. */
const call = (
  method: "POST" | "GET" | "PUT" | "PATCH" | "DELETE",
  url: string,
  opts: { body?: unknown; cookie?: string } = {},
): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: freshIp(),
    payload: opts.body as object | undefined,
    headers: { origin: ORIGIN, ...(opts.cookie ? { cookie: `session=${opts.cookie}` } : {}) },
  }) as unknown as Promise<Res>;

let seq = 0;
const nextPhone = () => `+2162${String(5000000 + (seq += 1))}`;
const nextEmail = (tag = "p") => `${tag}-${(seq += 1)}@example.tn`;

async function sessionFor(id: string, staff = false, driver?: DriverBinding): Promise<string> {
  const from = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return new SessionStore(redis).create(id, staff, from, driver);
}

type Who = { id: string; cookie: string; phone: string; email: string | null };
async function person(
  o: {
    email?: string | null;
    verified?: boolean;
    locale?: string;
    merchant?: boolean;
    light?: boolean;
  } = {},
): Promise<Who> {
  const phone = nextPhone();
  const email = o.email ?? null;
  const merchant = o.merchant === true;
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, email, email_verified_at, password_hash, locale)
       values ($1, $2, 'Client Test', $3, $4, $5, $6, $7) returning id`,
      [
        merchant ? "merchant" : "customer",
        merchant ? "merchant" : "individual",
        phone,
        email,
        o.verified ? new Date() : null,
        o.light ? null : passwordHash,
        o.locale ?? "fr",
      ],
    )
  ).rows[0].id as string;
  if (merchant) {
    const company = (
      await q("insert into core.companies (legal_name) values ('Boutique Test') returning id")
    ).rows[0].id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [company, id],
    );
  }
  return { id, phone, email, cookie: await sessionFor(id) };
}

async function staff(role: string): Promise<{ id: string; cookie: string; email: string }> {
  const email = nextEmail(role);
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, email, phone_e164) values ('staff', $1, 'Staff Test', $2, $3) returning id`,
      [role, email, nextPhone()],
    )
  ).rows[0].id as string;
  if (role !== "driver") return { id, email, cookie: await sessionFor(id, true) };
  // a driver session is bound to a phone (GH-205)
  const device = (
    await q(
      "insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id",
      [id, "d".repeat(43)],
    )
  ).rows[0].id as string;
  const cookie = await sessionFor(id, true, { deviceId: device, bearer: false });
  return { id, email, cookie };
}

const row = async (id: string) =>
  (await q("select * from core.accounts where id = $1", [id])).rows[0];
const ask = (who: { cookie: string }, email: string) =>
  call("POST", "/v1/me/email-checks", { cookie: who.cookie, body: { email } });
const put = (who: { cookie: string }, email: string, code: string) =>
  call("PUT", "/v1/me/email", { cookie: who.cookie, body: { email, code } });
const drain = () => runEmailCodes(workerDb, mail);
async function codeFor(who: { cookie: string }, email: string): Promise<string> {
  expect((await ask(who, email)).statusCode).toBe(202);
  await drain();
  return mail.codeFor(email.trim().toLowerCase());
}
const other = (code: string) => (code === "000000" ? "111111" : "000000");
const signIn = (identifier: string) =>
  call("POST", "/v1/sessions", { body: { identifier, password: PASSWORD } });
const fields = (r: Res) => [r.statusCode, r.json().error.fields];

describe("ESP-01 R101: adding and changing the e-mail with a code", () => {
  it("adds one (merchant), normalised; then changes it: the old one no longer signs in, the new one does", async () => {
    for (const merchant of [false, true]) {
      const who = await person({ merchant });
      expect((await call("GET", "/v1/me", { cookie: who.cookie })).json()).toMatchObject({
        email: null,
        email_verified: false,
      });
      const first = nextEmail();
      const code = await codeFor(who, first.toUpperCase());
      const set = await put(who, first.toUpperCase(), code);
      expect([set.statusCode, set.json().email, set.json().email_verified]).toEqual([
        200,
        first,
        true,
      ]);
      const second = nextEmail();
      const changed = await put(who, second, await codeFor(who, second));
      expect([changed.statusCode, changed.json().email]).toEqual([200, second]);
      expect((await signIn(first)).statusCode).toBe(401);
      expect((await signIn(second)).statusCode).toBe(201);
      expect((await call("GET", "/v1/me", { cookie: who.cookie })).json().email_verified).toBe(
        true,
      );
    }
  });

  it("GET /v1/me says false for a typed e-mail and true once the code came back", async () => {
    const email = nextEmail();
    const who = await person({ email });
    expect((await call("GET", "/v1/me", { cookie: who.cookie })).json().email_verified).toBe(false);
    expect((await put(who, email, await codeFor(who, email))).json().email_verified).toBe(true);
  });

  it("wrong code (attempts_left), then locked after 5; no code; expired; another address; another person: nothing stored", async () => {
    const who = await person();
    const email = nextEmail();
    expect(fields(await put(who, email, "123456"))).toEqual([
      422,
      [{ name: "code", reason: "noCode", details: { attempts_left: 0 } }],
    ]);
    const code = await codeFor(who, email);
    const elsewhere = await put(who, nextEmail(), code);
    expect([elsewhere.statusCode, elsewhere.json().error.fields[0].reason]).toEqual([
      422,
      "noCode",
    ]);
    const stranger = await put(await person(), email, code);
    expect([stranger.statusCode, stranger.json().error.fields[0].reason]).toEqual([422, "noCode"]);
    expect(fields(await put(who, email, other(code)))).toEqual([
      422,
      [{ name: "code", reason: "wrong", details: { attempts_left: 4 } }],
    ]);
    for (let i = 0; i < 3; i += 1) await put(who, email, other(code));
    const fifth = await put(who, email, other(code));
    expect(fifth.json().error.fields[0].details.attempts_left).toBe(0);
    const locked = await put(who, email, code);
    expect(locked.statusCode).toBe(429);
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
    expect((await row(who.id)).email).toBeNull();

    const late = await person();
    const lateEmail = nextEmail();
    await redis.flushall();
    late.cookie = await sessionFor(late.id);
    const lateCode = await codeFor(late, lateEmail);
    const [key] = await redis.keys("pc:*");
    await redis.hset(key as string, "exp", 1);
    expect(fields(await put(late, lateEmail, lateCode))).toEqual([
      422,
      [{ name: "code", reason: "expired", details: { attempts_left: 0 } }],
    ]);
    expect((await row(late.id)).email).toBeNull();
  });

  it("a second code at once is 429; the per-address limit counts across persons", async () => {
    const who = await person();
    const email = nextEmail();
    expect((await ask(who, email)).statusCode).toBe(202);
    const again = await ask(who, email);
    expect(again.statusCode).toBe(429);
    expect(Number(again.headers["retry-after"])).toBeGreaterThan(0);
    const target = nextEmail();
    for (let i = 0; i < 10; i += 1)
      expect((await ask(await person(), target)).statusCode).toBe(202);
    expect((await ask(await person(), target)).statusCode).toBe(429);
    const busy = await person();
    for (let i = 0; i < 10; i += 1) expect((await ask(busy, nextEmail())).statusCode).toBe(202);
    expect((await ask(busy, nextEmail())).statusCode).toBe(429);
    await drain();
  });

  it("CLX4: one person asks for 15 codes a day at most, whatever the address", async () => {
    const who = await person();
    const quarter = async () => {
      const keys = (await redis.keys("*email-code-person*")).filter((k) => !k.includes("-day"));
      expect(keys).not.toEqual([]);
      await redis.del(...keys);
    };
    const first = nextEmail();
    expect((await ask(who, first)).statusCode).toBe(202);
    // refused: too early for the same address. It does not count in the day.
    for (let i = 0; i < 9; i += 1) expect((await ask(who, first)).statusCode).toBe(429);
    await quarter();
    for (let i = 0; i < 9; i += 1) expect((await ask(who, nextEmail())).statusCode).toBe(202);
    await quarter();
    for (let i = 0; i < 5; i += 1) expect((await ask(who, nextEmail())).statusCode).toBe(202);
    const refused = await ask(who, nextEmail());
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(3600);
    await drain();
  });
});

/** Holds `run` in an open transaction of the app while `contender` runs to its end, then commits it. */
async function whileUncommitted<T>(
  run: (tx: Parameters<Parameters<Db["withNoActor"]>[0]>[0]) => Promise<unknown>,
  contender: () => Promise<T>,
): Promise<T> {
  return appDb.withNoActor(async (tx) => {
    await run(tx);
    return contender();
  });
}

describe("R101: whose e-mail it is", () => {
  it("one person's refused sends do not use up the address: its owner still gets a code", async () => {
    const pest = await person();
    const email = nextEmail("owner");
    const answers = [];
    for (let i = 0; i < 10; i += 1) answers.push((await ask(pest, email)).statusCode);
    expect(answers).toEqual([202, ...Array(9).fill(429)]);
    const owner = await person();
    expect((await ask(owner, email)).statusCode).toBe(202);
    await drain();
  });

  it("two persons who typed each other's e-mail and prove their own at once: both get it, no deadlock", async () => {
    for (let round = 0; round < 8; round += 1) {
      const [mine, yours] = [nextEmail("swap"), nextEmail("swap")];
      const a = await person({ email: yours });
      const b = await person({ email: mine });
      const [codeA, codeB] = [await codeFor(a, mine), await codeFor(b, yours)];
      const results = await Promise.all([put(a, mine, codeA), put(b, yours, codeB)]);
      expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
      expect([(await row(a.id)).email, (await row(b.id)).email]).toEqual([mine, yours]);
    }
  });

  it("the same swap between a Google sign-up on a light account and a code: both succeed, no deadlock", async () => {
    for (let round = 0; round < 30; round += 1) {
      const [mine, yours] = [nextEmail("gswap"), nextEmail("gswap")];
      const light = await person({ email: yours, light: true });
      const b = await person({ email: mine });
      await Promise.all([
        appDb.withNoActor((tx) =>
          tx.execute(
            sql`select core.claim_light_account_google(${light.phone}, 'Client Test', ${mine}, ${`sub-${mine}`}, 'fr', now())`,
          ),
        ),
        appDb.withActor({ userId: b.id, accountId: b.id, role: "individual" } as Actor, (tx) =>
          tx.execute(sql`select core.set_verified_email(${yours}, now())`),
        ),
      ]);
      expect([(await row(light.id)).email, (await row(b.id)).email]).toEqual([mine, yours]);
    }
  });

  it("SEC4 R101 a sign-up that only types the address, committed during the proof, does not even delay it (code, Google, Google on a light account)", async () => {
    const typeIt = (email: string) => (tx: Parameters<Parameters<Db["withNoActor"]>[0]>[0]) =>
      tx.execute(
        sql`select core.create_account('individual', 'Client Test', ${nextPhone()}, ${email}, ${passwordHash}, 'fr', null)`,
      );
    const holders = async (email: string) =>
      (
        await q(
          "select id, email_verified_at is not null as proved from core.accounts where lower(email) = $1 order by 2 desc",
          [email],
        )
      ).rows;
    // the one that came too late to be released keeps it as contact data (0216)
    const late = { id: expect.any(String), proved: false };

    const byCode = nextEmail("late");
    const who = await person();
    const code = await codeFor(who, byCode);
    const r = await whileUncommitted(typeIt(byCode), () => put(who, byCode, code));
    expect(r.statusCode).toBe(200);
    expect(await holders(byCode)).toEqual([{ id: who.id, proved: true }, late]);

    const byGoogle = nextEmail("late");
    const made = await whileUncommitted(typeIt(byGoogle), () =>
      appDb.withNoActor((tx) =>
        tx.execute(
          sql`select core.create_google_account('Client Test', ${nextPhone()}, ${byGoogle}, ${`sub-${byGoogle}`}, 'fr', now()) as id`,
        ),
      ),
    );
    expect(await holders(byGoogle)).toEqual([{ id: made.rows[0]?.id, proved: true }, late]);

    const onLight = nextEmail("late");
    const light = await person({ light: true });
    await whileUncommitted(typeIt(onLight), () =>
      appDb.withNoActor((tx) =>
        tx.execute(
          sql`select core.claim_light_account_google(${light.phone}, 'Client Test', ${onLight}, ${`sub-${onLight}`}, 'fr', now()) as id`,
        ),
      ),
    );
    expect(await holders(onLight)).toEqual([{ id: light.id, proved: true }, late]);
  });

  it("SEC4 R101 R103 a Google sign-up and a code that prove one address typed on several accounts at once: one gets it, no deadlock", async () => {
    for (let round = 0; round < 15; round += 1) {
      const email = nextEmail("crowd");
      const typed: Who[] = [];
      for (let i = 0; i < 4; i += 1) typed.push(await person({ email }));
      const prover = typed[round % 4]!;
      const results = await Promise.allSettled([
        appDb.withNoActor((tx) =>
          tx.execute(
            sql`select core.create_google_account('Client Test', ${nextPhone()}, ${email}, ${`sub-${email}`}, 'fr', now())`,
          ),
        ),
        appDb.withActor(
          { userId: prover.id, accountId: prover.id, role: "individual" } as Actor,
          (tx) => tx.execute(sql`select core.set_verified_email(${email}, now())`),
        ),
      ]);
      const failed = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
      expect(failed.map((e) => e.cause?.code ?? e.code)).toEqual(["23505"]);
      const left = await q(
        "select email_verified_at is not null as proved from core.accounts where lower(email) = $1",
        [email],
      );
      expect(left.rows).toEqual([{ proved: true }]);
    }
  });

  it("the same 202 for a free, a typed, a verified and a staff address; emailTaken only after the right code, the holder unchanged", async () => {
    const verified = await person({ email: nextEmail(), verified: true });
    const typed = await person({ email: nextEmail() });
    const agent = await staff("agent");
    const answers = [];
    for (const email of [nextEmail(), typed.email!, verified.email!, agent.email]) {
      const r = await ask(await person(), email);
      answers.push([r.statusCode, Object.keys(r.json()).sort()]);
    }
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0]).toEqual([202, ["expires_at", "resend_at"]]);
    for (const holder of [verified, agent]) {
      const before = await row(holder.id);
      const who = await person();
      const code = await codeFor(who, holder.email!);
      expect((await put(who, holder.email!, other(code))).json().error.fields[0].name).toBe("code");
      expect(fields(await put(who, holder.email!, code))).toEqual([
        422,
        [{ name: "email", reason: "emailTaken" }],
      ]);
      expect((await row(who.id)).email).toBeNull();
      expect(await row(holder.id)).toEqual(before);
      // the code is used once, whatever the outcome
      expect((await put(who, holder.email!, code)).json().error.fields[0].reason).toBe("noCode");
    }
  });

  it("R103: an address another account only typed is taken from it, which keeps everything else, with an audit row without it", async () => {
    const email = nextEmail("typed");
    const holder = await person({ email: email.toUpperCase() });
    const before = await row(holder.id);
    const who = await person();
    expect((await put(who, email, await codeFor(who, email))).statusCode).toBe(200);
    const after = await row(holder.id);
    expect(after).toEqual({ ...before, email: null, updated_at: after.updated_at });
    const audit = (
      await q("select action, details from gestion.audit_events where entity_id = $1", [holder.id])
    ).rows;
    expect(audit).toEqual([{ action: "account.email.released", details: {} }]);
    expect((await call("GET", "/v1/me", { cookie: holder.cookie })).statusCode).toBe(200);
  });

  it("two accounts proving the same address at the same time: exactly one gets it", async () => {
    const email = nextEmail("race");
    const a = await person();
    const b = await person();
    const codeA = await codeFor(a, email);
    const codeB = await codeFor(b, email);
    const results = await Promise.all([put(a, email, codeA), put(b, email, codeB)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 422]);
    expect(
      (await q("select count(*)::int as n from core.accounts where lower(email) = $1", [email]))
        .rows[0].n,
    ).toBe(1);
  });
});

describe("R101: the proof belongs to one address", () => {
  const proofOf = async (id: string) => (await row(id)).email_verified_at;

  it("a change of case keeps it; a sign-up on a light account, a staff edit and a closing drop it", async () => {
    const cased = await person({ email: nextEmail(), verified: true });
    await q("update core.accounts set email = upper(email) where id = $1", [cased.id]);
    expect(await proofOf(cased.id)).not.toBeNull();

    const light = await person({ email: nextEmail(), verified: true, light: true });
    await q("select core.claim_light_account($1, 'Client Test', $2, $3, 'fr', now())", [
      light.phone,
      nextEmail(),
      passwordHash,
    ]);
    expect(await proofOf(light.id)).toBeNull();

    const record = await person({ email: nextEmail(), verified: true, light: true });
    const agent = await staff("agent");
    const edited = await call("PATCH", `/v1/customer-records/${record.id}`, {
      cookie: agent.cookie,
      body: { email: nextEmail() },
    });
    expect(edited.statusCode).toBe(200);
    expect(await proofOf(record.id)).toBeNull();

    const closing = await person({ email: nextEmail(), verified: true });
    expect(
      (await call("DELETE", "/v1/me", { cookie: closing.cookie, body: { password: PASSWORD } }))
        .statusCode,
    ).toBe(204);
    expect(await proofOf(closing.id)).toBeNull();
  });

  it("RV-21: the app login cannot write email or email_verified_at, nor release an e-mail", async () => {
    const who = await person({ email: nextEmail() });
    const client = new (await import("pg")).default.Client({
      connectionString: testDb.url("fastgo_app"),
    });
    await client.connect();
    try {
      await client.query("select set_config('app.user_id', $1, false)", [who.id]);
      for (const sql of [
        "update core.accounts set email = 'x@example.tn'",
        "update core.accounts set email_verified_at = now()",
        "select core.release_unproved_email('x@example.tn', null, now())",
      ])
        await expect(client.query(sql)).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.end();
    }
    expect((await row(who.id)).email).toBe(who.email);
  });
});

describe("ESP-01: the roles", () => {
  it("staff and drivers get 403 on both routes, no session 401", async () => {
    for (const role of ["agent", "admin", "driver"]) {
      const s = await staff(role);
      expect([role, (await ask(s, nextEmail())).statusCode]).toEqual([role, 403]);
      expect([role, (await put(s, nextEmail(), "123456")).statusCode]).toEqual([role, 403]);
    }
    expect((await ask({ cookie: "" }, nextEmail())).statusCode).toBe(401);
    expect((await put({ cookie: "" }, nextEmail(), "123456")).statusCode).toBe(401);
  });
});

describe("R904: the code e-mail (worker)", () => {
  const rows = async () =>
    (
      await q(
        "select payload, attempts, processed_at from core.outbox where topic = 'email.code' order by created_at desc limit 1",
      )
    ).rows[0];

  it("goes to the address in the account's language, then the payload is emptied", async () => {
    await drain();
    for (const [locale, start] of [
      ["fr", "Votre code est"],
      ["en", "Your code is"],
      ["ar", "رمزك هو"],
    ] as const) {
      const who = await person({ locale });
      const email = nextEmail();
      expect((await ask(who, email)).statusCode).toBe(202);
      expect((await rows()).payload).toMatchObject({ account_id: who.id, email, locale });
      mail.sent = [];
      expect(await drain()).toBe(1);
      expect(mail.sent.map((m) => m.to)).toEqual([email]);
      expect(mail.sent[0]!.text).toContain(start);
      expect(mail.sent[0]!.subject).not.toMatch(/\d{6}/);
      expect(await rows()).toMatchObject({ payload: {} });
    }
  });

  it("an expired code and one of a closed account are emptied without sending", async () => {
    await drain();
    mail.sent = [];
    await ask(await person(), nextEmail());
    expect(await runEmailCodes(workerDb, mail, () => new Date(Date.now() + 86_400_000))).toBe(1);
    const gone = await person();
    await ask(gone, nextEmail());
    expect(
      (await call("DELETE", "/v1/me", { cookie: gone.cookie, body: { password: PASSWORD } }))
        .statusCode,
    ).toBe(204);
    expect(await drain()).toBe(1);
    expect(mail.sent).toEqual([]);
    expect(await rows()).toMatchObject({ payload: {} });
  });

  it("a failing sender stops after 3 tries, and nothing of the address or code is warned", async () => {
    await drain();
    await ask(await person(), nextEmail("down"));
    mail.down = true;
    const lines: string[] = [];
    const pass = () => runEmailCodes(workerDb, mail, undefined, (l) => lines.push(l));
    expect([await pass(), await pass(), await pass(), await pass()]).toEqual([0, 0, 1, 0]);
    mail.down = false;
    expect(await rows()).toMatchObject({ attempts: 3, payload: {} });
    expect(lines.join("")).not.toContain("@");
  });

  it("R105 RV-18: after a closing no readable copy of the address stays, in any table or Redis", async () => {
    await redis.flushall();
    const email = nextEmail("erase-me");
    const who = await person();
    expect((await put(who, email, await codeFor(who, email))).statusCode).toBe(200);
    await ask(who, "second-erase-me@example.tn");
    expect(
      (await call("DELETE", "/v1/me", { cookie: who.cookie, body: { password: PASSWORD } }))
        .statusCode,
    ).toBe(204);
    await drain();
    const tables = (
      await q(
        "select format('%I.%I', schemaname, tablename) as t from pg_tables where schemaname in ('core', 'gestion')",
      )
    ).rows as { t: string }[];
    for (const { t } of tables) {
      const n = (await q(`select count(*)::int as n from ${t} x where x::text ilike '%erase-me%'`))
        .rows[0].n;
      expect([t, n]).toEqual([t, 0]);
    }
    for (const key of await redis.keys("*")) {
      const type = await redis.type(key);
      const value =
        type === "hash"
          ? JSON.stringify(await redis.hgetall(key))
          : type === "set"
            ? JSON.stringify(await redis.smembers(key))
            : await redis.get(key);
      expect(`${key} ${value}`).not.toContain("erase-me");
    }
  });
});

// 0103: a database that already holds accounts made before it.
describe("0103 backfill", () => {
  let db: TestDb;
  beforeAll(async () => {
    const before = mkdtempSync(join(tmpdir(), "fastgo-mig-"));
    for (const f of readdirSync(MIGRATIONS_DIR))
      if (f.startsWith("R__") || (/^\d{4}_/.test(f) && f.slice(0, 4) < "0103"))
        cpSync(join(MIGRATIONS_DIR, f), join(before, f));
    db = await startTestDb({ migrationsDir: before });
    for (const [n, sub] of [
      ["google", "sub-old"],
      ["typed", null],
    ] as const)
      await db.superClient.query(
        `insert into core.accounts (kind, role, full_name, phone_e164, email, google_sub, locale)
         values ('customer', 'individual', 'Client Test', $1, $2, $3, 'fr')`,
        [nextPhone(), `${n}@example.tn`, sub],
      );
    await migrate(db.url("fastgo_migrator"));
  }, 240_000);
  afterAll(async () => {
    await db?.stop();
  });

  it("R103: a Google account becomes verified, a typed one does not", async () => {
    const r = await db.superClient.query(
      "select email, email_verified_at is not null as verified from core.accounts where email is not null order by email",
    );
    expect(r.rows).toEqual([
      { email: "google@example.tn", verified: true },
      { email: "typed@example.tn", verified: false },
    ]);
  });
});
