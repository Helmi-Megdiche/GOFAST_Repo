/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { purgeExpiredIdempotency } from "../http/idempotency-purge.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account, asApp, codeOf, individual, seedOrder } from "./cash-seed.ts";
import { FlakyStore } from "./flaky-store.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// INV3 (FIN-05, R608, DR26): the payment routes over HTTP, against a real database and Redis. The rules are tested in payments-db.int.test.ts, the
// return balance in return-balance.int.test.ts. Scenario IDs: T26, DR26, R608, R202, R605.

const ORIGIN = "https://gofast.example";
const OTHERS = [
  "management",
  "operations",
  "customer_service",
  "admin",
  "agent",
  "logistics",
  "cashier",
  "driver",
  "individual",
  "merchant",
] as const;
/** The API clock of the run (RV-08). */
const clock = { now: Date.parse("2026-12-10T09:00:00Z") };

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
/** The idempotency store and its own lead on the API clock (the 5 minute lock). */
let store: FlakyStore;
const storeClock = { ahead: 0 };
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  store = new FlakyStore(appDb, () => clock.now + storeClock.ahead);
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, paymentsOptions({ db: appDb, now: () => new Date(clock.now) }));
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: store,
    },
  );
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

type Json = Record<string, any>;
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
const deref = (node: Json): Json =>
  typeof node.$ref === "string"
    ? deref(
        (node.$ref as string)
          .split("/")
          .slice(1)
          .reduce((n: Json, k: string) => n[k], spec),
      )
    : node;
/** The answer's body against the contract's schema for that status (RV-12): it can fail. */
const matchesContract = (
  path: string,
  method: "get" | "post",
  status: number,
  body: unknown,
): boolean => {
  const validate = ajv.compile({
    ...deref(spec.paths[path][method].responses[String(status)]).content["application/json"].schema,
    components: spec.components,
  });
  const ok = validate(body);
  if (!ok) console.error(JSON.stringify(validate.errors, null, 1));
  return ok as boolean;
};
const call = (method: "GET" | "POST", url: string, cookie?: string, body?: unknown, key?: string) =>
  app.inject({
    method,
    url,
    remoteAddress: "10.34.0.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      ...(cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {}),
      ...(method === "POST" ? { "idempotency-key": key ?? randomUUID() } : {}),
    },
  }) as unknown as Promise<{ statusCode: number; json: () => Json }>;
const get = (url: string, cookie?: string) => call("GET", url, cookie);
const post = (url: string, body: unknown, cookie?: string, key?: string) =>
  call("POST", url, cookie, body, key);

type Who = { id: string; cookie: string; company?: string; address?: string; recipient?: string };
async function signIn(id: string, role: string): Promise<string> {
  const customer = role === "individual" || role === "merchant";
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  const driver =
    role === "driver"
      ? {
          deviceId: (
            await q(
              `insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id`,
              [id, randomUUID().replace(/-/g, "").padEnd(43, "A")],
            )
          ).rows[0].id as string,
          bearer: false,
        }
      : undefined;
  return new SessionStore(redis).create(id, !customer, validFrom, driver);
}
async function person(role: string, company?: string): Promise<Who> {
  const id = await account(testDb, role);
  let companyId = company;
  if (role === "merchant") {
    companyId ??= (
      await q(
        `insert into core.companies (legal_name, tax_number) values ('Societe Fictive', 'TN-FAKE-77') returning id`,
      )
    ).rows[0].id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [companyId, id],
    );
  }
  return { id, cookie: await signIn(id, role), company: companyId };
}

let accountant: Who;
let priv: Awaited<ReturnType<typeof individual>>;
beforeAll(async () => {
  accountant = await person("accountant");
  priv = await individual(testDb);
});
/** An invoice of the individual, due `total`, made by the real trigger of 0063. */
async function invoiceDue(total = 12000): Promise<string> {
  const order = await seedOrder(testDb, {} as never, priv, { segment: "b2c", total });
  await q("update core.orders set status = 'delivered' where id = $1", [order.id]);
  return (await q("select id from gestion.invoices where source_order_id = $1", [order.id])).rows[0]
    .id as string;
}
const entry = (invoice: string, over: Json = {}) => ({
  invoice_id: invoice,
  amount_millimes: 5000,
  method: "transfer",
  reference: "VIR-FAKE-9",
  paid_on: "2026-12-09",
  ...over,
});
const count = async () => Number((await q("select count(*) as n from gestion.payments")).rows[0].n);

describe("T26 DR26: the payment routes", () => {
  it("T26 DR26 only the accountant enters a payment; every other role 403, no session 401, nothing written", async () => {
    const invoice = await invoiceDue();
    const before = await count();
    for (const role of OTHERS) {
      const who = await person(role);
      const res = await post("/v1/payments", entry(invoice), who.cookie);
      expect([role, res.statusCode]).toEqual([role, 403]);
      expect([role, (await get("/v1/payments", who.cookie)).statusCode]).toEqual([role, 403]);
      expect([
        role,
        (await post(`/v1/payments/${randomUUID()}/cancel`, { reason: "x" }, who.cookie)).statusCode,
      ]).toEqual([role, 403]);
    }
    expect((await post("/v1/payments", entry(invoice))).statusCode).toBe(401);
    expect((await get("/v1/payments")).statusCode).toBe(401);
    expect(await count()).toBe(before);
  });

  it("T26 R608 enter, list and cancel: the answers match the contract; the cancel keeps who, when and why, and the invoice is due again", async () => {
    const invoice = await invoiceDue();
    const made = await post("/v1/payments", entry(invoice), accountant.cookie);
    expect(made.statusCode, JSON.stringify(made.json())).toBe(201);
    expect(matchesContract("/v1/payments", "post", 201, made.json())).toBe(true);
    expect(made.json()).toMatchObject({
      invoice_id: invoice,
      amount_millimes: 5000,
      source: "manual",
      status: "valid",
      entered_by: { id: accountant.id },
      entered_at: "2026-12-10T09:00:00.000Z",
      invoice_due_millimes: 7000,
      invoice_status: "partial",
    });
    const listed = await get(`/v1/payments?invoice_id=${invoice}`, accountant.cookie);
    expect(listed.statusCode).toBe(200);
    expect(matchesContract("/v1/payments", "get", 200, listed.json())).toBe(true);
    expect(listed.json().items.map((p: Json) => p.id)).toEqual([made.json().id]);
    clock.now += 60_000;
    const canceled = await post(
      `/v1/payments/${made.json().id}/cancel`,
      { reason: "  Chèque rejeté " },
      accountant.cookie,
    );
    expect(canceled.statusCode, JSON.stringify(canceled.json())).toBe(200);
    expect(matchesContract("/v1/payments/{id}/cancel", "post", 200, canceled.json())).toBe(true);
    expect(canceled.json()).toMatchObject({
      status: "canceled",
      canceled_at: "2026-12-10T09:01:00.000Z",
      canceled_by: { id: accountant.id },
      cancel_reason: "Chèque rejeté",
      invoice_due_millimes: 12000,
      invoice_status: "unpaid",
    });
    // it stays in the list, with its trace, and the filters see it
    const all = (
      await get(`/v1/payments?invoice_id=${invoice}&status=canceled`, accountant.cookie)
    ).json();
    expect(all.items).toHaveLength(1);
    expect(
      (await get(`/v1/payments?invoice_id=${invoice}&status=valid`, accountant.cookie)).json()
        .items,
    ).toHaveLength(0);
    expect(
      (
        await q(
          "select action from gestion.audit_events where entity = 'payment' and entity_id = $1 order by at",
          [made.json().id],
        )
      ).rows
        .map((r) => r.action)
        .sort(),
    ).toEqual(["paymentCanceled", "paymentEntered"]);
    // R608 a second cancel is 409 alreadyCanceled; an unknown payment 404
    const again = await post(
      `/v1/payments/${made.json().id}/cancel`,
      { reason: "encore" },
      accountant.cookie,
    );
    expect([again.statusCode, again.json().error.code, again.json().error.fields]).toEqual([
      409,
      "STATE_CONFLICT",
      [{ name: "status", reason: "alreadyCanceled" }],
    ]);
    expect(
      (await post(`/v1/payments/${randomUUID()}/cancel`, { reason: "x" }, accountant.cookie))
        .statusCode,
    ).toBe(404);
  });

  it("R608 partial then full payment: unpaid -> partial -> paid; exceedsDue, futureDate, invoiceNotFound are 422 with nothing written; blank reference is 400 required", async () => {
    const invoice = await invoiceDue(10000);
    const a = await post(
      "/v1/payments",
      entry(invoice, { amount_millimes: 4000 }),
      accountant.cookie,
    );
    expect(a.json()).toMatchObject({ invoice_status: "partial", invoice_due_millimes: 6000 });
    const written = await count();
    const refuse = async (body: Json, status: number, code: string, fields: unknown) => {
      const res = await post("/v1/payments", body, accountant.cookie);
      expect([res.statusCode, res.json().error.code, res.json().error.fields]).toEqual([
        status,
        code,
        fields,
      ]);
    };
    await refuse(entry(invoice, { amount_millimes: 6001 }), 422, "RULE_REFUSED", [
      { name: "amount_millimes", reason: "exceedsDue" },
    ]);
    await refuse(entry(invoice, { paid_on: "2026-12-11" }), 422, "RULE_REFUSED", [
      { name: "paid_on", reason: "futureDate" },
    ]);
    await refuse(entry(randomUUID()), 422, "RULE_REFUSED", [
      { name: "invoice_id", reason: "invoiceNotFound" },
    ]);
    await refuse(entry(invoice, { reference: "   " }), 400, "VALIDATION_FAILED", [
      { name: "reference", reason: "required" },
    ]);
    expect(
      (await post("/v1/payments", entry(invoice, { amount_millimes: 0 }), accountant.cookie))
        .statusCode,
    ).toBe(400);
    expect(
      (await post(`/v1/payments/${a.json().id}/cancel`, { reason: "  " }, accountant.cookie)).json()
        .error.fields,
    ).toEqual([{ name: "reason", reason: "required" }]);
    expect(await count()).toBe(written);
    const b = await post(
      "/v1/payments",
      entry(invoice, { amount_millimes: 6000, method: "cash", reference: "REC-1" }),
      accountant.cookie,
    );
    expect(b.json()).toMatchObject({ invoice_status: "paid", invoice_due_millimes: 0 });
    // a paid invoice refuses any more
    await refuse(entry(invoice, { amount_millimes: 1 }), 422, "RULE_REFUSED", [
      { name: "amount_millimes", reason: "exceedsDue" },
    ]);
  });

  it("R202 replay with the same key answers the same body and writes once; other content with the key is 409 KEY_REUSED", async () => {
    const invoice = await invoiceDue();
    const key = randomUUID();
    const one = await post("/v1/payments", entry(invoice), accountant.cookie, key);
    const before = await count();
    const two = await post("/v1/payments", entry(invoice), accountant.cookie, key);
    expect([two.statusCode, two.json()]).toEqual([201, one.json()]);
    expect(await count()).toBe(before);
    const other = await post(
      "/v1/payments",
      entry(invoice, { amount_millimes: 1000 }),
      accountant.cookie,
      key,
    );
    expect([other.statusCode, other.json().error.code]).toEqual([409, "KEY_REUSED"]);
    expect(await count()).toBe(before);
    // the cancel replays too
    const ckey = randomUUID();
    const c1 = await post(
      `/v1/payments/${one.json().id}/cancel`,
      { reason: "erreur" },
      accountant.cookie,
      ckey,
    );
    const c2 = await post(
      `/v1/payments/${one.json().id}/cancel`,
      { reason: "erreur" },
      accountant.cookie,
      ckey,
    );
    expect([c2.statusCode, c2.json()]).toEqual([200, c1.json()]);
    const c3 = await post(
      `/v1/payments/${one.json().id}/cancel`,
      { reason: "autre" },
      accountant.cookie,
      ckey,
    );
    expect(c3.statusCode).toBe(409);
  });

  it("R608 the list is newest first with cursor pages, and filters by customer and dates", async () => {
    const invoice = await invoiceDue(100000);
    for (const [i, day] of ["2026-12-01", "2026-12-02", "2026-12-03"].entries()) {
      clock.now += 1000;
      await post(
        "/v1/payments",
        entry(invoice, { amount_millimes: 1000 * (i + 1), paid_on: day, reference: `L-${i}` }),
        accountant.cookie,
      );
    }
    const page1 = (
      await get(`/v1/payments?invoice_id=${invoice}&limit=2`, accountant.cookie)
    ).json();
    expect(page1.items.map((p: Json) => p.reference)).toEqual(["L-2", "L-1"]);
    expect(page1.next_cursor).toEqual(expect.any(String));
    const page2 = (
      await get(
        `/v1/payments?invoice_id=${invoice}&limit=2&cursor=${page1.next_cursor}`,
        accountant.cookie,
      )
    ).json();
    expect(page2.items.map((p: Json) => p.reference)).toEqual(["L-0"]);
    expect(page2.next_cursor).toBeNull();
    const mine = (
      await get(
        `/v1/payments?customer_id=${priv.owner}&from=2026-12-02&to=2026-12-02&invoice_id=${invoice}`,
        accountant.cookie,
      )
    ).json();
    expect(mine.items.map((p: Json) => p.reference)).toEqual(["L-1"]);
    const byMethod = (m: string) =>
      get(`/v1/payments?invoice_id=${invoice}&method=${m}`, accountant.cookie).then(
        (r) => r.json().items as Json[],
      );
    expect((await byMethod("transfer")).length).toBe(3);
    expect(await byMethod("cash")).toEqual([]);
    expect((await byMethod("transfer")).every((p) => p.collected_by === null)).toBe(true);
    expect((await get("/v1/payments?method=bogus", accountant.cookie)).statusCode).toBe(400);
    expect((await get("/v1/payments?cursor=zz", accountant.cookie)).statusCode).toBe(400);
  });
});

describe("BO-10: the payments of one customer record", () => {
  it("BO-10 DR26: customer_record_id brings the payments on a company's invoices of every member, or a private customer's", async () => {
    const companyA = (
      await q(
        `insert into core.companies (legal_name) values ('Societe Fictive Deux') returning id`,
      )
    ).rows[0].id as string;
    const addressA = (
      await q(
        `insert into core.addresses (owner_company_id, line) values ($1, 'Rue Societe') returning id`,
        [companyA],
      )
    ).rows[0].id as string;
    const boss = await person("merchant", companyA);
    const member = await person("merchant", companyA);
    const buyer = await individual(testDb);
    // a member buying in their own name
    const own = { ...(await individual(testDb)), owner: member.id };
    await q("update core.addresses set owner_account_id = $2 where id = $1", [
      own.address,
      own.owner,
    ]);
    await q("update core.recipients set owner_account_id = $2 where id = $1", [
      own.recipient,
      own.owner,
    ]);
    /** One delivered order, its invoice, and one payment on it with this reference. */
    const paid = async (reference: string, who: typeof buyer, userA?: string) => {
      const order = await seedOrder(testDb, { userA: userA!, companyA, addressA }, who, {
        segment: userA ? "b2b" : "b2c",
        total: 12000,
      });
      await q("update core.orders set status = 'delivered' where id = $1", [order.id]);
      const { id } = (
        await q("select id from gestion.invoices where source_order_id = $1", [order.id])
      ).rows[0];
      clock.now += 1000;
      const res = await post("/v1/payments", entry(id, { reference }), accountant.cookie);
      expect(res.statusCode).toBe(201);
    };
    await paid("REC-BOSS", buyer, boss.id);
    await paid("REC-MEMBER", buyer, member.id);
    await paid("REC-PRIVATE", buyer);
    await paid("REC-OWN", own);

    const list = async (query: string) =>
      (await get(`/v1/payments?${query}`, accountant.cookie)).json();
    const refs = async (id: string) =>
      ((await list(`customer_record_id=${id}`)).items as Json[]).map((p) => p.reference);
    expect(await refs(companyA)).toEqual(["REC-MEMBER", "REC-BOSS"]);
    expect(await refs(buyer.owner)).toEqual(["REC-PRIVATE"]);
    expect(await refs(member.id)).toEqual(["REC-OWN"]);
    expect(await refs(boss.id)).toEqual([]);
    expect(await refs(randomUUID())).toEqual([]);
    const page1 = await list(`customer_record_id=${companyA}&limit=1`);
    const page2 = await list(`customer_record_id=${companyA}&limit=1&cursor=${page1.next_cursor}`);
    expect([...page1.items, ...page2.items].map((p: Json) => p.reference)).toEqual([
      "REC-MEMBER",
      "REC-BOSS",
    ]);
    expect(page2.next_cursor).toBeNull();

    const url = `/v1/payments?customer_record_id=${companyA}`;
    for (const role of OTHERS)
      expect([role, (await get(url, (await person(role)).cookie)).statusCode]).toEqual([role, 403]);
    expect((await get(url)).statusCode).toBe(401);
    expect((await get("/v1/payments?customer_record_id=nope", accountant.cookie)).statusCode).toBe(
      400,
    );
  });
});

describe("R202 R608 T26 DR26: a payment is recorded once, whatever happens to its idempotency key", () => {
  const DAY = 24 * 3_600_000;
  const payments = async (invoice: string) =>
    (await q("select id from gestion.payments where invoice_id = $1", [invoice])).rows.length;
  const state = async (invoice: string) => ({
    payments: await payments(invoice),
    due: (await q("select due_millimes from gestion.invoices where id = $1", [invoice])).rows[0]
      .due_millimes as string,
    audit: Number(
      (await q("select count(*) as n from gestion.audit_events where entity = 'payment'")).rows[0]
        .n,
    ),
  });
  /** As after a lost COMMIT answer: the key row is gone, the payment is there. */
  const loseKey = async (key: string) =>
    expect(
      (await q("delete from core.idempotency_keys where scope like '%|' || $1", [key])).rowCount,
    ).toBe(1);
  const send = (body: Json, key: string) => post("/v1/payments", body, accountant.cookie, key);

  it("R202 T26 complete() failing after the commit: 201 with the payment, and the same key never makes a second row, also after the 5 minute lock", async () => {
    const invoice = await invoiceDue();
    const key = randomUUID();
    store.failComplete = true;
    try {
      const one = await send(entry(invoice), key);
      expect(one.statusCode, JSON.stringify(one.json())).toBe(201);
      // within the lock the call is still "running": busy after the wait, nothing written
      expect((await send(entry(invoice), key)).statusCode).toBe(409);
      expect(await payments(invoice)).toBe(1);
      storeClock.ahead = 300_001;
      const two = await send(entry(invoice), key);
      expect([two.statusCode, two.json().id]).toEqual([201, one.json().id]);
      expect(await payments(invoice)).toBe(1);
    } finally {
      store.failComplete = false;
      storeClock.ahead = 0;
    }
  }, 90_000);

  for (const [what, amount] of [
    ["a partial payment", 5000],
    ["the whole due", 12000],
  ] as const)
    it(`R202 DR26 the key row lost, the same call again (${what}): 201, the same payment, one row, due and audit unchanged`, async () => {
      const invoice = await invoiceDue(12000);
      const key = randomUUID();
      const body = entry(invoice, { amount_millimes: amount });
      const one = await send(body, key);
      expect(one.statusCode, JSON.stringify(one.json())).toBe(201);
      const before = await state(invoice);
      await loseKey(key);
      // the reference is compared trimmed
      const two = await send({ ...body, reference: `  ${body.reference} ` }, key);
      expect([two.statusCode, two.json()]).toEqual([201, one.json()]);
      expect(await state(invoice)).toEqual(before);
    });

  it("R202 DR26 the key row lost, the same key with other content: 409 KEY_REUSED, nothing written", async () => {
    const invoice = await invoiceDue();
    const other = await invoiceDue();
    const key = randomUUID();
    expect((await send(entry(invoice), key)).statusCode).toBe(201);
    const before = await state(invoice);
    for (const over of [
      { amount_millimes: 1000 },
      { method: "cash" },
      { reference: "VIR-FAKE-10" },
      { paid_on: "2026-12-08" },
      { invoice_id: other },
    ]) {
      await loseKey(key);
      const res = await send(entry(invoice, over), key);
      expect([over, res.statusCode, res.json().error?.code]).toEqual([over, 409, "KEY_REUSED"]);
      // the refused call keeps no key row of its own (abort): put one back for the next turn
      await q(
        `insert into core.idempotency_keys (scope, fingerprint, token, locked_until, expires_at, status)
         values ('x|' || $1, 'x', gen_random_uuid(), now(), now(), 'running')`,
        [key],
      );
    }
    expect(await state(invoice)).toEqual(before);
    expect(await payments(other)).toBe(0);
  });

  it("R202 another key with the same body is a second payment", async () => {
    const invoice = await invoiceDue();
    const one = await send(entry(invoice), randomUUID());
    const two = await send(entry(invoice), randomUUID());
    expect([one.statusCode, two.statusCode]).toEqual([201, 201]);
    expect(two.json().id).not.toBe(one.json().id);
    expect(await payments(invoice)).toBe(2);
  });

  it("R202 24 h later the key may be used again, before any purge; the worker purges the expired scopes only", async () => {
    const invoice = await invoiceDue();
    const old = randomUUID();
    const key = randomUUID();
    expect((await send(entry(invoice, { amount_millimes: 1000 }), old)).statusCode).toBe(201);
    const one = await send(entry(invoice, { amount_millimes: 2000 }), key);
    const started = clock.now;
    clock.now += DAY + 1000;
    const workerDb = new Db(testDb.url("fastgo_worker"), 1);
    try {
      const two = await send(entry(invoice, { amount_millimes: 2000 }), key);
      expect(two.statusCode, JSON.stringify(two.json())).toBe(201);
      expect(two.json().id).not.toBe(one.json().id);
      expect(await payments(invoice)).toBe(3);
      const scopes = async (k: string) =>
        (await q("select 1 from gestion.entry_keys where scope like '%|' || $1", [k])).rows.length;
      expect([await scopes(old), await scopes(key)]).toEqual([1, 1]);
      await purgeExpiredIdempotency(workerDb, () => new Date(clock.now));
      expect([await scopes(old), await scopes(key)]).toEqual([0, 1]);
    } finally {
      clock.now = started;
      await workerDb.close();
    }
  });

  it("R202 RV-21 the definer refuses a scope with no expiry, and another actor's use of a live scope", async () => {
    const invoice = await invoiceDue();
    const create = (who: string, expires: string | null) =>
      asApp(
        testDb,
        { user: who, role: "accountant" },
        "select gestion.create_payment($1, 1000, 'cash', 'REC-FAKE-1', '2026-12-09', '2026-12-10T09:00:00Z', $2, $3::timestamptz)",
        [invoice, `test|${invoice}`, expires],
      );
    expect(await codeOf(create(accountant.id, null))).toBe("22023");
    expect(await payments(invoice)).toBe(0);
    await create(accountant.id, "2026-12-11T09:00:00Z");
    const second = await person("accountant");
    await expect(create(second.id, "2026-12-11T09:00:00Z")).rejects.toMatchObject({
      hint: "keyReused",
    });
    expect(await payments(invoice)).toBe(1);
  });
});
