/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Logger } from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { decryptSecret, encryptSecret } from "../auth/totp.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { meOptions } from "../me/wiring.ts";
import {
  purgeWebhookDeliveries,
  runWebhooks,
  webhookRunner,
} from "../merchants/webhooks/run-webhooks.ts";
import { type SendResult, WebhookSender } from "../merchants/webhooks/sender.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { startWorkerLoops, WORKER_EVERY } from "../worker-loops.ts";
import { approveContract } from "./approve-contract.ts";
import { account } from "./cash-seed.ts";
import { closingPassword, startRedis, startTestDb, type TestDb } from "./harness.ts";

// PRO-07, EX13: the signed webhooks over HTTP, the triggers and the worker, against a real database. Only the send itself is faked
// (merchants/webhooks/sender.test.ts has the real one).

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const KEY = Buffer.alloc(32, 9);

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let workerDb2: Db;
let app: NestFastifyApplication;
let appWithoutKey: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;

/** Every line the API and the worker logged in this file, and the secrets given to merchants: read by the last test. */
const logged: string[] = [];
const secrets: string[] = [];

async function startApp(webhookSecretKey?: Buffer) {
  const deps = { db: appDb, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions({ ...deps, limitPerMinute: 10_000 }),
    ordersOptions({
      ...deps,
      webUrl: ORIGIN,
      guest: auth.csrf,
      proofs: { files: new MemoryFileStore() },
    }),
    meOptions(deps),
    merchantsOptions({
      db: appDb,
      redis,
      imports: { redis, authSecret: SECRET },
      webUrl: ORIGIN,
      webhookSecretKey,
    }),
  );
  return createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb),
    },
  );
}

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "debug", "verbose", "fatal"] as const)
    vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 6);
  workerDb = new Db(testDb.url("fastgo_worker"), 4);
  workerDb2 = new Db(testDb.url("fastgo_worker"), 4);
  await q(
    `insert into core.zones (name, name_ar, name_en, governorate, area, active) values
       ('Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10, 36)}, true),
       ('Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1, 36)}, true)`,
  );
  app = await startApp(KEY);
  appWithoutKey = await startApp();
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appWithoutKey?.close();
  await appDb?.close();
  await workerDb?.close();
  await workerDb2?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
  vi.restoreAllMocks();
});
// the worker sends what is in the table, so each test starts from none
beforeEach(async () => {
  await q("delete from core.webhooks");
  await q("delete from core.webhook_deliveries");
  clock = Date.now() + 5_000;
});

// ---- people, keys, requests ---------------------------------------------------------------------------------------------------------------
type Who = { id: string; company: string; cookie: string };
type Res = { statusCode: number; headers: Record<string, any>; json: () => any; body: string };

async function member(company: string, role: "admin" | "user"): Promise<Who> {
  const id = await account(testDb, "merchant");
  await q("insert into core.company_members (company_id, account_id, role) values ($1, $2, $3)", [
    company,
    id,
    role,
  ]);
  await q("update core.accounts set phone_verified_at = now() where id = $1", [id]);
  const row = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0];
  return { id, company, cookie: await new SessionStore(redis).create(id, false, row.v as string) };
}
async function merchant(): Promise<Who> {
  const company = (
    await q("insert into core.companies (legal_name) values ('Boutique Fictive') returning id")
  ).rows[0].id as string;
  await approveContract(testDb, company);
  return member(company, "admin");
}

const web = (
  who: Who | null,
  method: "GET" | "POST" | "DELETE",
  url: string,
  body?: unknown,
  on: NestFastifyApplication = app,
) =>
  on.inject({
    method,
    url,
    remoteAddress: "10.70.0.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      ...(who ? { cookie: `session=${who.cookie}`, origin: ORIGIN } : {}),
      ...(method === "POST" && url.startsWith("/v1/orders")
        ? { "idempotency-key": randomUUID() }
        : {}),
    },
  }) as unknown as Promise<Res>;

const partner = (
  key: string,
  method: "GET" | "POST" | "DELETE",
  url: string,
  body?: unknown,
  idem: string = randomUUID(),
) =>
  app.inject({
    method,
    url,
    remoteAddress: "10.70.1.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      authorization: `Bearer ${key}`,
      ...(url === "/v1/partner/orders" && method === "POST" ? { "idempotency-key": idem } : {}),
    },
  }) as unknown as Promise<Res>;

const newKey = async (who: Who, mode: "live" | "test") => {
  const res = await web(who, "POST", "/v1/me/api-keys", { name: "Cle", mode });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().secret as string;
};

const url = (name = "a") => `https://${name}.boutique.example/gofast?token=jeton-prive`;
type Hook = { id: string; secret: string; url: string };
async function hook(who: Who, mode: "live" | "test" = "live", to = url()): Promise<Hook> {
  const res = await web(who, "POST", "/v1/me/webhooks", { url: to, mode });
  expect(res.statusCode, res.body).toBe(201);
  secrets.push(res.json().secret);
  return { id: res.json().webhook.id, secret: res.json().secret, url: to };
}

const hoursAhead = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const order = () => ({
  service: "standard",
  parcel_type: "small",
  parcels: [{ weight_g: 1500 }],
  content: "Livres",
  payment_mode: "cashPickup",
  pickup: {
    address: "12 Rue de la Boutique Fictive",
    city: "alpha",
    start_at: hoursAhead(24),
    end_at: hoursAhead(26),
  },
  recipient: {
    name: "Sami Destinataire",
    phone: "+21620999101",
    address: "1 Rue du Destinataire",
    city: "bravo",
  },
});
const sendOrder = async (key: string, body = order(), idem?: string) => {
  const res = await partner(key, "POST", "/v1/partner/orders", body, idem);
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { id: string; tracking_number: string };
};

/** An order of the company written by the owner of the database (the trigger is what this file asks about). */
async function seedOrder(owner: { company?: string; account?: string }): Promise<string> {
  const by = owner.account ?? (await account(testDb, "individual"));
  const zone = (await q("select id from core.zones limit 1")).rows[0].id;
  const column = owner.company ? "owner_company_id" : "owner_account_id";
  const address = (
    await q(
      `insert into core.addresses (${column}, line, zone_id) values ($1, 'Rue', $2) returning id`,
      [owner.company ?? by, zone],
    )
  ).rows[0].id;
  const recipient = (
    await q(
      `insert into core.recipients (${column}, name, phone_e164, address_id) values ($1, 'Test', '+21620999102', $2) returning id`,
      [owner.company ?? by, address],
    )
  ).rows[0].id;
  return (
    await q(
      `insert into core.orders (tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, freight_payer,
         total_millimes, pickup_address_id, recipient_id)
       values ($1, $2, $3, $4, 'standard', 'cashPickup', 'sender', 10000, $5, $6) returning id`,
      [
        `FG-${randomUUID().slice(0, 4)}-${randomUUID().slice(0, 4)}`.toUpperCase(),
        owner.company ? null : by,
        owner.company ?? null,
        by,
        address,
        recipient,
      ],
    )
  ).rows[0].id as string;
}
const event = (
  orderId: string,
  from: string | null,
  to: string,
  client: pg.Client = testDb.superClient,
) =>
  client.query(
    "insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status) values ($1, 'order', $1, $2, $3)",
    [orderId, from, to],
  );
/** `n` orders of the company, each with one event waiting. */
async function waiting(company: string, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = await seedOrder({ company });
    await event(id, null, "received");
    ids.push(id);
  }
  return ids;
}

// ---- the worker ---------------------------------------------------------------------------------------------------------------------------
type Sent = { url: string; headers: Record<string, string>; body: string };
class FakeSender extends WebhookSender {
  sent: Sent[] = [];
  constructor(public answer: (to: string) => SendResult | Promise<SendResult> = () => OK) {
    super();
  }
  override async send(to: string, headers: Record<string, string>, body: string) {
    this.sent.push({ url: to, headers, body });
    return this.answer(to);
  }
}
const OK: SendResult = { ok: true, status: 200 };
const KO: SendResult = { ok: false, status: 500 };

let clock = 0;
const now = () => new Date(clock);
const warned: string[] = [];
const pass = (sender: WebhookSender, db: Db = workerDb) =>
  runWebhooks(db, sender, KEY, now, (line) => warned.push(line));

/** What a merchant's server does (Standard Webhooks): the signature on the raw body, and a timestamp at most 5 minutes away. */
function verify(secret: string, sent: Sent, at: number = clock): boolean {
  const { "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": given } = sent.headers;
  if (Math.abs(at / 1000 - Number(ts)) > 300) return false;
  const mine = createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64"))
    .update(`${id}.${ts}.${sent.body}`)
    .digest();
  const theirs = Buffer.from(given!.replace(/^v1,/, ""), "base64");
  return theirs.length === mine.length && timingSafeEqual(theirs, mine);
}
const bodies = (s: FakeSender) => s.sent.map((x) => JSON.parse(x.body));
const statusesOf = (s: FakeSender, orderId: string) =>
  bodies(s)
    .filter((b) => b.data.order_id === orderId)
    .map((b) => b.data.status);
const rows = async (where = "true", values: unknown[] = []) =>
  (await q(`select * from core.webhook_deliveries where ${where} order by seq`, values)).rows;
const code = (r: Res) => [r.statusCode, r.json().error?.code];
const problem = (r: Res) => [
  r.statusCode,
  r.json().error?.fields?.map((f: any) => `${f.name}:${f.reason}`),
];

// ---- the routes ---------------------------------------------------------------------------------------------------------------------------
describe("PRO-07 EX13 the webhooks of a company", () => {
  it("PRO-07 EX13: an admin adds one; the secret is in that answer only and sealed in the table", async () => {
    const m = await merchant();
    const res = await web(m, "POST", "/v1/me/webhooks", { url: url(), mode: "live" });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const { webhook, secret } = res.json();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect(webhook).toMatchObject({
      mode: "live",
      url: url(),
      events: ["order.status_changed", "order.weight_price_changed"],
      last_delivery: null,
    });
    expect((await web(m, "GET", "/v1/me/webhooks")).json()).toEqual([webhook]);

    const bytes = Buffer.from(secret.slice(6), "base64");
    const stored = (await q("select * from core.webhooks where id = $1", [webhook.id])).rows[0];
    const sealed = stored.secret_sealed as Buffer;
    expect(sealed.includes(bytes)).toBe(false);
    expect(decryptSecret(sealed, KEY, webhook.id)).toEqual(bytes);
    expect(() => decryptSecret(sealed, KEY, randomUUID())).toThrow();

    expect((await web(m, "DELETE", `/v1/me/webhooks/${webhook.id}`)).statusCode).toBe(204);
    expect((await web(m, "GET", "/v1/me/webhooks")).json()).toEqual([]);
    const audit = (
      await q(
        "select action, entity, details from gestion.audit_events where entity_id = $1 order by action",
        [webhook.id],
      )
    ).rows;
    const details = { mode: "live", host: "a.boutique.example" };
    expect(audit).toEqual([
      { action: "team.webhook_created", entity: "webhook", details },
      { action: "team.webhook_deleted", entity: "webhook", details },
    ]);
  });

  it("EX13: a `user` reads them, and adds or deletes none (403)", async () => {
    const m = await merchant();
    const h = await hook(m);
    const user = await member(m.company, "user");
    expect((await web(user, "GET", "/v1/me/webhooks")).json()).toHaveLength(1);
    const add = await web(user, "POST", "/v1/me/webhooks", { url: url("b"), mode: "live" });
    expect(code(add)).toEqual([403, "ACCESS_DENIED"]);
    expect(code(await web(user, "DELETE", `/v1/me/webhooks/${h.id}`))).toEqual([
      403,
      "ACCESS_DENIED",
    ]);
    // the key of a person who is no longer an admin
    const demoted = await member(m.company, "admin");
    const key = await newKey(demoted, "live");
    await q("update core.company_members set role = 'user' where account_id = $1", [demoted.id]);
    expect((await partner(key, "GET", "/v1/partner/webhooks")).statusCode).toBe(200);
    expect(code(await partner(key, "POST", "/v1/partner/webhooks", { url: url("c") }))).toEqual([
      403,
      "ACCESS_DENIED",
    ]);
    expect(code(await partner(key, "DELETE", `/v1/partner/webhooks/${h.id}`))).toEqual([
      403,
      "ACCESS_DENIED",
    ]);
  });

  it("EX13: another company sees its own only, and gets the 404 of an unknown id", async () => {
    const a = await merchant();
    const b = await merchant();
    const h = await hook(a);
    const own = await hook(b, "live", url("b"));
    expect((await web(b, "GET", "/v1/me/webhooks")).json().map((w: any) => w.id)).toEqual([own.id]);
    const key = await newKey(b, "live");
    for (const res of [
      await web(b, "DELETE", `/v1/me/webhooks/${h.id}`),
      await web(b, "DELETE", `/v1/me/webhooks/${randomUUID()}`),
      await partner(key, "DELETE", `/v1/partner/webhooks/${h.id}`),
    ])
      expect(code(res)).toEqual([404, "NOT_FOUND"]);
    expect((await web(a, "GET", "/v1/me/webhooks")).json()).toHaveLength(1);
  });

  it("EX13: a live key and a test key each list, add and delete their own environment", async () => {
    const m = await merchant();
    const live = await newKey(m, "live");
    const test = await newKey(m, "test");
    const add = async (key: string, to: string) => {
      const res = await partner(key, "POST", "/v1/partner/webhooks", { url: to });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.headers["cache-control"]).toBe("no-store");
      return res.json().webhook as { id: string; mode: string };
    };
    const l = await add(live, url("live"));
    const t = await add(test, url("test"));
    expect([l.mode, t.mode]).toEqual(["live", "test"]);
    expect((await partner(live, "GET", "/v1/partner/webhooks")).json()).toEqual([l]);
    expect((await partner(test, "GET", "/v1/partner/webhooks")).json()).toEqual([t]);
    expect((await web(m, "GET", "/v1/me/webhooks")).json()).toEqual([t, l]);
    expect(code(await partner(test, "DELETE", `/v1/partner/webhooks/${l.id}`))).toEqual([
      404,
      "NOT_FOUND",
    ]);
    expect(code(await partner(live, "DELETE", `/v1/partner/webhooks/${t.id}`))).toEqual([
      404,
      "NOT_FOUND",
    ]);
    expect((await partner(live, "DELETE", `/v1/partner/webhooks/${l.id}`)).statusCode).toBe(204);
    expect((await partner(test, "DELETE", `/v1/partner/webhooks/${t.id}`)).statusCode).toBe(204);
  });

  it("PRO-07: the same address once per environment, 5 per company in all", async () => {
    const m = await merchant();
    const add = (to: string, mode = "live") => web(m, "POST", "/v1/me/webhooks", { url: to, mode });
    await hook(m, "live");
    expect(problem(await add(url()))).toEqual([422, ["url:alreadyExists"]]);
    await hook(m, "test");
    for (const name of ["b", "c"]) await hook(m, "live", url(name));
    // two at once for the last place: one only
    const last = await Promise.all([add(url("d")), add(url("e"))]);
    expect(last.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    expect(problem(await add(url("f"), "test"))).toEqual([422, ["url:tooManyWebhooks"]]);
    expect(problem(await add(url()))).toEqual([422, ["url:alreadyExists"]]);
  });

  it("PRO-07 EX13: a private address is 422 `urlNotAllowed`, one that is not https 400; nothing is written", async () => {
    const m = await merchant();
    for (const to of [
      "https://127.0.0.1/x",
      "https://printer.local/x",
      "https://boutique.example:8443/x",
    ])
      expect(
        problem(await web(m, "POST", "/v1/me/webhooks", { url: to, mode: "live" })),
        to,
      ).toEqual([422, ["url:urlNotAllowed"]]);
    for (const to of ["http://boutique.example/x", `https://boutique.example/${"a".repeat(500)}`])
      expect(
        (await web(m, "POST", "/v1/me/webhooks", { url: to, mode: "live" })).statusCode,
        to,
      ).toBe(400);
    expect((await web(m, "GET", "/v1/me/webhooks")).json()).toEqual([]);
  });

  it("PRO-07: without WEBHOOK_SECRET_KEY nothing is added (503); the list and the delete work", async () => {
    const m = await merchant();
    const h = await hook(m);
    const off = (method: "GET" | "POST" | "DELETE", to: string, body?: unknown) =>
      web(m, method, to, body, appWithoutKey);
    expect(code(await off("POST", "/v1/me/webhooks", { url: url("b"), mode: "live" }))).toEqual([
      503,
      "PROVIDER_UNAVAILABLE",
    ]);
    expect((await off("GET", "/v1/me/webhooks")).json()).toHaveLength(1);
    expect((await off("DELETE", `/v1/me/webhooks/${h.id}`)).statusCode).toBe(204);
  });
});

// ---- the events ---------------------------------------------------------------------------------------------------------------------------
describe("PRO-07 EX13 the events", () => {
  it("PRO-07 EX13: a new order and each status change send signed events, with no name, phone or address", async () => {
    const m = await merchant();
    const h = await hook(m);
    const made = await sendOrder(await newKey(m, "live"));
    const s = new FakeSender();
    expect(await pass(s)).toBe(1);
    const cancel = await web(m, "POST", `/v1/orders/${made.id}/cancel`, { accepted_fee: "none" });
    expect(cancel.statusCode, cancel.body).toBe(200);
    expect(await pass(s)).toBe(1);

    expect(s.sent.map((x) => x.url)).toEqual([h.url, h.url]);
    for (const sent of s.sent) expect(verify(h.secret, sent)).toBe(true);
    expect(new Set(s.sent.map((x) => x.headers["webhook-id"])).size).toBe(2);
    const data = {
      order_id: made.id,
      tracking_number: made.tracking_number,
      reference: null,
      test: false,
    };
    expect(bodies(s)).toEqual([
      {
        type: "order.status_changed",
        timestamp: expect.stringMatching(/Z$/),
        data: { ...data, status: "received", previous_status: null },
      },
      {
        type: "order.status_changed",
        timestamp: expect.stringMatching(/Z$/),
        data: { ...data, status: "canceled", previous_status: "received" },
      },
    ]);
    for (const sent of s.sent)
      expect(sent.body).not.toMatch(/Destinataire|20999101|Rue|Livres|Fictive/);
    expect((await web(m, "GET", "/v1/me/webhooks")).json()[0].last_delivery).toEqual({
      at: now().toISOString(),
      ok: true,
      status: 200,
    });
  });

  it("EX13: a private customer's order, another company's, a parcel or mission event and an unchanged status send nothing", async () => {
    const m = await merchant();
    const other = await merchant();
    await hook(m);
    const mine = await seedOrder({ company: m.company });
    await event(
      await seedOrder({ account: await account(testDb, "individual") }),
      null,
      "received",
    );
    await event(await seedOrder({ company: other.company }), null, "received");
    await q(
      "insert into core.status_events (order_id, subject_type, subject_id, to_status) values ($1, 'parcel', $1, 'collected')",
      [mine],
    );
    await event(mine, "received", "received");
    expect(await rows()).toEqual([]);
  });

  it("EX13: a test order reaches the test webhook only, a replayed one once; a live order the live one only", async () => {
    const m = await merchant();
    const live = await hook(m, "live", url("live"));
    const test = await hook(m, "test", url("test"));
    const testKey = await newKey(m, "test");
    const idem = randomUUID();
    const body = order();
    const made = await sendOrder(testKey, body, idem);
    await sendOrder(testKey, body, idem);
    const s = new FakeSender();
    await pass(s);
    expect(s.sent.map((x) => x.url)).toEqual([test.url]);
    expect(verify(test.secret, s.sent[0]!)).toBe(true);
    expect(bodies(s)[0].data).toEqual({
      order_id: made.id,
      tracking_number: made.tracking_number,
      reference: null,
      status: "received",
      previous_status: null,
      test: true,
    });
    s.sent = [];
    await sendOrder(await newKey(m, "live"));
    await pass(s);
    expect(s.sent.map((x) => x.url)).toEqual([live.url]);
    expect(bodies(s)[0].data.test).toBe(false);
  });

  it.each([
    ["committed", "commit", 0],
    ["rolled back", "rollback", 1],
  ])(
    "PRO-07: a status changed during a delete that is %s neither fails nor waits, and the event is sent only if the webhook stays",
    async (_, end, sent) => {
      const m = await merchant();
      const h = await hook(m);
      const id = await seedOrder({ company: m.company });
      const deleting = new pg.Client({ connectionString: testDb.url("postgres") });
      const changing = new pg.Client({ connectionString: testDb.url("postgres") });
      await deleting.connect();
      await changing.connect();
      try {
        await deleting.query("begin");
        await deleting.query("delete from core.webhooks where id = $1", [h.id]);
        // the app's own limit would stop a change that waits
        await changing.query("set lock_timeout = '200ms'");
        await event(id, null, "received", changing);
        await deleting.query(end);
      } finally {
        await deleting.end();
        await changing.end();
      }
      const s = new FakeSender();
      expect(await pass(s)).toBe(sent);
      expect(s.sent).toHaveLength(sent);
    },
  );
});

// ---- the price after weighing (QA5) -------------------------------------------------------------------------------------------------------
describe("PRO-07 R208 the price after weighing (QA5)", () => {
  /** The parcel is taken and weighed heavier than declared, by an agent. */
  async function weigh(orderId: string, extra: number) {
    await q(
      "update core.parcels set status = 'taken', weight_measured_g = 5000 where order_id = $1 and status = 'to_collect'",
      [orderId],
    );
    await q("update core.orders set status = 'picked_up' where id = $1", [orderId]);
    const parcel = (await q("select id from core.parcels where order_id = $1", [orderId])).rows[0]
      .id as string;
    const agent = await account(testDb, "agent");
    await appDb.withActor({ userId: agent, accountId: agent, role: "agent" }, (tx) =>
      tx.execute(sql`select core.price_parcel_weight(${parcel}::uuid, ${extra}::bigint, now())`),
    );
  }

  it("PRO-07 R208: asked and answered on the website, live webhooks only, the reference in both events, no status and no price", async () => {
    const m = await merchant();
    const h = await hook(m);
    await hook(m, "test", url("test"));
    const other = await merchant();
    await hook(other, "live", url("other"));
    const made = await sendOrder(await newKey(m, "live"), {
      ...order(),
      reference: "CMD 7",
    } as any);
    const s = new FakeSender();
    expect(await pass(s)).toBe(1);
    expect(bodies(s)[0].data).toMatchObject({ reference: "CMD 7", status: "received" });

    s.sent = [];
    await weigh(made.id, 3000);
    expect(await pass(s)).toBe(1);
    const total = (await web(m, "GET", `/v1/orders/${made.id}`)).json().weight_price.total_millimes;
    const res = await app.inject({
      method: "POST",
      url: `/v1/orders/${made.id}/weight-price`,
      payload: { decision: "accept", total_millimes: total },
      headers: { cookie: `session=${m.cookie}`, origin: ORIGIN },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await pass(s)).toBe(1);
    const event = {
      type: "order.weight_price_changed",
      timestamp: expect.stringMatching(/Z$/),
      data: {
        order_id: made.id,
        tracking_number: made.tracking_number,
        reference: "CMD 7",
        test: false,
      },
    };
    expect(bodies(s)).toEqual([event, event]);
    expect(s.sent.map((x) => x.url)).toEqual([h.url, h.url]);
    for (const sent of s.sent) expect(verify(h.secret, sent)).toBe(true);
    expect((await web(m, "GET", "/v1/me/webhooks")).json().map((w: any) => w.events)).toEqual([
      ["order.status_changed", "order.weight_price_changed"],
      ["order.status_changed", "order.weight_price_changed"],
    ]);
  });

  it("PRO-07 R208: asked again and withdrawn send it too; a retry has the same bytes", async () => {
    const m = await merchant();
    await hook(m);
    const made = await sendOrder(await newKey(m, "live"), {
      ...order(),
      reference: "CMD 8",
    } as any);
    await pass(new FakeSender());
    const events = async () =>
      (await rows("type = 'order.weight_price_changed' and order_id = $1", [made.id])).length;
    await weigh(made.id, 3000);
    expect(await events()).toBe(1);
    // weighed again: the first question goes and another is asked
    await weigh(made.id, 4000);
    expect(await events()).toBe(3);
    // the parcel goes back: the question is withdrawn
    await q("update core.parcels set status = 'returning' where order_id = $1", [made.id]);
    expect(await events()).toBe(4);
    const s = new FakeSender(() => KO);
    await pass(s);
    clock += 60_000;
    s.answer = () => OK;
    await pass(s);
    const [a, b] = s.sent as [Sent, Sent];
    expect(b.headers["webhook-id"]).toBe(a.headers["webhook-id"]);
    expect(b.body).toBe(a.body);
    expect(JSON.parse(a.body).data.reference).toBe("CMD 8");
  });
});

// ---- at least once, in order --------------------------------------------------------------------------------------------------------------
describe("PRO-07 EX13 replay", () => {
  it("EX13 replay: a second pass sends nothing more", async () => {
    const m = await merchant();
    await hook(m);
    await waiting(m.company, 3);
    const s = new FakeSender();
    expect(await pass(s)).toBe(3);
    clock += 86_400_000;
    expect(await pass(s)).toBe(0);
    expect(s.sent).toHaveLength(3);
  });

  it("EX13 replay: two workers at once send each event once, and one event per order", async () => {
    const m = await merchant();
    await hook(m, "live", url("a"));
    await hook(m, "live", url("b"));
    const orders = await waiting(m.company, 8);
    for (const id of orders) await event(id, "received", "confirmed");
    const s = new FakeSender(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return OK;
    });
    const twice = async () => {
      s.sent = [];
      await Promise.all([pass(s), pass(s, workerDb2)]);
      return s.sent;
    };
    const first = await twice();
    expect(first.length).toBe(16);
    expect(new Set(first.map((x) => x.headers["webhook-id"])).size).toBe(16);
    for (const id of orders) expect(statusesOf(s, id)).toEqual(["received", "received"]);
    const second = await twice();
    expect(second.length).toBe(16);
    for (const id of orders) expect(statusesOf(s, id)).toEqual(["confirmed", "confirmed"]);
  });

  it("EX13 replay: a retry has the same webhook-id and body, a new timestamp and a valid signature; an old or changed one is refused", async () => {
    const m = await merchant();
    const h = await hook(m);
    await waiting(m.company, 1);
    const s = new FakeSender(() => KO);
    await pass(s);
    clock += 60_000;
    s.answer = () => OK;
    await pass(s);
    const [a, b] = s.sent as [Sent, Sent];
    expect(b.headers["webhook-id"]).toBe(a.headers["webhook-id"]);
    expect(b.body).toBe(a.body);
    expect(Number(b.headers["webhook-timestamp"]) - Number(a.headers["webhook-timestamp"])).toBe(
      60,
    );
    expect(verify(h.secret, b)).toBe(true);
    expect(verify(h.secret, b, clock + 301_000)).toBe(false);
    expect(verify(h.secret, { ...b, body: b.body.replace("received", "delivered") })).toBe(false);
  });

  it("EX13 replay: a crash between the claim and the record sends again later with the same id", async () => {
    const m = await merchant();
    await hook(m);
    await waiting(m.company, 1);
    // the process that claimed never comes back
    const s = new FakeSender(() => new Promise<never>(() => undefined));
    void pass(s);
    await vi.waitFor(() => expect(s.sent).toHaveLength(1));
    expect(await rows()).toMatchObject([{ state: "pending", attempts: 1 }]);
    s.answer = () => OK;
    expect(await pass(s)).toBe(0);
    clock += 60_000;
    expect(await pass(s)).toBe(1);
    expect(s.sent[1]!.headers["webhook-id"]).toBe(s.sent[0]!.headers["webhook-id"]);
    expect(await rows()).toMatchObject([{ state: "sent", attempts: 2 }]);
  });

  it("EX13 replay: the next event of an order waits while the one before it is in flight; a late result changes nothing newer", async () => {
    const m = await merchant();
    await hook(m);
    const [id] = await waiting(m.company, 1);
    let release!: (r: SendResult) => void;
    const slow = new FakeSender(() => new Promise<SendResult>((r) => (release = r)));
    const inFlight = pass(slow);
    await vi.waitFor(() => expect(slow.sent).toHaveLength(1));
    await event(id!, "received", "confirmed");
    const other = new FakeSender();
    expect(await pass(other, workerDb2)).toBe(0);
    expect(other.sent).toEqual([]);
    // the lease has passed: the same event goes again, then the first send answers late
    clock += 60_000;
    expect(await pass(other, workerDb2)).toBe(1);
    release(KO);
    await inFlight;
    expect(await rows()).toMatchObject([{ state: "sent" }, { state: "pending" }]);
    expect((await q("select last_ok, last_status from core.webhooks")).rows).toEqual([
      { last_ok: true, last_status: 200 },
    ]);
  });
});

describe("PRO-07 EX13 retries", () => {
  it("PRO-07: 1 min, 5 min, 30 min, 2 h, 5 h, 10 h, 24 h, then dropped; the next event of the order then goes, the other orders never waited", async () => {
    const m = await merchant();
    await hook(m);
    const [stuck] = await waiting(m.company, 1);
    await event(stuck!, "received", "confirmed");
    const s = new FakeSender(() => KO);
    warned.length = 0;
    await pass(s);
    // another order of the same webhook does not wait for the retries of the first
    const [free] = await waiting(m.company, 1);
    const ok = new FakeSender();
    expect(await pass(ok)).toBe(1);
    expect(statusesOf(ok, free!)).toEqual(["received"]);
    for (const seconds of [60, 300, 1_800, 7_200, 18_000, 36_000, 86_400]) {
      const sent = s.sent.length;
      clock += seconds * 1_000 - 1;
      await pass(s);
      expect(s.sent).toHaveLength(sent);
      clock += 1;
      await pass(s);
      expect(s.sent).toHaveLength(sent + 1);
    }
    expect(statusesOf(s, stuck!)).toEqual(Array(8).fill("received"));
    expect(await rows("order_id = $1", [stuck])).toMatchObject([
      { state: "failed", attempts: 8 },
      { state: "pending", attempts: 0 },
    ]);
    expect(await pass(ok)).toBe(1);
    expect(statusesOf(ok, stuck!)).toEqual(["confirmed"]);
    expect(warned).toHaveLength(8);
    expect(JSON.parse(warned[0]!)).toEqual({
      event: "worker_webhook_failed",
      count: 1,
      statuses: [500],
    });
    expect((await q("select last_ok, last_status from core.webhooks")).rows).toEqual([
      { last_ok: true, last_status: 200 },
    ]);
  });

  it("PRO-07: a last try that was never recorded is closed when it is due, and frees the order", async () => {
    const m = await merchant();
    await hook(m);
    const [id] = await waiting(m.company, 1);
    await event(id!, "received", "confirmed");
    await q("update core.webhook_deliveries set attempts = 8 where status = 'received'");
    const s = new FakeSender();
    expect(await pass(s)).toBe(1);
    expect(statusesOf(s, id!)).toEqual(["confirmed"]);
    expect(await rows()).toMatchObject([{ state: "failed" }, { state: "sent" }]);
  });

  it("PRO-07: deleting a webhook stops what was waiting; a delete during a send is no error", async () => {
    const m = await merchant();
    const h = await hook(m);
    await waiting(m.company, 1);
    const s = new FakeSender(async () => {
      expect((await web(m, "DELETE", `/v1/me/webhooks/${h.id}`)).statusCode).toBe(204);
      return KO;
    });
    await pass(s);
    expect(await rows()).toEqual([]);
    clock += 86_400_000;
    expect(await pass(s)).toBe(0);
    expect(s.sent).toHaveLength(1);
  });

  it("PRO-07: a secret that does not open counts as a failed try and logs the webhook's id only", async () => {
    const m = await merchant();
    const h = await hook(m);
    await waiting(m.company, 2);
    await q("update core.webhooks set secret_sealed = $1", [Buffer.alloc(60, 1)]);
    const s = new FakeSender();
    warned.length = 0;
    expect(await pass(s)).toBe(0);
    expect(s.sent).toEqual([]);
    expect(await rows()).toMatchObject([{ attempts: 1 }, { attempts: 1 }]);
    expect(warned.map((l) => JSON.parse(l))).toEqual([
      { event: "worker_webhook_unreadable_secret", webhook: h.id },
      { event: "worker_webhook_failed", count: 2, statuses: [null, null] },
    ]);
  });

  it("EX13: a dead webhook with many events does not starve another one", async () => {
    const dead = await merchant();
    const alive = await merchant();
    await hook(dead, "live", url("dead"));
    await hook(alive, "live", url("alive"));
    await waiting(dead.company, 25);
    await waiting(alive.company, 2);
    const s = new FakeSender((to) => (to === url("dead") ? KO : OK));
    expect(await pass(s)).toBe(2);
    expect(s.sent.filter((x) => x.url === url("dead"))).toHaveLength(10);
  });

  it("EX13: a slow shop does not hold back the others, and is not claimed again while it is slow", async () => {
    const slow = await merchant();
    const quick = await merchant();
    await hook(slow, "live", url("slow"));
    await hook(quick, "live", url("quick"));
    await waiting(slow.company, 15);
    await waiting(quick.company, 25);
    const held: ((r: SendResult) => void)[] = [];
    const s = new FakeSender((to) =>
      to === url("slow") ? new Promise<SendResult>((r) => held.push(r)) : OK,
    );
    const runner = webhookRunner(workerDb, s, KEY, now, () => undefined);
    const sentTo = (name: string) => s.sent.filter((x) => x.url === url(name)).length;
    for (const expected of [10, 20, 25]) {
      await runner.tick();
      await vi.waitFor(async () => expect(await rows("state = 'sent'")).toHaveLength(expected));
      expect(sentTo("quick")).toBe(expected);
      expect(sentTo("slow")).toBe(10);
    }
    for (const release of held.splice(0)) release(OK);
    await runner.idle();
    await runner.tick();
    expect(sentTo("slow")).toBe(15);
    for (const release of held) release(OK);
    await runner.idle();
    expect(await rows("state = 'pending'")).toEqual([]);
  });

  it("EX13: many dead shops together never take the places of the others", async () => {
    const dead = await merchant();
    const alive = await merchant();
    const order = await seedOrder({ company: dead.company });
    // 150 webhooks whose last send failed, each with one older event waiting
    const ids = Array.from({ length: 150 }, () => randomUUID());
    await q(
      `with w as (insert into core.webhooks (id, company_id, mode, url, secret_sealed, created_by, created_at, last_at, last_ok)
         select id, $1, 'live', 'https://dead.example/' || id, sealed, $4, now(), now(), false
           from unnest($2::uuid[], $3::bytea[]) as t (id, sealed) returning id)
       insert into core.webhook_deliveries (webhook_id, order_id, tracking_number, status, occurred_at, next_attempt_at)
         select id, $5, 'FG-TEST', 'received', now(), now() - interval '1 hour' from w`,
      [
        dead.company,
        ids,
        ids.map((id) => encryptSecret(Buffer.alloc(32, 7), KEY, id)),
        dead.id,
        order,
      ],
    );
    await hook(alive, "live", url("alive"));
    const held: ((r: SendResult) => void)[] = [];
    const s = new FakeSender((to) =>
      to === url("alive") ? OK : new Promise<SendResult>((r) => held.push(r)),
    );
    const runner = webhookRunner(workerDb, s, KEY, now, () => undefined);
    const toDead = () => s.sent.filter((x) => x.url !== url("alive")).length;
    for (const expected of [25, 50, 75, 100, 100]) {
      await runner.tick();
      await vi.waitFor(() => expect(toDead()).toBe(expected));
    }
    await waiting(alive.company, 2);
    await runner.tick();
    await vi.waitFor(async () => expect(await rows("state = 'sent'")).toHaveLength(2));
    expect(toDead()).toBe(100);
    for (const release of held.splice(0)) release(KO);
    await runner.idle();
    // the places are free again
    await runner.tick();
    await vi.waitFor(() => expect(toDead()).toBe(125));
    for (const release of held) release(KO);
    await runner.idle();
  });

  it("PRO-07: after a failure a shop gets one event at a time until one is received", async () => {
    const m = await merchant();
    await hook(m);
    await waiting(m.company, 25);
    let up = false;
    const s = new FakeSender(() => (up ? OK : KO));
    const count = async () => {
      s.sent = [];
      await pass(s);
      return s.sent.length;
    };
    expect(await count()).toBe(10);
    expect(await count()).toBe(1);
    up = true;
    expect(await count()).toBe(1);
    expect(await count()).toBe(10);
  });

  it("PRO-07: a database fault at the record loses nothing: the event goes again with the same id", async () => {
    const m = await merchant();
    await hook(m);
    await waiting(m.company, 1);
    const s = new FakeSender();
    const real = workerDb.withWorker.bind(workerDb);
    let calls = 0;
    const broken = vi
      .spyOn(workerDb, "withWorker")
      .mockImplementation(((fn: never) =>
        ++calls === 2 ? Promise.reject(new Error("lost")) : real(fn)) as never);
    try {
      await pass(s);
    } finally {
      broken.mockRestore();
    }
    expect(warned.at(-1)).toContain("worker_webhook_unrecorded");
    clock += 60_000;
    expect(await pass(s)).toBe(1);
    expect(s.sent[1]!.headers["webhook-id"]).toBe(s.sent[0]!.headers["webhook-id"]);
  });

  it("R105: the webhooks of a company go with its last member, not before", async () => {
    const admin = await merchant();
    const other = await member(admin.company, "user");
    const elsewhere = await merchant();
    await hook(admin);
    await hook(elsewhere);
    const close = async (who: Who) =>
      expect(
        (await web(who, "DELETE", "/v1/me", await closingPassword({ query: q }, who.id)))
          .statusCode,
      ).toBe(204);
    const left = async () =>
      (await q("select company_id from core.webhooks")).rows.map((r) => r.company_id).sort();
    await close(other);
    expect(await left()).toEqual([admin.company, elsewhere.company].sort());
    await close(admin);
    expect(await left()).toEqual([elsewhere.company]);
  });

  it("PRO-07: 50 in a pass, dealt in turns across the webhooks", async () => {
    const a = await merchant();
    const b = await merchant();
    for (const name of ["1", "2", "3", "4", "5"]) await hook(a, "live", url(`a${name}`));
    await hook(b, "live", url("b"));
    await waiting(a.company, 12);
    await waiting(b.company, 12);
    const s = new FakeSender();
    expect(await pass(s)).toBe(50);
    const each = new Map<string, number>();
    for (const x of s.sent) each.set(x.url, (each.get(x.url) ?? 0) + 1);
    expect([...each.values()].sort()).toEqual([8, 8, 8, 8, 9, 9]);
  });

  it("PRO-07: an event goes 30 days after it was made, sent, dropped or never tried", async () => {
    const m = await merchant();
    await hook(m);
    await waiting(m.company, 4);
    const [sent, never, dropped, young] = await rows();
    const age = (id: string, days: number, state: string) =>
      q(
        `update core.webhook_deliveries set state = $3, created_at = now() - make_interval(days => $2),
                done_at = case when $3 = 'pending' then null else now() end where id = $1`,
        [id, days, state],
      );
    await age(sent.id, 31, "sent");
    await age(never.id, 31, "pending");
    await age(dropped.id, 29, "failed");
    expect(await purgeWebhookDeliveries(workerDb)).toBe(2);
    expect((await rows()).map((r) => r.id).sort()).toEqual([dropped.id, young.id].sort());
  });

  it("PRO-07: the worker process sends them in its own loop, only with the key", async () => {
    const m = await merchant();
    await hook(m);
    await waiting(m.company, 1);
    clock = Date.now();
    const never = 1_000_000;
    const every = Object.fromEntries(
      Object.keys(WORKER_EVERY).map((k) => [k, never]),
    ) as typeof WORKER_EVERY;
    const s = new FakeSender();
    const deps = { sender: { send: vi.fn() } as never, mailer: { send: vi.fn() } };
    const run = async (webhooks?: { sender: WebhookSender; key: Buffer }) => {
      const loops = startWorkerLoops(workerDb, { ...deps, webhooks }, { ...every, webhooksMs: 20 });
      await new Promise((r) => setTimeout(r, 400));
      await loops.stop();
    };
    await run();
    expect(s.sent).toEqual([]);
    await run({ sender: s, key: KEY });
    expect(s.sent).toHaveLength(1);
  });
});

describe("PRO-07 the rights on the two tables", () => {
  const as = async (login: "fastgo_app" | "fastgo_worker", sql: string) => {
    const client = new pg.Client({ connectionString: testDb.url(login) });
    await client.connect();
    try {
      return (await client.query(sql)).rows;
    } finally {
      await client.end();
    }
  };

  it("EX13: the app login reads and writes neither table", async () => {
    for (const sql of [
      "select id from core.webhooks",
      "select secret_sealed from core.webhooks",
      "delete from core.webhooks",
      "select id from core.webhook_deliveries",
      "delete from core.webhook_deliveries",
    ])
      await expect(as("fastgo_app", sql), sql).rejects.toThrow(/permission denied/);
    await expect(as("fastgo_app", "select * from core.webhooks_of(null)")).rejects.toThrow(
      /forbidden/,
    );
  });

  it("EX13: the worker reads what a send needs and changes the result only", async () => {
    for (const sql of [
      "select company_id from core.webhooks",
      "update core.webhooks set url = 'https://x.example'",
      "delete from core.webhooks",
      "update core.webhook_deliveries set status = 'delivered'",
      "insert into core.webhook_deliveries default values",
      "select * from core.webhooks_of(null)",
    ])
      await expect(as("fastgo_worker", sql), sql).rejects.toThrow(/permission denied/);
    await expect(as("fastgo_worker", "select id, url from core.webhooks")).resolves.toEqual([]);
  });
});

// Last: it reads what every test above made the API and the worker log.
it("EX13: no signing secret and no path of an address in any log line", () => {
  expect(secrets.length).toBeGreaterThan(20);
  expect(warned.length).toBeGreaterThan(0);
  for (const line of [...logged, ...warned]) {
    expect(line).not.toContain("jeton-prive");
    for (const secret of secrets) expect(line).not.toContain(secret.slice(6));
  }
});
