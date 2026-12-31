import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { LIMITS } from "../auth/auth.service.ts";
import { Keys } from "../auth/crypto.ts";
import { runSmsOutbox } from "../auth/outbox-worker.ts";
import { Passwords } from "../auth/password.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { SmsSender } from "../auth/sms.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { enrol } from "../driver/enrol-cli.ts";
import { driverOptions } from "../driver/wiring.ts";
import { meOptions } from "../me/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { stagingEnrol, nextCodeMinute, startRedis, startTestDb, type TestDb } from "./harness.ts";

// APP-01: the Android client app's sign-in (POST /v1/app/sessions) and its bearer session, over HTTP. Fake names and phones.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const PASSWORD = "correct horse battery";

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
let migrator: pg.Client;
let deadlockRetries = 0;
let app: NestFastifyApplication;
const sms = new CaptureSms();
const passwords = new Passwords();
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 6, undefined, undefined, undefined, () => {
    deadlockRetries += 1;
    return 25;
  });
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  migrator = new pg.Client({ connectionString: testDb.url("fastgo_migrator") });
  await migrator.connect();
  await stagingEnrol(testDb.superClient);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10, 36)}, true),
       ($2, 'Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1, 36)}, true)`,
    [randomUUID(), randomUUID()],
  );
  const deps = { db: appDb, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 6), passwords };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions({ ...deps, webUrl: "https://app.gofast.example", guest: auth.csrf }),
    driverOptions(deps),
    meOptions(deps),
  );
  app = await createApp(
    { trustProxy: false },
    { ...auth, controllers: merged.controllers, providers: merged.providers },
  );
}, 240_000);

afterAll(async () => {
  await app?.close();
  await appDb?.close();
  await workerDb?.close();
  await migrator?.end();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

type Res = {
  statusCode: number;
  headers: Record<string, unknown>;
  body: string;
  json: () => any; // eslint-disable-line @typescript-eslint/no-explicit-any
};
let ipSeq = 0;
let ip = "10.30.0.1";
const freshIp = () => {
  ipSeq += 1;
  return (ip = `10.30.${Math.floor(ipSeq / 250)}.${ipSeq % 250}`);
};
const call = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  opts: {
    body?: unknown;
    bearer?: string;
    cookie?: string;
    key?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: ip,
    payload: opts.body as object | undefined,
    // the app's native requests carry no Origin and no cookie
    headers: {
      ...(opts.bearer !== undefined ? { authorization: `Bearer ${opts.bearer}` } : {}),
      ...(opts.cookie ? { cookie: `session=${opts.cookie}`, origin: ORIGIN } : {}),
      ...(opts.key ? { "idempotency-key": opts.key } : {}),
      ...opts.headers,
    },
  }) as unknown as Promise<Res>;

let phoneSeq = 0;
const nextPhone = () => `+2162${String(7000000 + (phoneSeq += 1))}`;

async function proof(
  phone: string,
  purpose: "appSignIn" | "signUp" | "order" | "reset",
): Promise<string> {
  freshIp();
  await nextCodeMinute(redis);
  const sent = await call("POST", "/v1/phone-checks", { body: { phone, purpose } });
  expect(sent.statusCode, sent.body).toBe(202);
  for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
  const ok = await call("POST", "/v1/phone-checks/verify", {
    body: { phone, purpose, code: sms.codeFor(phone) },
  });
  expect(ok.statusCode, ok.body).toBe(200);
  return ok.json().phone_check_id as string;
}

const signIn = (phone: string, check: string, over: Record<string, unknown> = {}) =>
  call("POST", "/v1/app/sessions", {
    body: { phone, phone_check_id: check, locale: "ar", terms_accepted: true, ...over },
  });

async function appSession(phone: string) {
  const res = await signIn(phone, await proof(phone, "appSignIn"));
  expect(res.statusCode, res.body).toBe(201);
  return { token: res.json().session_token as string, me: res.json().me };
}

const accountsOf = async (phone: string) =>
  (
    await q(
      `select id, role, status, full_name, password_hash, google_sub, locale, phone_verified_at, terms_accepted_at
         from core.accounts where phone_e164 = $1`,
      [phone],
    )
  ).rows;

/** A password account made by the website's sign-up: its cookie and phone. */
async function webAccount(kind: "customer" | "merchant" = "customer") {
  const phone = nextPhone();
  const res = await call("POST", "/v1/accounts", {
    headers: { origin: ORIGIN },
    body: {
      kind,
      name: "Client Test",
      phone,
      phone_check_id: await proof(phone, "signUp"),
      password: PASSWORD,
      locale: "fr",
      terms_accepted: true,
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  const cookie = [res.headers["set-cookie"]]
    .flat()
    .join(";")
    .match(/session=([^;]+)/)![1]!;
  return { phone, cookie, userId: res.json().user_id as string };
}

async function orderBody(phone: string, over: Record<string, unknown> = {}) {
  const quote = await call("POST", "/v1/quotes", {
    body: {
      service: "standard",
      parcel_type: "small",
      parcels: [{ weight_g: 1000 }],
      departure: { text: "12 Rue du Test", pin: { x: 10.05, y: 36.05 } },
      arrival: { text: "34 Avenue du Test", pin: { x: 10.15, y: 36.05 } },
    },
  });
  expect(quote.statusCode, quote.body).toBe(201);
  const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
  return {
    quote_id: quote.json().id,
    accepted_total_millimes: quote.json().total_millimes,
    sender: {
      name: "Expéditeur Test",
      phone,
      address: { text: "12 Rue du Test", pin: { x: 10.05, y: 36.05 } },
      slot: { start_at: at(24), end_at: at(26) },
    },
    recipient: {
      name: "Destinataire Test",
      phone: "+21620999001",
      address: { text: "34 Avenue du Test", pin: { x: 10.15, y: 36.05 } },
      instructions: "",
      sms_locale: "fr",
      save: false,
    },
    parcel: {
      type: "small",
      parcels: [{ weight_g: 1000 }],
      content: "Documents",
      fragile: false,
      packaging: false,
    },
    service: { code: "standard" },
    payment_mode: "cashPickup",
    terms_accepted: true,
    ...over,
  };
}

const guestOrder = async (phone: string) => {
  const body = await orderBody(phone, { phone_check_id: await proof(phone, "order") });
  const res = await call("POST", "/v1/orders", {
    body,
    key: randomUUID(),
    headers: { origin: ORIGIN },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
};

const ids = (res: Res) => (res.json().items as { id: string }[]).map((o) => o.id);

describe("APP-01: POST /v1/app/sessions", () => {
  it("APP-01 a new phone makes one light account (no name, no password), signs it in with a token and no cookie", async () => {
    const phone = nextPhone();
    const res = await signIn(phone, await proof(phone, "appSignIn"));
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.json().session_token).toMatch(/^[A-Za-z0-9_-]{20,100}$/);
    expect(res.json().me).toMatchObject({
      kind: "customer",
      phone,
      name: null,
      locale: "ar",
      phone_verified: true,
    });
    const rows = await accountsOf(phone);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      role: "individual",
      status: "active",
      full_name: null,
      password_hash: null,
      google_sub: null,
      locale: "ar",
    });
    expect(rows[0].phone_verified_at).not.toBeNull();
    expect(rows[0].terms_accepted_at).not.toBeNull();
  });

  it("APP-01 a password account signs in to the same account and keeps its password, name, language and times", async () => {
    const who = await webAccount();
    const before = await accountsOf(who.phone);
    const { me } = await appSession(who.phone);
    expect(me).toMatchObject({ user_id: who.userId, name: "Client Test", locale: "fr" });
    expect(await accountsOf(who.phone)).toEqual(before);
  });

  it("APP-01 the light account of a guest order signs in with its orders; the website sign-up can still claim it", async () => {
    const phone = nextPhone();
    const order = await guestOrder(phone);
    const { token, me } = await appSession(phone);
    expect(await accountsOf(phone)).toHaveLength(1);
    expect((await accountsOf(phone))[0].terms_accepted_at).not.toBeNull();
    expect(ids(await call("GET", "/v1/orders", { bearer: token }))).toEqual([order]);
    const claim = await call("POST", "/v1/accounts", {
      headers: { origin: ORIGIN },
      body: {
        kind: "customer",
        name: "Client Réel",
        phone,
        phone_check_id: await proof(phone, "signUp"),
        password: PASSWORD,
        locale: "fr",
        terms_accepted: true,
      },
    });
    expect(claim.statusCode, claim.body).toBe(201);
    expect(claim.json().user_id).toBe(me.user_id);
    // the claim ends the older sessions, the app's too
    expect((await call("GET", "/v1/me", { bearer: token })).statusCode).toBe(401);
  });

  it("APP-01 a light account made by the app takes a guest order afterwards", async () => {
    const phone = nextPhone();
    const { token } = await appSession(phone);
    const order = await guestOrder(phone);
    expect(await accountsOf(phone)).toHaveLength(1);
    expect(ids(await call("GET", "/v1/orders", { bearer: token }))).toEqual([order]);
  });

  const nameOf = async (phone: string) => (await accountsOf(phone))[0].full_name as string | null;

  /** The order is delivered (by hand) and invoiced: the buyer as written on the invoice. */
  async function invoicedBuyer(orderId: string) {
    await q("begin");
    await q("set local session_replication_role = replica");
    await q("update core.orders set status = 'delivered' where id = $1", [orderId]);
    await q("commit");
    await q("select gestion.issue_invoice($1, now())", [orderId]);
    return (
      await q("select buyer_name from gestion.invoices where source_order_id = $1", [orderId])
    ).rows[0].buyer_name as string;
  }

  it("APP-01 the first guest order names an account the app made, and its invoice", async () => {
    const phone = nextPhone();
    await appSession(phone);
    expect(await nameOf(phone)).toBeNull();
    const order = await guestOrder(phone);
    expect(await nameOf(phone)).toBe("Expéditeur Test");
    expect(await invoicedBuyer(order)).toBe("Expéditeur Test");
  });

  it("APP-01 the first order with the bearer names it too, and never renames it", async () => {
    const phone = nextPhone();
    const { token } = await appSession(phone);
    const place = async (name: string) => {
      const body = await orderBody(phone);
      body.sender.name = name;
      const res = await call("POST", "/v1/orders", { body, bearer: token, key: randomUUID() });
      expect(res.statusCode, res.body).toBe(201);
      return res.json().id as string;
    };
    const first = await place("  Premier Expéditeur ");
    await place("Autre Nom");
    expect(await nameOf(phone)).toBe("Premier Expéditeur");
    expect(await invoicedBuyer(first)).toBe("Premier Expéditeur");
  });

  it("APP-01 an order sent for someone else does not name the account after them", async () => {
    const [phone, other] = [nextPhone(), nextPhone()];
    const { token } = await appSession(phone);
    const place = async (sender: string, name: string, extra = {}) => {
      const body = await orderBody(sender, extra);
      body.sender.name = name;
      const res = await call("POST", "/v1/orders", { body, bearer: token, key: randomUUID() });
      expect(res.statusCode, res.body).toBe(201);
    };
    await place(other, "Une Autre Personne", { phone_check_id: await proof(other, "order") });
    expect(await nameOf(phone)).toBeNull();
    await place(phone, "Titulaire Test");
    expect(await nameOf(phone)).toBe("Titulaire Test");
  });

  it("APP-01 a phone order typed by an agent names the account too, and its invoice", async () => {
    const phone = nextPhone();
    const { me } = await appSession(phone);
    const agent = (
      await q(
        `insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'agent', 'Agent Test', $1)
         returning id, extract(epoch from sessions_valid_from)::text as valid_from`,
        [nextPhone()],
      )
    ).rows[0];
    const cookie = await new SessionStore(redis).create(agent.id, true, agent.valid_from);
    const body = await orderBody(phone, { customer_id: me.user_id });
    const res = await call("POST", "/v1/orders", { body, cookie, key: randomUUID() });
    expect(res.statusCode, res.body).toBe(201);
    expect(await nameOf(phone)).toBe("Expéditeur Test");
    expect(await invoicedBuyer(res.json().id)).toBe("Expéditeur Test");
  });

  it("APP-01 #566 several agents order at once for the same account with no name: all served, no deadlock", async () => {
    const cookies: string[] = [];
    // #679: one connection, so one query at a time.
    for (let i = 0; i < 5; i += 1) {
      const agent = (
        await q(
          `insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'agent', 'Agent Test', $1)
           returning id, extract(epoch from sessions_valid_from)::text as valid_from`,
          [nextPhone()],
        )
      ).rows[0];
      cookies.push(await new SessionStore(redis).create(agent.id, true, agent.valid_from));
    }
    // The one retry after a deadlock can hide it from the answers, so the retries are counted too.
    const before = deadlockRetries;
    const answers: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      const phone = nextPhone();
      const { me } = await appSession(phone);
      const bodies = await Promise.all(
        cookies.map(() => orderBody(phone, { customer_id: me.user_id })),
      );
      // The customer's row is held until every agent waits for it, so that they all go at the same instant.
      await q("begin");
      const held = await q("select 1 from core.accounts where id = $1 for update", [me.user_id]);
      expect(held.rowCount).toBe(1);
      const sent = cookies.map((cookie, i) =>
        call("POST", "/v1/orders", { body: bodies[i], cookie, key: randomUUID() }),
      );
      // One transaction sees one copy of the activity: it is dropped before each look.
      const waiting = async () => {
        await q("select pg_stat_clear_snapshot()");
        const r = await q(
          "select count(*)::int as n from pg_stat_activity where usename = 'fastgo_app' and wait_event_type = 'Lock'",
        );
        return r.rows[0].n as number;
      };
      await expect.poll(waiting, { timeout: 10_000 }).toBe(cookies.length);
      await q("commit");
      answers.push(...(await Promise.all(sent)).map((r) => r.statusCode));
      expect(await nameOf(phone)).toBe("Expéditeur Test");
    }
    expect({ answers, retries: deadlockRetries - before }).toEqual({
      answers: Array(15).fill(201),
      retries: 0,
    });
  });

  it("APP-01 an order keeps the name an account already has", async () => {
    const who = await webAccount();
    const { token } = await appSession(who.phone);
    const res = await call("POST", "/v1/orders", {
      body: await orderBody(who.phone),
      bearer: token,
      key: randomUUID(),
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(await nameOf(who.phone)).toBe("Client Test");
  });

  it("APP-01 a Google account (no password) signs in and keeps its identity", async () => {
    const phone = nextPhone();
    await q("select core.create_google_account('Sami Test', $1, $2, $3, 'en', now())", [
      phone,
      "app-google@example.tn",
      "google-sub-app",
    ]);
    const { me } = await appSession(phone);
    expect(me).toMatchObject({ google: true, locale: "en", name: "Sami Test" });
    expect((await accountsOf(phone))[0].google_sub).toBe("google-sub-app");
  });

  it("APP-01 a merchant, a driver, staff and a closed staff account answer 422 notCustomer; nothing changes, the proof stays", async () => {
    const merchant = await webAccount("merchant");
    const driverPhone = nextPhone();
    await enrol(
      migrator,
      new Keys(SECRET),
      passwords,
      { name: "Karim Test", phone: driverPhone, label: "Phone" },
      "4821",
    );
    const staffPhone = nextPhone();
    const closedPhone = nextPhone();
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164) values ('staff', 'agent', 'Agent Test', $1)`,
      [staffPhone],
    );
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, status, closed_at)
       values ('staff', 'admin', 'Ancien Test', $1, 'closed', now())`,
      [closedPhone],
    );
    for (const phone of [merchant.phone, driverPhone, staffPhone, closedPhone]) {
      const before = await accountsOf(phone);
      const check = await proof(phone, "appSignIn");
      for (let i = 0; i < 2; i += 1) {
        const res = await signIn(phone, check);
        expect([res.statusCode, res.json().error.fields], phone).toEqual([
          422,
          [{ name: "phone", reason: "notCustomer" }],
        ]);
      }
      expect(await accountsOf(phone)).toEqual(before);
    }
  });

  it("APP-01 nothing is said about the account before the code: a wrong proof answers invalid for a merchant as for a new phone", async () => {
    const merchant = await webAccount("merchant");
    for (const phone of [merchant.phone, nextPhone()]) {
      freshIp();
      const res = await signIn(phone, randomUUID());
      expect([res.statusCode, res.json().error.fields]).toEqual([
        422,
        [{ name: "phone_check_id", reason: "invalid" }],
      ]);
    }
  });

  it("APP-01 a check of another purpose or of another phone is refused and makes no account", async () => {
    const phone = nextPhone();
    const other = nextPhone();
    for (const check of [await proof(phone, "signUp"), await proof(other, "appSignIn")]) {
      const res = await signIn(phone, check);
      expect([res.statusCode, res.json().error.fields]).toEqual([
        422,
        [{ name: "phone_check_id", reason: "invalid" }],
      ]);
    }
    expect(await accountsOf(phone)).toHaveLength(0);
  });

  it("APP-01 a proof is used once, also by two calls at the same moment", async () => {
    const phone = nextPhone();
    const check = await proof(phone, "appSignIn");
    const both = await Promise.all([signIn(phone, check), signIn(phone, check)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    expect((await signIn(phone, check)).statusCode).toBe(422);
    const rows = await accountsOf(phone);
    expect(rows).toHaveLength(1);
    expect(await redis.scard(`sess-by:${rows[0].id}`)).toBe(1);
  });

  it("APP-01 two proofs of the same new phone at once: both sign in, to one account", async () => {
    const phone = nextPhone();
    const first = await proof(phone, "appSignIn");
    const second = await proof(phone, "appSignIn");
    const both = await Promise.all([signIn(phone, first), signIn(phone, second)]);
    expect(both.map((r) => r.statusCode)).toEqual([201, 201]);
    expect(both[0]!.json().me.user_id).toBe(both[1]!.json().me.user_id);
    expect(await accountsOf(phone)).toHaveLength(1);
  });

  it("APP-01 calls are limited per IP (429); the terms and the fields are checked (400)", async () => {
    freshIp();
    const phone = nextPhone();
    for (const over of [{ terms_accepted: false }, { locale: "de" }, { extra: 1 }])
      expect((await signIn(phone, randomUUID(), over)).statusCode).toBe(400);
    freshIp();
    for (let i = 0; i < LIMITS.signInPerIp.limit; i += 1)
      expect((await signIn(phone, randomUUID())).statusCode).toBe(422);
    const res = await signIn(phone, randomUUID());
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBeDefined();
  });
});

describe("APP-01: the customer bearer", () => {
  it("APP-01 reads its own profile and orders only, and places an order without an Origin", async () => {
    const other = nextPhone();
    const theirs = await guestOrder(other);
    const phone = nextPhone();
    const { token, me } = await appSession(phone);
    const placed = await call("POST", "/v1/orders", {
      body: await orderBody(phone),
      bearer: token,
      key: randomUUID(),
    });
    expect(placed.statusCode, placed.body).toBe(201);
    expect(placed.headers["set-cookie"]).toBeUndefined();
    expect((await call("GET", "/v1/me", { bearer: token })).json().user_id).toBe(me.user_id);
    expect(ids(await call("GET", "/v1/orders", { bearer: token }))).toEqual([placed.json().id]);
    expect((await call("GET", `/v1/orders/${theirs}`, { bearer: token })).statusCode).toBe(404);
    expect(
      (await call("PATCH", "/v1/me", { bearer: token, body: { name: "Nom Test" } })).statusCode,
    ).toBe(200);
  });

  it("APP-01 createOrder with an Authorization header that is no live session is 401, never the guest path", async () => {
    const phone = nextPhone();
    const body = await orderBody(phone, { phone_check_id: await proof(phone, "order") });
    for (const authorization of [`Bearer ${"x".repeat(43)}`, "Bearer ", "Token abc"]) {
      const res = await call("POST", "/v1/orders", {
        body,
        key: randomUUID(),
        headers: { origin: ORIGIN, authorization },
      });
      expect(res.statusCode, authorization).toBe(401);
    }
    expect(await accountsOf(phone)).toHaveLength(0);
  });

  it("APP-01 the staging wall's Basic header leaves the website's cookie and guest order as they are", async () => {
    const who = await webAccount();
    const basic = { authorization: "Basic dXNlcjpwYXNz" };
    expect((await call("GET", "/v1/me", { cookie: who.cookie, headers: basic })).statusCode).toBe(
      200,
    );
    const phone = nextPhone();
    const res = await call("POST", "/v1/orders", {
      body: await orderBody(phone, { phone_check_id: await proof(phone, "order") }),
      key: randomUUID(),
      headers: { origin: ORIGIN, ...basic },
    });
    expect(res.statusCode, res.body).toBe(201);
  });

  it("APP-01 kinds do not cross: bearer as cookie, cookie id as bearer, driver bearer, customer bearer on a driver route; nothing is ended", async () => {
    const who = await webAccount();
    const { token } = await appSession(who.phone);
    expect((await call("GET", "/v1/me", { cookie: token })).statusCode).toBe(401);
    expect((await call("GET", "/v1/me", { bearer: who.cookie })).statusCode).toBe(401);
    expect((await call("GET", "/v1/driver/session", { bearer: token })).statusCode).toBe(401);
    const driverPhone = nextPhone();
    const done = await enrol(
      migrator,
      new Keys(SECRET),
      passwords,
      { name: "Sana Test", phone: driverPhone, label: "Phone" },
      "4821",
    );
    const { device, valid_from } = (
      await q(
        `select d.id as device, extract(epoch from a.sessions_valid_from)::text as valid_from
           from core.driver_devices d join core.accounts a on a.id = d.driver_id where d.driver_id = $1`,
        [done.driverId],
      )
    ).rows[0];
    const driver = await new SessionStore(redis).create(done.driverId, true, valid_from, {
      deviceId: device,
      bearer: true,
    });
    expect((await call("GET", "/v1/me", { bearer: driver })).statusCode).toBe(401);
    expect((await call("GET", "/v1/orders", { bearer: driver })).statusCode).toBe(401);
    // every one of the three sessions still works where it belongs
    expect((await call("GET", "/v1/me", { bearer: token })).statusCode).toBe(200);
    expect((await call("GET", "/v1/me", { cookie: who.cookie })).statusCode).toBe(200);
    expect((await call("GET", "/v1/driver/session", { bearer: driver })).statusCode).toBe(200);
  });

  it("APP-01 sign-out ends it at once and leaves the other sessions of the account", async () => {
    const who = await webAccount();
    const { token } = await appSession(who.phone);
    expect((await call("DELETE", "/v1/sessions", { bearer: token })).statusCode).toBe(204);
    expect((await call("GET", "/v1/me", { bearer: token })).statusCode).toBe(401);
    expect((await call("GET", "/v1/me", { cookie: who.cookie })).statusCode).toBe(200);
  });

  it("APP-01 a password reset ends it", async () => {
    const who = await webAccount();
    const { token } = await appSession(who.phone);
    const check = await proof(who.phone, "reset");
    const reset = await call("POST", "/v1/password-resets", {
      body: { phone: who.phone, phone_check_id: check, new_password: "another long passphrase" },
    });
    expect(reset.statusCode, reset.body).toBe(204);
    expect((await call("GET", "/v1/me", { bearer: token })).statusCode).toBe(401);
  });

  it("APP-01 a closed account: the token is dead, and the phone starts a new account", async () => {
    const phone = nextPhone();
    const { token, me } = await appSession(phone);
    // no password (the app signs in by phone): an SMS code closes it (SEC4)
    expect(me.password_set).toBe(false);
    await nextCodeMinute(redis);
    expect((await call("POST", "/v1/me/closing-codes", { bearer: token })).statusCode).toBe(202);
    await runSmsOutbox(workerDb, sms);
    const body = { phone_code: sms.codeFor(phone) };
    expect((await call("DELETE", "/v1/me", { bearer: token, body })).statusCode).toBe(204);
    expect((await call("GET", "/v1/me", { bearer: token })).statusCode).toBe(401);
    expect((await appSession(phone)).me.user_id).not.toBe(me.user_id);
  });

  it("APP-01 an account that is no longer an active individual is refused and its session destroyed", async () => {
    const phone = nextPhone();
    const { token, me } = await appSession(phone);
    await q("update core.accounts set role = 'agent', kind = 'staff' where id = $1", [me.user_id]);
    expect((await call("GET", "/v1/me", { bearer: token })).statusCode).toBe(401);
    expect(await new SessionStore(redis).get(token)).toBeNull();
  });
});
