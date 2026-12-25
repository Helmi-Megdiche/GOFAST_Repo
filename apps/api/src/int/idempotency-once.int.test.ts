/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { claimsOptions } from "../claims/wiring.ts";
import { Db } from "../db/index.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { FakeScanner } from "../files/scan.ts";
import { fleetOptions } from "../fleet/wiring.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account, individual, seedOrder } from "./cash-seed.ts";
import { FlakyStore } from "./flaky-store.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// R202, GH-438: a keyed call whose answer could not be kept is never run twice. All data is fake.

const ORIGIN = "https://gofast.example";
type Res = { statusCode: number; body: string; json: () => any };

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let app: NestFastifyApplication;
let store: FlakyStore;
/** The idempotency store's lead on the real clock: past the 5 minute lock. */
let ahead = 0;
const AFTER_LOCK = 6 * 60_000;

const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const count = async (table: string) =>
  Number((await q(`select count(*) as n from ${table}`)).rows[0].n);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  store = new FlakyStore(db, () => Date.now() + ahead);
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    fleetOptions({ db }),
    paymentsOptions({ db }),
    claimsOptions({
      ...deps,
      attachments: { files: new MemoryFileStore(), scanner: new FakeScanner() },
    }),
  );
  app = await createApp(
    { trustProxy: false },
    { ...auth, controllers: merged.controllers, providers: merged.providers, idempotency: store },
  );
}, 240_000);
afterAll(async () => {
  await app?.close();
  await db?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});
beforeEach(() => {
  ahead = 0;
  store.failComplete = false;
  store.failAbort = false;
});
afterEach(() => vi.restoreAllMocks());

let ip = 0;
const post = (url: string, cookie: string, payload: object, key: string) =>
  app.inject({
    method: "POST",
    url,
    remoteAddress: `10.161.0.${++ip % 250}`,
    payload,
    headers: { origin: ORIGIN, cookie: `session=${cookie}`, "idempotency-key": key },
  }) as unknown as Promise<Res>;

async function signIn(role: string): Promise<{ id: string; cookie: string }> {
  const id = await account(testDb, role);
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  const staff = role !== "individual";
  return { id, cookie: await new SessionStore(redis).create(id, staff, validFrom) };
}

const answerLost = [409, "STATE_CONFLICT", [{ name: "request", reason: "answerLost" }]];
const busy = [409, "STATE_CONFLICT", [{ name: "request", reason: "busy" }]];
const errorOf = (r: Res) => [r.statusCode, r.json().error?.code, r.json().error?.fields];

/** A delivered order of a private customer, in any state: the superuser stands in for the order flow. */
async function orderOf(owner: Awaited<ReturnType<typeof individual>>, status: string) {
  const order = await seedOrder(testDb, {} as never, owner, { segment: "b2c" });
  await q("update core.orders set status = $2 where id = $1", [order.id, status]);
  return order;
}
async function customer() {
  const who = await signIn("individual");
  const address = (
    await q(
      `insert into core.addresses (owner_account_id, line) values ($1, 'Rue Test') returning id`,
      [who.id],
    )
  ).rows[0].id as string;
  const recipient = (
    await q(
      `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire Test', '+21620000088', $2) returning id`,
      [who.id, address],
    )
  ).rows[0].id as string;
  return { ...who, owned: { owner: who.id, address, recipient } };
}
const ticket = (code: string) => ({
  order_code: code,
  category: "damage",
  found_on: new Date(Date.now() + 3_600_000).toISOString().slice(0, 10),
  message: "Le colis est arrivé abîmé.",
});

/** The COMMIT of the transaction that ran a statement holding `marker` reaches the server; its answer never comes back. */
function loseCommitAnswer(marker: string) {
  const real = pg.Client.prototype.query;
  const marked = new WeakSet<object>();
  vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args) {
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text;
    const run = () => (real as any).apply(this, args);
    if (text?.includes(marker)) marked.add(this);
    if (text === "commit" && marked.delete(this))
      return run().then(() => {
        throw new Error("Connection terminated unexpectedly");
      }) as never;
    return run() as never;
  });
}

describe("R202 GH-438: a keyed call is never run twice", () => {
  it("R202 a staff create whose answer is not stored: same key after the lock is 409 answerLost and there is one row", async () => {
    const who = await signIn("logistics");
    const key = randomUUID();
    const before = await count("core.equipment");
    store.failComplete = true;
    expect((await post("/v1/equipment", who.cookie, { name: "Casque" }, key)).statusCode).toBe(201);
    store.failComplete = false;
    ahead = AFTER_LOCK;
    const again = await post("/v1/equipment", who.cookie, { name: "Casque" }, key);
    expect(errorOf(again)).toEqual(answerLost);
    expect(await count("core.equipment")).toBe(before + 1);
    // the same key with other content stays KEY_REUSED
    const other = await post("/v1/equipment", who.cookie, { name: "Gants" }, key);
    expect(other.json().error.code).toBe("KEY_REUSED");
  });

  it("R202 a customer's ticket whose answer is not stored: same key after the lock is 409 answerLost and there is one ticket", async () => {
    const who = await customer();
    const order = await orderOf(who.owned, "delivered");
    const key = randomUUID();
    const before = await count("core.tickets");
    store.failComplete = true;
    const first = await post("/v1/tickets", who.cookie, ticket(order.tracking), key);
    expect(first.statusCode, first.body).toBe(201);
    store.failComplete = false;
    ahead = AFTER_LOCK;
    const again = await post("/v1/tickets", who.cookie, ticket(order.tracking), key);
    expect(errorOf(again)).toEqual(answerLost);
    expect(await count("core.tickets")).toBe(before + 1);
  });

  it("R202 createPayment still gives the first payment back after the lock", async () => {
    const who = await signIn("accountant");
    const order = await orderOf(await individual(testDb), "delivered");
    const invoice = (
      await q("select id from gestion.invoices where source_order_id = $1", [order.id])
    ).rows[0].id as string;
    const body = {
      invoice_id: invoice,
      amount_millimes: 1000,
      method: "transfer",
      reference: "VIR-FAKE-1",
      paid_on: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
    };
    const key = randomUUID();
    const before = await count("gestion.payments");
    store.failComplete = true;
    const first = await post("/v1/payments", who.cookie, body, key);
    expect(first.statusCode, first.body).toBe(201);
    store.failComplete = false;
    ahead = AFTER_LOCK;
    const again = await post("/v1/payments", who.cookie, body, key);
    expect([again.statusCode, again.json().id]).toEqual([201, first.json().id]);
    expect(await count("gestion.payments")).toBe(before + 1);
  });

  it("R202 a call that wrote nothing (refused, its key never freed) is free to run again after the lock", async () => {
    const who = await signIn("logistics");
    const key = randomUUID();
    const vehicle = randomUUID();
    const body = { name: "Casque", vehicle_id: vehicle };
    store.failAbort = true;
    const first = await post("/v1/equipment", who.cookie, body, key);
    expect([first.statusCode >= 400, first.statusCode < 500], first.body).toEqual([true, true]);
    store.failAbort = false;
    await q(
      `insert into core.vehicles (id, name, kind, plate, created_at) values ($1, 'Moto Test', 'moto', '999 TU 7000', now())`,
      [vehicle],
    );
    ahead = AFTER_LOCK;
    const again = await post("/v1/equipment", who.cookie, body, key);
    expect(again.statusCode, again.body).toBe(201);
  });

  it("R202 a first call that outlives its lock while a second one took over writes nothing", async () => {
    const who = await signIn("logistics");
    const key = randomUUID();
    const before = await count("core.equipment");
    const waiting = async (n: number) => {
      for (;;) {
        const r = await q(
          "select count(*)::int as n from pg_locks where not granted and relation = 'core.equipment'::regclass",
        );
        if (r.rows[0].n >= n) return;
        await new Promise((done) => setTimeout(done, 25));
      }
    };
    await q("begin");
    await q("lock table core.equipment in share row exclusive mode");
    let first: Promise<Res>;
    let second: Promise<Res>;
    try {
      first = post("/v1/equipment", who.cookie, { name: "Casque" }, key);
      await waiting(1);
      ahead = AFTER_LOCK;
      second = post("/v1/equipment", who.cookie, { name: "Casque" }, key);
      await waiting(2);
    } finally {
      await q("commit");
    }
    const [a, b] = await Promise.all([first, second]);
    expect(errorOf(a)).toEqual(busy);
    expect(b.statusCode, b.body).toBe(201);
    expect(await count("core.equipment")).toBe(before + 1);
  });

  it("R202 a commit whose answer is lost does not free the key", async () => {
    const who = await signIn("logistics");
    const key = randomUUID();
    const before = await count("core.equipment");
    loseCommitAnswer("core.save_equipment");
    expect((await post("/v1/equipment", who.cookie, { name: "Casque" }, key)).statusCode).toBe(500);
    vi.restoreAllMocks();
    ahead = AFTER_LOCK;
    const again = await post("/v1/equipment", who.cookie, { name: "Casque" }, key);
    expect(errorOf(again)).toEqual(answerLost);
    expect(await count("core.equipment")).toBe(before + 1);
  });
});
