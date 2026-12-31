import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { LIMITS } from "../auth/auth.service.ts";
import { GoogleUnavailable, GoogleVerifier, JoseGoogleVerifier } from "../auth/google.ts";
import { runSmsOutbox } from "../auth/outbox-worker.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { SmsSender } from "../auth/sms.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { nextCodeMinute, startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-212 (R103, T07): the Google sign-in over HTTP, with ID tokens signed by a local key (never Google's). Fake names, Tunisian-format
// fake phones, example.tn e-mails.

const ORIGIN = "https://gofast.example";
const CLIENT = "test-client.apps.googleusercontent.com";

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

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let app: NestFastifyApplication;
let keys: JWTVerifyGetKey;
let signKey: CryptoKey;
const sms = new CaptureSms();
const passwords = new Passwords();

const build = (google?: GoogleVerifier) =>
  createApp(
    { trustProxy: false },
    authOptions(
      { nodeEnv: "test", allowedOrigins: [ORIGIN] },
      {
        db: appDb,
        redis,
        authSecret: "s".repeat(40),
        totpKey: Buffer.alloc(32, 3),
        passwords,
        google,
      },
    ),
  );

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 4);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  const pair = await generateKeyPair("RS256");
  signKey = pair.privateKey;
  keys = createLocalJWKSet({
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" }],
  });
  app = await build(new JoseGoogleVerifier([CLIENT], keys));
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
let ipSeq = 1;
let currentIp = "10.1.0.1";
const freshIp = () => {
  ipSeq += 1;
  currentIp = `10.1.${Math.floor(ipSeq / 250)}.${ipSeq % 250}`;
  return currentIp;
};
const call = (
  method: "POST" | "GET",
  url: string,
  opts: { body?: unknown; headers?: Record<string, string>; app?: NestFastifyApplication } = {},
): Promise<Res> =>
  (opts.app ?? app).inject({
    method,
    url,
    remoteAddress: currentIp,
    payload: opts.body as object | undefined,
    headers: { origin: ORIGIN, ...opts.headers },
  }) as unknown as Promise<Res>;

let seq = 0;
const nextPhone = () => `+2162${String(4000000 + (seq += 1))}`;
const nextSub = () => `google-sub-${(seq += 1)}`;

async function idToken(
  claims: { sub: string; email: string; name?: string } & Record<string, unknown>,
) {
  return new SignJWT({
    iss: "https://accounts.google.com",
    aud: CLIENT,
    email_verified: true,
    name: "Sami Test",
    jti: `jti-${(seq += 1)}`, // Google's: two tokens of the same second are not the same token
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(signKey);
}

async function verifiedCheck(phone: string, purpose: "signUp" | "googlePhone"): Promise<string> {
  const sent = await call("POST", "/v1/phone-checks", { body: { phone, purpose } });
  await nextCodeMinute(redis);
  expect(sent.statusCode).toBe(202);
  for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
  const ok = await call("POST", "/v1/phone-checks/verify", {
    body: { phone, purpose, code: sms.codeFor(phone) },
  });
  expect(ok.statusCode).toBe(200);
  return ok.json().phone_check_id as string;
}

/** An account made by the phone sign-up, with a proved e-mail (the R103 join case); `proved: false` leaves it only typed (#213). */
async function phoneAccount(
  email: string,
  kind: "customer" | "merchant" = "customer",
  proved = true,
) {
  const phone = nextPhone();
  const check = await verifiedCheck(phone, "signUp");
  const r = await call("POST", "/v1/accounts", {
    body: {
      kind,
      name: kind === "merchant" ? "Boutique Test" : "Client Test",
      phone,
      phone_check_id: check,
      password: "correct horse battery",
      locale: "ar",
      terms_accepted: true,
      email,
    },
  });
  expect(r.statusCode).toBe(201);
  const id = r.json().account_id as string;
  // account_id of a merchant is its company: the person is user_id
  if (proved)
    await q("update core.accounts set email_verified_at = now() where id = $1", [r.json().user_id]);
  return { id, phone };
}

const google = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  call("POST", "/v1/sessions/google", { body, headers });
const accounts = async (email: string) =>
  (
    await q(
      "select id, role, google_sub, locale, terms_accepted_at, phone_verified_at, full_name from core.accounts where lower(email) = lower($1)",
      [email],
    )
  ).rows;
const cookieOf = (r: Res) => {
  const m = [r.headers["set-cookie"]]
    .flat()
    .join(";")
    .match(/session=([^;]+)/);
  if (!m?.[1]) throw new Error("no session cookie");
  return m[1];
};

describe("GH-212 T07 R103: a new person", () => {
  it("needs a phone check (422 phoneRequired), then the terms (422 termsRequired, the check is not spent); then an individual account", async () => {
    freshIp();
    const phone = nextPhone();
    const sub = nextSub();
    const email = `new-${sub}@example.tn`;
    const credential = await idToken({ sub, email });
    const none = await google({ credential });
    expect([none.statusCode, none.json().error.fields]).toEqual([
      422,
      [{ name: "phone_check_id", reason: "phoneRequired" }],
    ]);
    const check = await verifiedCheck(phone, "googlePhone");
    for (const terms of [undefined, false]) {
      const r = await google({
        credential,
        phone,
        phone_check_id: check,
        ...(terms === undefined ? {} : { terms_accepted: terms }),
      });
      expect([r.statusCode, r.json().error.fields]).toEqual([
        422,
        [{ name: "terms_accepted", reason: "termsRequired" }],
      ]);
    }
    expect(await accounts(email)).toEqual([]);
    const ok = await google({
      credential,
      phone,
      phone_check_id: check,
      terms_accepted: true,
      locale: "en",
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({
      kind: "customer",
      role: null,
      locale: "en",
      google: true,
      phone_verified: true,
    });
    cookieOf(ok);
    const [row] = await accounts(email);
    expect(row).toMatchObject({
      role: "individual",
      google_sub: sub,
      locale: "en",
      full_name: "Sami Test",
    });
    expect(row.terms_accepted_at).toBeInstanceOf(Date);
    expect(row.phone_verified_at).toBeInstanceOf(Date);
    // the same Google identity again: signed in, no second account (T07)
    const again = await google({ credential: await idToken({ sub, email }) });
    expect(again.statusCode).toBe(201);
    expect((await accounts(email)).length).toBe(1);
    expect(
      (
        await q("select action from gestion.audit_events where entity_id = $1 order by at", [
          row.id,
        ])
      ).rows.map((r) => r.action),
    ).toEqual(["account.google.created", "signin.google"]);
  });

  it("locale: the body's, else the first of fr/ar/en in Accept-Language, else fr (R901, R902)", async () => {
    for (const [header, body, want] of [
      ["de-DE, ar-TN;q=0.8", undefined, "ar"],
      ["en-GB", "ar", "ar"],
      ["de", undefined, "fr"],
      [undefined, undefined, "fr"],
    ] as const) {
      freshIp();
      const phone = nextPhone();
      const sub = nextSub();
      const check = await verifiedCheck(phone, "googlePhone");
      const r = await google(
        {
          credential: await idToken({ sub, email: `${sub}@example.tn` }),
          phone,
          phone_check_id: check,
          terms_accepted: true,
          ...(body ? { locale: body } : {}),
        },
        header ? { "accept-language": header } : {},
      );
      expect([header, r.statusCode, r.json().locale]).toEqual([header, 201, want]);
    }
  });

  it("a check of another phone or purpose is invalid and spent; a taken phone is phoneTaken; nothing written", async () => {
    freshIp();
    const phone = nextPhone();
    const sub = nextSub();
    const email = `${sub}@example.tn`;
    const credential = await idToken({ sub, email });
    const otherPhone = await verifiedCheck(nextPhone(), "googlePhone");
    const wrong = await google({
      credential,
      phone,
      phone_check_id: otherPhone,
      terms_accepted: true,
    });
    expect([wrong.statusCode, wrong.json().error.fields]).toEqual([
      422,
      [{ name: "phone_check_id", reason: "invalid" }],
    ]);
    const signUpCheck = await verifiedCheck(phone, "signUp");
    const purpose = await google({
      credential,
      phone,
      phone_check_id: signUpCheck,
      terms_accepted: true,
    });
    expect(purpose.json().error.fields).toEqual([{ name: "phone_check_id", reason: "invalid" }]);
    const taken = await phoneAccount(`taken-${sub}@example.tn`);
    // review B1: no phone lookup for a caller without a proof of that phone: a random check id gives `invalid`, taken phone or not
    const first = await google({
      credential,
      phone: taken.phone,
      phone_check_id: crypto.randomUUID(),
      terms_accepted: true,
    });
    expect([first.statusCode, first.json().error.fields]).toEqual([
      422,
      [{ name: "phone_check_id", reason: "invalid" }],
    ]);
    const free = await google({
      credential,
      phone: nextPhone(),
      phone_check_id: crypto.randomUUID(),
      terms_accepted: true,
    });
    expect(free.json().error.fields).toEqual(first.json().error.fields);
    // a valid proof of the taken phone: `phoneTaken`, and the proof is not spent (the second identical call says the same)
    const check = await verifiedCheck(taken.phone, "googlePhone");
    for (let i = 0; i < 2; i++) {
      const dup = await google({
        credential,
        phone: taken.phone,
        phone_check_id: check,
        terms_accepted: true,
      });
      expect([dup.statusCode, dup.json().error.fields]).toEqual([
        422,
        [{ name: "phone", reason: "phoneTaken" }],
      ]);
    }
    expect(await accounts(email)).toEqual([]);
  });
});

/** A light account (#181): what a guest order leaves behind, no password and no Google identity. */
async function lightAccount(phone: string): Promise<string> {
  const r = await q("select id from core.light_account_for_order($1, 'Invité Test', 'fr', now())", [
    phone,
  ]);
  return r.rows[0].id as string;
}

describe("GH-212 T07 R101: a new Google person on the phone of a guest's light account (claim_light_account_google)", () => {
  it("SEC4 SEC8 R103: the name of a new account and of a claimed one is stored by the rule of a typed text", async () => {
    for (const light of [false, true]) {
      freshIp();
      const phone = nextPhone();
      if (light) await lightAccount(phone);
      const sub = nextSub();
      const email = `name-${sub}@example.tn`;
      const ok = await google({
        credential: await idToken({ sub, email, name: "\u202eSami\0 Test\u200f" }),
        phone,
        phone_check_id: await verifiedCheck(phone, "googlePhone"),
        terms_accepted: true,
      });
      expect(ok.statusCode).toBe(201);
      expect((await accounts(email))[0].full_name).toBe("Sami Test");
    }
  });

  it("takes the light account over: same id, name, e-mail, google_sub, locale, terms time, old sessions ended, check spent, audit, session as individual", async () => {
    freshIp();
    const phone = nextPhone();
    const id = await lightAccount(phone);
    const old = await new SessionStore(redis).create(id, false, new Date(0).toISOString());
    const sub = nextSub();
    const email = `claim-${sub}@example.tn`;
    const credential = await idToken({ sub, email });
    const check = await verifiedCheck(phone, "googlePhone");
    const ok = await google({
      credential,
      phone,
      phone_check_id: check,
      terms_accepted: true,
      locale: "en",
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ account_id: id, kind: "customer", role: null, google: true });
    cookieOf(ok);
    const rows = await accounts(email);
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({
      id,
      role: "individual",
      google_sub: sub,
      locale: "en",
      full_name: "Sami Test",
    });
    expect(rows[0].terms_accepted_at).toBeInstanceOf(Date);
    expect(
      (await q("select count(*)::int as n from core.accounts where phone_e164 = $1", [phone]))
        .rows[0].n,
    ).toBe(1);
    expect(await new SessionStore(redis).get(old)).toBeNull();
    // the check is spent: another identity cannot reuse it
    const reuse = await google({
      credential: await idToken({ sub: nextSub(), email: `other-${sub}@example.tn` }),
      phone,
      phone_check_id: check,
      terms_accepted: true,
    });
    expect(reuse.json().error.fields).toEqual([{ name: "phone_check_id", reason: "invalid" }]);
    const again = await idToken({ sub, email });
    expect((await google({ credential: again })).statusCode).toBe(201); // now a plain sign-in by sub
    expect(
      (
        await q("select action from gestion.audit_events where entity_id = $1 order by at", [id])
      ).rows.map((r) => r.action),
    ).toEqual(["account.google.claimed", "signin.google"]);
  });

  it("a full account, a merchant or a Google account on the phone stays phoneTaken, the proof unspent", async () => {
    freshIp();
    const full = await phoneAccount(`full-${nextSub()}@example.tn`);
    const merchant = await phoneAccount(`shop-${nextSub()}@example.tn`, "merchant");
    const joined = nextPhone();
    await q(
      "insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at, google_sub, locale) values ('customer', 'individual', 'G Test', $1, now(), $2, 'fr')",
      [joined, nextSub()],
    );
    for (const phone of [full.phone, merchant.phone, joined]) {
      const sub = nextSub();
      const check = await verifiedCheck(phone, "googlePhone");
      for (let i = 0; i < 2; i += 1) {
        const r = await google({
          credential: await idToken({ sub, email: `${sub}@example.tn` }),
          phone,
          phone_check_id: check,
          terms_accepted: true,
        });
        expect([phone, r.statusCode, r.json().error.fields]).toEqual([
          phone,
          422,
          [{ name: "phone", reason: "phoneTaken" }],
        ]);
      }
      expect(await accounts(`${sub}@example.tn`)).toEqual([]);
    }
  });

  it("without a proof of the phone, a light phone answers invalid like a free one (RV-22)", async () => {
    freshIp();
    const phone = nextPhone();
    await lightAccount(phone);
    const sub = nextSub();
    const r = await google({
      credential: await idToken({ sub, email: `${sub}@example.tn` }),
      phone,
      phone_check_id: crypto.randomUUID(),
      terms_accepted: true,
    });
    expect([r.statusCode, r.json().error.fields]).toEqual([
      422,
      [{ name: "phone_check_id", reason: "invalid" }],
    ]);
    expect(
      (await q("select google_sub from core.accounts where phone_e164 = $1", [phone])).rows[0]
        .google_sub,
    ).toBeNull();
  });
});

describe("GH-212 T07 R103: a known e-mail joins its account after the SMS code", () => {
  it("first call sends the code to the stored phone (422 linkCodeRequired); a wrong code 422 wrong; the right one joins (no duplicate)", async () => {
    freshIp();
    const email = `Join-${nextSub()}@Example.tn`;
    const acc = await phoneAccount(email);
    // BOR7: an account that staff made was never proved; the code of the join proves it (R102)
    await q("update core.accounts set phone_verified_at = null where id = $1", [acc.id]);
    const sub = nextSub();
    const credential = await idToken({ sub, email: email.toLowerCase() });
    const first = await google({ credential });
    expect([first.statusCode, first.json().error.fields]).toEqual([
      422,
      [{ name: "credential", reason: "linkCodeRequired" }],
    ]);
    expect(first.headers["set-cookie"]).toBeUndefined();
    for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
    const code = sms.codeFor(acc.phone);
    const bad = await google({ credential, link_code: code === "000000" ? "111111" : "000000" });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.fields[0]).toMatchObject({ name: "link_code", reason: "wrong" });
    expect(bad.json().error.fields[0].details.attempts_left).toBeGreaterThan(0);
    expect((await accounts(email))[0].google_sub).toBeNull();
    const ok = await google({ credential, link_code: code });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().account_id).toBe(acc.id);
    const rows = await accounts(email);
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ id: acc.id, google_sub: sub, locale: "ar" });
    const proved = await q("select phone_verified_at from core.accounts where id = $1", [acc.id]);
    expect(proved.rows[0].phone_verified_at).not.toBeNull();
    // joined: the next Google sign-in needs no code
    expect((await google({ credential: await idToken({ sub, email }) })).statusCode).toBe(201);
    // the code is used once: the same e-mail with a fresh identity and the used code finds no code (review S3)
    const reuse = await google({
      credential: await idToken({ sub: nextSub(), email }),
      link_code: code,
    });
    expect(reuse.statusCode).toBe(422);
  });

  it("R102 BO-10: the join proves the phone the code went to; a phone changed in between is refused and not marked", async () => {
    const acc = await phoneAccount(`moved-${nextSub()}@example.tn`);
    const moved = nextPhone();
    await q("update core.accounts set phone_verified_at = null, phone_e164 = $2 where id = $1", [
      acc.id,
      moved,
    ]);
    const email = (await q("select email from core.accounts where id = $1", [acc.id])).rows[0]
      .email;
    await expect(
      q("select core.link_google($1, $2, $3, $4, now())", [acc.id, acc.phone, nextSub(), email]),
    ).rejects.toMatchObject({ code: "23514" });
    const after = await q("select google_sub, phone_verified_at from core.accounts where id = $1", [
      acc.id,
    ]);
    expect(after.rows[0]).toEqual({ google_sub: null, phone_verified_at: null });
  });

  it("review S2: a code sent for one Google identity does not join another with the same e-mail", async () => {
    freshIp();
    const email = `two-${nextSub()}@example.tn`;
    const acc = await phoneAccount(email);
    const g1 = await idToken({ sub: nextSub(), email });
    expect((await google({ credential: g1 })).statusCode).toBe(422);
    for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
    const code = sms.codeFor(acc.phone);
    const g2 = await google({
      credential: await idToken({ sub: nextSub(), email }),
      link_code: code,
    });
    expect([g2.statusCode, g2.json().error.fields[0]]).toEqual([
      422,
      expect.objectContaining({ name: "link_code", reason: "noCode" }),
    ]);
    expect((await accounts(email))[0].google_sub).toBeNull();
    // the right identity still joins with its code
    expect((await google({ credential: g1, link_code: code })).statusCode).toBe(201);
  });

  it("review B1: an account already joined to another Google identity is refused before any SMS (422 otherGoogleAccount)", async () => {
    freshIp();
    const email = `joined-${nextSub()}@example.tn`;
    const acc = await phoneAccount(email);
    await q("update core.accounts set google_sub = $1 where id = $2", [nextSub(), acc.id]);
    const outbox = (await q("select count(*)::int as n from core.outbox")).rows[0].n;
    const r = await google({ credential: await idToken({ sub: nextSub(), email }) });
    expect([r.statusCode, r.json().error.fields]).toEqual([
      422,
      [{ name: "credential", reason: "otherGoogleAccount" }],
    ]);
    expect((await q("select count(*)::int as n from core.outbox")).rows[0].n).toBe(outbox);
  });

  it("a merchant joins and gets a merchant session", async () => {
    freshIp();
    const email = `shop-${nextSub()}@example.tn`;
    const acc = await phoneAccount(email, "merchant");
    const credential = await idToken({ sub: nextSub(), email });
    expect((await google({ credential })).statusCode).toBe(422);
    for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
    const ok = await google({ credential, link_code: sms.codeFor(acc.phone) });
    expect([ok.statusCode, ok.json().kind]).toEqual([201, "merchant"]);
  });
});

describe("GH-212 R103: refusals", () => {
  it("GH-192: POST /v1/sessions/google with no cookie needs an allowed Origin and JSON: 403 ACCESS_DENIED before any token check, nothing written", async () => {
    freshIp();
    const accountCount = async () =>
      Number((await q("select count(*) as n from core.accounts")).rows[0].n);
    const before = await accountCount();
    const body = { credential: "not-a-token" }; // a token check would answer 401/422, never 403
    const none = await app.inject({
      method: "POST",
      url: "/v1/sessions/google",
      remoteAddress: currentIp,
      payload: body,
    });
    const foreign = await call("POST", "/v1/sessions/google", {
      body,
      headers: { origin: "https://evil.example" },
    });
    const form = await app.inject({
      method: "POST",
      url: "/v1/sessions/google",
      remoteAddress: currentIp,
      payload: new URLSearchParams(body).toString(),
      headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    });
    // SEC1: a body that is not JSON is 415
    expect([form.statusCode, form.headers["set-cookie"]]).toEqual([415, undefined]);
    for (const r of [none, foreign] as unknown as Res[])
      expect([r.statusCode, r.json().error.code, r.headers["set-cookie"]]).toEqual([
        403,
        "ACCESS_DENIED",
        undefined,
      ]);
    expect(await accountCount()).toBe(before);
  });

  it("the join purpose is internal: the public phone-check routes refuse googleLink (400)", async () => {
    freshIp();
    const phone = nextPhone();
    for (const url of ["/v1/phone-checks", "/v1/phone-checks/verify"]) {
      const r = await call("POST", url, { body: { phone, purpose: "googleLink", code: "123456" } });
      expect([url, r.statusCode]).toEqual([url, 400]);
    }
  });

  it("staff and drivers (403): nothing sent, nothing written", async () => {
    for (const role of ["agent", "admin", "driver"]) {
      freshIp();
      const email = `${role}-${nextSub()}@example.tn`;
      await q(
        `insert into core.accounts (kind, role, full_name, email, phone_e164) values ('staff', $1, 'Staff Test', $2, $3)`,
        [role, email, nextPhone()],
      );
      const outbox = (await q("select count(*)::int as n from core.outbox")).rows[0].n;
      const r = await google({ credential: await idToken({ sub: nextSub(), email }) });
      expect([role, r.statusCode]).toEqual([role, 403]);
      expect((await q("select count(*)::int as n from core.outbox")).rows[0].n).toBe(outbox);
      expect((await accounts(email))[0].google_sub).toBeNull();
    }
  });

  it("a bad token is 401 credential invalidCredentials; an unverified e-mail too", async () => {
    freshIp();
    for (const credential of [
      "nope",
      await idToken({ sub: nextSub(), email: "a@example.tn", email_verified: false }),
      await idToken({ sub: nextSub(), email: "a@example.tn", aud: "other" }),
    ]) {
      const r = await google({ credential });
      expect([r.statusCode, r.json().error.fields]).toEqual([
        401,
        [{ name: "credential", reason: "invalidCredentials" }],
      ]);
    }
  });

  it("503 when Google's keys cannot be read, or when no client ID is configured", async () => {
    class Down extends GoogleVerifier {
      override async verify(): Promise<never> {
        throw new GoogleUnavailable();
      }
    }
    for (const g of [new Down(), undefined]) {
      const other = await build(g);
      try {
        freshIp();
        const r = await call("POST", "/v1/sessions/google", {
          body: { credential: "x" },
          app: other,
        });
        expect(r.statusCode).toBe(503);
      } finally {
        await other.close();
      }
    }
  });

  it("is limited per IP (429 with Retry-After)", async () => {
    freshIp();
    for (let i = 0; i < LIMITS.signInPerIp.limit; i += 1)
      expect((await google({ credential: "nope" })).statusCode).toBe(401);
    const r = await google({ credential: "nope" });
    expect(r.statusCode).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("a session sent with the sign-in is ended (no fixation)", async () => {
    freshIp();
    const sub = nextSub();
    const phone = nextPhone();
    const check = await verifiedCheck(phone, "googlePhone");
    const first = cookieOf(
      await google({
        credential: await idToken({ sub, email: `${sub}@example.tn` }),
        phone,
        phone_check_id: check,
        terms_accepted: true,
      }),
    );
    const again = await call("POST", "/v1/sessions/google", {
      body: { credential: await idToken({ sub, email: `${sub}@example.tn` }) },
      headers: { cookie: `session=${first}` },
    });
    expect(again.statusCode).toBe(201);
    expect(cookieOf(again)).not.toBe(first);
    expect(await new SessionStore(redis).get(first)).toBeNull();
  });
});

describe("#213 T07 R103: an e-mail nobody proved neither blocks a Google sign-up nor joins", () => {
  const proofOf = async (id: string) =>
    (await q("select email, email_verified_at, google_sub from core.accounts where id = $1", [id]))
      .rows[0];

  it("a new account and a claimed light account both take the typed e-mail, which is then proved; no code, no SMS", async () => {
    for (const light of [false, true]) {
      freshIp();
      const email = `typed-${nextSub()}@example.tn`;
      const holder = await phoneAccount(email.toUpperCase(), "customer", false);
      const phone = nextPhone();
      const lightId = light ? await lightAccount(phone) : null;
      const check = await verifiedCheck(phone, "googlePhone");
      const sub = nextSub();
      const credential = await idToken({ sub, email });
      const outbox = (await q("select count(*)::int as n from core.outbox")).rows[0].n;
      const before = await google({ credential });
      expect(before.json().error.fields).toEqual([
        { name: "phone_check_id", reason: "phoneRequired" },
      ]);
      expect((await q("select count(*)::int as n from core.outbox")).rows[0].n).toBe(outbox);
      const ok = await google({ credential, phone, phone_check_id: check, terms_accepted: true });
      expect([ok.statusCode, ok.json().email, ok.json().email_verified]).toEqual([
        201,
        email,
        true,
      ]);
      if (lightId) expect(ok.json().account_id).toBe(lightId);
      expect(ok.json().account_id).not.toBe(holder.id);
      expect(await proofOf(holder.id)).toEqual({
        email: null,
        email_verified_at: null,
        google_sub: null,
      });
      expect((await accounts(email)).length).toBe(1);
    }
  });

  it("the database refuses to join a typed e-mail (core.link_google)", async () => {
    freshIp();
    const email = `nojoin-${nextSub()}@example.tn`;
    const acc = await phoneAccount(email, "customer", false);
    await expect(
      q("select core.link_google($1, $2, $3, $4, now())", [acc.id, acc.phone, nextSub(), email]),
    ).rejects.toMatchObject({ code: "23514" });
    expect((await proofOf(acc.id)).google_sub).toBeNull();
  });
});

describe("SEC4 R103 T07: a Google token opens one session", () => {
  const refused = [401, [{ name: "credential", reason: "invalidCredentials" }]];
  const answer = (r: Res) => [r.statusCode, r.json().error?.fields];
  const queued = async () =>
    (await q("select count(*)::int as n from core.outbox")).rows[0].n as number;

  it("SEC4 R103 T07 a sign-up: the calls before it use the same token, none after it", async () => {
    freshIp();
    const [phone, sub] = [nextPhone(), nextSub()];
    const credential = await idToken({ sub, email: `${sub}@example.tn` });
    expect((await google({ credential })).json().error.fields[0].reason).toBe("phoneRequired");
    const body = {
      credential,
      phone,
      phone_check_id: await verifiedCheck(phone, "googlePhone"),
      terms_accepted: true,
    };
    expect((await google(body)).statusCode).toBe(201);
    expect(answer(await google(body))).toEqual(refused);
    // the same token, its signature spelled another way (the last character holds 4 bits that say nothing): still valid, still used
    const last = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(
      credential.at(-1)!,
    );
    const spelled =
      credential.slice(0, -1) +
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"[last ^ 1];
    expect((await new JoseGoogleVerifier([CLIENT], keys).verify(spelled)).sub).toBe(sub);
    expect(answer(await google({ credential: spelled }))).toEqual(refused);
    // kept no longer than the token
    const ttls = await Promise.all(
      (await redis.keys("rl:google-token:*")).map((key) => redis.pttl(key)),
    );
    for (const ttl of ttls) expect(ttl > 0 && ttl <= 3_600_000).toBe(true);
    // a new token of the same person works
    expect(
      (await google({ credential: await idToken({ sub, email: `${sub}@example.tn` }) })).statusCode,
    ).toBe(201);
  });

  it("SEC4 R103 T07 a known identity: of several calls at once with one token, one gets a session", async () => {
    freshIp();
    const [phone, sub] = [nextPhone(), nextSub()];
    const email = `${sub}@example.tn`;
    await q("select core.create_google_account('Sami Test', $1, $2, $3, 'fr', now())", [
      phone,
      email,
      sub,
    ]);
    const credential = await idToken({ sub, email });
    const all = await Promise.all(Array.from({ length: 5 }, () => google({ credential })));
    expect(all.map((r) => r.statusCode).sort()).toEqual([201, 401, 401, 401, 401]);
  });

  it("SEC4 R103 T07 a join: a wrong code does not use the token up, the right one does, and it sends no SMS after", async () => {
    freshIp();
    const sub = nextSub();
    const email = `${sub}@example.tn`;
    const { phone } = await phoneAccount(email);
    const credential = await idToken({ sub, email });
    await nextCodeMinute(redis);
    expect((await google({ credential })).json().error.fields[0].reason).toBe("linkCodeRequired");
    for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
    const code = sms.codeFor(phone);
    const wrong = code === "000000" ? "111111" : "000000";
    expect((await google({ credential, link_code: wrong })).json().error.fields[0].reason).toBe(
      "wrong",
    );
    expect((await google({ credential, link_code: code })).statusCode).toBe(201);
    const before = await queued();
    expect(answer(await google({ credential }))).toEqual(refused);
    expect(await queued()).toBe(before);
  });

  it("SEC4 R103 an e-mail that other accounts only typed: no code to their phones, and the new account takes it from all", async () => {
    freshIp();
    const sub = nextSub();
    const email = `${sub}@example.tn`;
    const typed = [
      await phoneAccount(email, "customer", false),
      await phoneAccount(email, "merchant", false),
    ];
    const credential = await idToken({ sub, email });
    const [before, sent] = [await queued(), sms.sent.length];
    expect((await google({ credential })).json().error.fields).toEqual([
      { name: "phone_check_id", reason: "phoneRequired" },
    ]);
    expect([await queued(), sms.sent.length]).toEqual([before, sent]);
    const phone = nextPhone();
    const made = await google({
      credential,
      phone,
      phone_check_id: await verifiedCheck(phone, "googlePhone"),
      terms_accepted: true,
    });
    expect(made.json()).toMatchObject({ email, email_verified: true, password_set: false });
    expect((await accounts(email)).map((a) => a.google_sub)).toEqual([sub]);
    for (const t of typed)
      expect(
        (await q("select email, status from core.accounts where phone_e164 = $1", [t.phone])).rows,
      ).toEqual([{ email: null, status: "active" }]);
  });
});
