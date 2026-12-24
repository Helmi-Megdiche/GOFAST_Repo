/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { bundledSpecPath } from "../http/spec.ts";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { multipartForm } from "../contact/multipart-form.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { account } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// MER3 (PRO-05, R211, T41): the outstanding balance and the stop of payment on account, over HTTP against a real database and Redis.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;
const ZONE = randomUUID();

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10, 36)}, true)`,
    [ZONE],
  );
  const deps = { db: appDb, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions({ ...deps, webUrl: "https://app.gofast.example", guest: auth.csrf }),
    merchantsOptions({ db: appDb, redis, imports: { redis, authSecret: SECRET } }),
    paymentsOptions({ db: appDb }),
  );
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb),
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
type Res = { statusCode: number; json: () => any };
const call = (method: "GET" | "POST" | "PATCH", url: string, cookie?: string, body?: unknown) =>
  app.inject({
    method,
    url,
    remoteAddress: "10.41.0.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      origin: ORIGIN,
      ...(cookie ? { cookie: `session=${cookie}` } : {}),
      ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}),
    },
  }) as unknown as Promise<Res>;
const problem = (r: Res) => [
  r.statusCode,
  r.json().error?.fields?.map((f: any) => `${f.name}:${f.reason}`),
];

type Who = { id: string; cookie: string; phone: string; company: string };
async function signIn(id: string, customer: boolean): Promise<string> {
  const v = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return new SessionStore(redis).create(id, !customer, v);
}
async function staff(role: string): Promise<Who> {
  const id = await account(testDb, role);
  return { id, phone: "", company: "", cookie: await signIn(id, role === "individual") };
}
/** A merchant with a verified phone; `limit` null: no approved contract. */
async function merchant(limit: number | null = 1_000_000_000): Promise<Who> {
  const id = await account(testDb, "merchant");
  const company = (
    await q("insert into core.companies (legal_name) values ('Boutique Fictive') returning id")
  ).rows[0].id as string;
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [company, id],
  );
  await q("update core.accounts set phone_verified_at = now() where id = $1", [id]);
  const phone = (await q("select phone_e164 from core.accounts where id = $1", [id])).rows[0]
    .phone_e164 as string;
  if (limit !== null) await approved(company, limit, id);
  return { id, company, phone, cookie: await signIn(id, true) };
}
/** An approved contract with terms of 0 days: an invoice is due the day it is issued. */
async function approved(company: string, limit: number, by: string): Promise<void> {
  const id = (
    await q(
      "insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, created_by) values ($1, $2, 0, 'weekly', $3) returning id",
      [company, limit, by],
    )
  ).rows[0].id as string;
  await q(
    "update core.contracts set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
    [id, by],
  );
}
const setLimit = async (m: Who, limit: number) => {
  await q(
    "update core.contracts set status = 'ended', ended_at = now() where company_id = $1 and status = 'approved'",
    [m.company],
  );
  await approved(m.company, limit, m.id);
};

const hoursAhead = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const SENDER = "12 Rue Test Credit";
const RECIPIENT = "34 Avenue Test Credit";
async function orderBody(m: Who, over: Json = {}): Promise<Json> {
  const res = await call("POST", "/v1/quotes", undefined, {
    service: "standard",
    parcel_type: "small",
    parcels: [{ weight_g: 1000 }],
    departure: { text: SENDER, pin: { x: 10.05, y: 36.05 } },
    arrival: { text: RECIPIENT, pin: { x: 10.06, y: 36.05 } },
  });
  expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
  const quote = res.json();
  return {
    quote_id: quote.id,
    accepted_total_millimes: quote.total_millimes,
    sender: {
      name: "Boutique Fictive",
      phone: m.phone,
      address: { text: SENDER, pin: { x: 10.05, y: 36.05 } },
      slot: { start_at: hoursAhead(24), end_at: hoursAhead(26) },
    },
    recipient: {
      name: "Destinataire Test",
      phone: "+21620999001",
      address: { text: RECIPIENT, pin: { x: 10.06, y: 36.05 } },
      sms_locale: "fr",
    },
    parcel: {
      type: "small",
      parcels: [{ weight_g: 1000 }],
      content: "Documents",
      fragile: false,
      packaging: false,
    },
    service: { code: "standard" },
    payment_mode: "account",
    terms_accepted: true,
    ...over,
  };
}
const order = async (m: Who, over: Json = {}) =>
  call("POST", "/v1/orders", m.cookie, await orderBody(m, over));
const PRICE = async (m: Who) => (await orderBody(m)).accepted_total_millimes as number;
const ordersOf = async (m: Who) =>
  Number(
    (await q("select count(*) as n from core.orders where owner_company_id = $1", [m.company]))
      .rows[0].n,
  );
const balance = (who: Who, company?: string) =>
  call("GET", `/v1/credit-balance${company ? `?company_id=${company}` : ""}`, who.cookie);

/** Ends every open order of the company two months ago: its lines go to the draft of that month. */
async function deliver(m: Who): Promise<void> {
  await q("alter table core.orders disable trigger orders_touch");
  try {
    await q(
      "update core.orders set status = 'delivered', ended_at = now() - interval '62 days' where owner_company_id = $1",
      [m.company],
    );
  } finally {
    await q("alter table core.orders enable trigger orders_touch");
  }
}
/** The accountant issues the company's draft as of 31 days ago (the month is over, terms 0): the invoice is overdue today. */
async function issue(m: Who, accountant: Who): Promise<string> {
  const draft = (
    await q("select id from gestion.invoice_drafts where company_id = $1", [m.company])
  ).rows[0].id as string;
  await appDb.withActor(
    { userId: accountant.id, accountId: accountant.id, role: "accountant" },
    (tx) =>
      tx.execute(
        sql`select gestion.issue_invoice_draft(${draft}::uuid, now() - interval '31 days')`,
      ),
  );
  return (await q("select id from gestion.invoices where company_id = $1", [m.company])).rows[0]
    .id as string;
}

const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
const deref = (node: any): any => {
  if (Array.isArray(node)) return node.map(deref);
  if (node === null || typeof node !== "object") return node;
  if (typeof node.$ref === "string")
    return deref(
      node.$ref
        .slice(2)
        .split("/")
        .reduce((o: any, k: string) => o[k], spec),
    );
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, deref(v)]));
};
const matchesContract = (body: unknown) =>
  ajv.validate(
    deref(spec.paths["/v1/credit-balance"].get.responses["200"].content["application/json"].schema),
    body,
  );

describe("T41 R211: the limit on an order on account", () => {
  it("T41 R211: a web order above what is left is refused and writes nothing; a total equal to it passes; cash is not concerned", async () => {
    const m = await merchant();
    const price = await PRICE(m);
    await setLimit(m, price - 1);
    expect(problem(await order(m))).toEqual([422, ["payment_mode:creditLimitExceeded"]]);
    expect(await ordersOf(m)).toBe(0);
    await setLimit(m, price);
    expect((await order(m)).statusCode).toBe(201);
    expect(problem(await order(m))).toEqual([422, ["payment_mode:creditLimitExceeded"]]);
    expect((await order(m, { payment_mode: "cashPickup" })).statusCode).toBe(201);
    expect(await ordersOf(m)).toBe(2);
  });

  it("T41 R211: a phone order by an agent is refused above the customer's limit, and passes within it", async () => {
    const agent = await staff("agent");
    const m = await merchant(0);
    const phoneOrder = async () =>
      call("POST", "/v1/orders", agent.cookie, await orderBody(m, { customer_id: m.id }));
    expect(problem(await phoneOrder())).toEqual([422, ["payment_mode:creditLimitExceeded"]]);
    expect(await ordersOf(m)).toBe(0);
    await setLimit(m, await PRICE(m));
    expect((await phoneOrder()).statusCode).toBe(201);
  });

  it("T41 R211: two orders at once whose sum passes the limit: exactly one is created", async () => {
    for (let round = 0; round < 3; round++) {
      const m = await merchant();
      const price = await PRICE(m);
      await setLimit(m, price * 2 - 1);
      const bodies = [await orderBody(m), await orderBody(m)];
      const answers = await Promise.all(bodies.map((b) => call("POST", "/v1/orders", m.cookie, b)));
      expect(answers.map((a) => a.statusCode).sort()).toEqual([201, 422]);
      expect(problem(answers.find((a) => a.statusCode === 422)!)[1]).toEqual([
        "payment_mode:creditLimitExceeded",
      ]);
      expect(await ordersOf(m)).toBe(1);
    }
  });

  it("T41 R211 BO-04 #379: an edit that raises an account order above what is left is refused for every staff role and writes nothing; equal passes", async () => {
    // A price that follows the weight, so a heavier parcel costs more (the default settings charge nothing per kilogram).
    await q("update core.pricing_settings set weight_per_kg_millimes = 1000");
    const m = await merchant();
    const { id, total_millimes: before } = (await order(m)).json();
    const heavier = (total: number | null) => ({
      parcel: { parcels: [{ weight_g: 9000 }] },
      accepted_total_millimes: total,
    });
    const agent = await staff("agent");
    const shown = await call("PATCH", `/v1/orders/${id}`, agent.cookie, heavier(null));
    expect(shown.statusCode, JSON.stringify(shown.json())).toBe(200);
    const after = shown.json().total_millimes as number;
    expect(after).toBeGreaterThan(before);
    const stored = async () =>
      Number(
        (await q("select total_millimes from core.orders where id = $1", [id])).rows[0]
          .total_millimes,
      );

    await setLimit(m, after - 1);
    for (const role of ["agent", "operations", "logistics", "admin"]) {
      const who = await staff(role);
      for (const total of [null, after])
        expect(
          problem(await call("PATCH", `/v1/orders/${id}`, who.cookie, heavier(total))),
          role,
        ).toEqual([422, ["accepted_total_millimes:creditLimitExceeded"]]);
    }
    expect(await stored()).toBe(before);

    // A change that costs nothing more passes, even with the company already above its limit.
    await setLimit(m, 0);
    const renamed = await call("PATCH", `/v1/orders/${id}`, agent.cookie, {
      sender: { name: "Boutique Fictive Deux" },
      accepted_total_millimes: before,
    });
    expect(renamed.json()).toMatchObject({ applied: true, total_millimes: before });

    await setLimit(m, after);
    const logistics = await staff("logistics");
    const done = await call("PATCH", `/v1/orders/${id}`, logistics.cookie, heavier(after));
    expect(done.json()).toMatchObject({ applied: true, total_millimes: after });
    expect(await stored()).toBe(after);
  });

  it("T41 R211: the check under its lock waits for another check of the same company until its transaction ends", async () => {
    const m = await merchant(100);
    const actor = { userId: m.id, accountId: m.company, role: "merchant" as const };
    const check = (tx: any) =>
      tx
        .execute(sql`select core.account_credit_check(${m.company}::uuid, 100, now()) as r`)
        .then((x: any) => x.rows[0].r as string | null);
    let release!: () => void;
    let locked!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const taken = new Promise<void>((r) => (locked = r));
    const first = appDb.withActor(actor, async (tx) => {
      expect(await check(tx)).toBeNull();
      locked();
      await held;
    });
    await taken;
    let done = false;
    const second = appDb.withActor(actor, check).then((r) => ((done = true), r));
    await new Promise((r) => setTimeout(r, 300));
    expect(done).toBe(false);
    release();
    await first;
    expect(await second).toBeNull();
  });
});

describe("T41 R211: a late invoice", () => {
  it("T41 R211: an invoice is not late on its due_on, to the last second in Tunis, and is late from the next midnight", async () => {
    const accountant = await staff("accountant");
    const m = await merchant();
    expect((await order(m)).statusCode).toBe(201);
    await deliver(m);
    const invoice = await issue(m, accountant);
    const overdueAt = async (shift: string) =>
      appDb.withActor({ userId: m.id, accountId: m.company, role: "merchant" }, async (tx) => {
        const r = await tx.execute(
          sql`select b.overdue_invoices as n from gestion.invoices i,
                core.credit_balance(${m.company}::uuid, ((i.due_on + 1)::timestamp at time zone 'Africa/Tunis') + ${shift}::interval) b
               where i.id = ${invoice}::uuid`,
        );
        return Number((r.rows[0] as { n: number }).n);
      });
    expect(await overdueAt("-1 second")).toBe(0);
    expect(await overdueAt("0 seconds")).toBe(1);
  });

  it("T41 R211: the balance moves from open orders to unbilled to invoiced; an overdue invoice blocks; paying it lifts the stop", async () => {
    const accountant = await staff("accountant");
    const m = await merchant();
    const price = await PRICE(m);
    expect((await order(m)).statusCode).toBe(201);
    expect((await balance(m)).json()).toMatchObject({
      open_orders_millimes: price,
      unbilled_millimes: 0,
      invoiced_due_millimes: 0,
      outstanding_millimes: price,
    });
    await deliver(m);
    const unbilled = (await balance(m)).json();
    expect(unbilled).toMatchObject({ open_orders_millimes: 0, invoiced_due_millimes: 0 });
    expect(unbilled.unbilled_millimes).toBeGreaterThan(0);

    const invoice = await issue(m, accountant);
    const late = (await balance(m)).json();
    expect(late).toMatchObject({
      unbilled_millimes: 0,
      invoiced_due_millimes: unbilled.unbilled_millimes,
      overdue_invoices: 1,
      account_payment: "invoiceOverdue",
    });
    expect(problem(await order(m))).toEqual([422, ["payment_mode:invoiceOverdue"]]);
    expect((await order(m, { payment_mode: "cashPickup" })).statusCode).toBe(201);

    const paid = await call("POST", "/v1/payments", accountant.cookie, {
      invoice_id: invoice,
      amount_millimes: late.invoiced_due_millimes,
      method: "transfer",
      reference: "VIR-FAKE-41",
      paid_on: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
    });
    expect(paid.statusCode, JSON.stringify(paid.json())).toBe(201);
    expect((await balance(m)).json()).toMatchObject({
      invoiced_due_millimes: 0,
      overdue_invoices: 0,
      account_payment: "allowed",
    });
    expect((await order(m)).statusCode).toBe(201);
  });

  it("T41 R211 R204: an old monthly invoice of 0 is settled from the start and never blocks an order on account", async () => {
    const m = await merchant();
    const [invoice] = (
      await q(
        `insert into gestion.invoices (number, customer_id, company_id, issued_at, net_millimes, total_millimes, due_millimes, buyer_name, period, due_on)
         values ('FAC-2024-0000001', $1, $2, '2024-12-01T09:00:00Z', 0, 0, 0, 'Societe Test', '2024-11', '2024-12-31') returning status`,
        [m.id, m.company],
      )
    ).rows;
    expect(invoice).toEqual({ status: "paid" });
    expect((await balance(m)).json()).toMatchObject({
      invoiced_due_millimes: 0,
      overdue_invoices: 0,
      account_payment: "allowed",
    });
    expect((await order(m)).statusCode).toBe(201);
  });
});

describe("T41 R211: the order import", () => {
  const HEADER = "Nom;Téléphone;Adresse;Ville;Contenu;Poids_kg;Cod_tnd;Repère;Instructions";
  const line = (n: number) => `Client ${n};2099910${n};${n} Rue Test;alpha;Livres;1;;;`;
  const file = Buffer.from([HEADER, line(1), line(2), line(3)].join("\r\n"), "utf8");
  const slot = { pickup_start_at: hoursAhead(24), pickup_end_at: hoursAhead(26) };
  const send = (m: Who, over: Record<string, string> = {}) => {
    const form = multipartForm(
      {
        service: "standard",
        parcel_type: "small",
        payment_mode: "account",
        pickup_address: SENDER,
        pickup_zone_id: ZONE,
        ...slot,
        ...over,
      },
      [{ filename: "commandes.csv", type: "text/csv", bytes: file }],
    );
    return app.inject({
      method: "POST",
      url: "/v1/order-imports",
      remoteAddress: "10.41.0.2",
      payload: form.payload,
      headers: {
        ...form.headers,
        cookie: `session=${m.cookie}`,
        origin: ORIGIN,
        "idempotency-key": randomUUID(),
      },
    }) as unknown as Promise<Res>;
  };

  it("T41 R211: the dry run and the real send refuse the line that passes what is left; the lines before it are created", async () => {
    const m = await merchant();
    const free = await send(m, { dry_run: "true" });
    expect(free.statusCode, JSON.stringify(free.json())).toBe(201);
    const price = free.json().lines[0].price_millimes as number;
    await setLimit(m, price * 2);
    const want = [
      ["valid", []],
      ["valid", []],
      ["refused", [{ name: "order", reason: "creditLimitExceeded" }]],
    ];
    const dry = (await send(m, { dry_run: "true" })).json();
    expect(dry.lines.map((l: any) => [l.status, l.errors])).toEqual(want);
    expect(dry.total_millimes).toBe(price * 2);
    expect(await ordersOf(m)).toBe(0);
    const real = await send(m, { accepted_total_millimes: String(price * 2) });
    expect(real.statusCode, JSON.stringify(real.json())).toBe(201);
    expect(real.json().lines.map((l: any) => [l.status, l.errors])).toEqual([
      ["created", []],
      ["created", []],
      want[2],
    ]);
    expect(await ordersOf(m)).toBe(2);
  });

  it("T41 R211: with an overdue invoice the whole file is refused; without a contract it is contractRequired", async () => {
    const accountant = await staff("accountant");
    const m = await merchant();
    expect((await order(m)).statusCode).toBe(201);
    await deliver(m);
    await issue(m, accountant);
    expect(problem(await send(m))).toEqual([422, ["payment_mode:invoiceOverdue"]]);
    expect(problem(await send(await merchant(null)))).toEqual([
      422,
      ["payment_mode:contractRequired"],
    ]);
  });
});

describe("T41 R211: GET /v1/credit-balance", () => {
  it("T41 R211: a merchant reads its own, the staff of DR14 read it by company_id; the answer matches the contract", async () => {
    const m = await merchant(50_000);
    const want = {
      company_id: m.company,
      credit_limit_millimes: 50_000,
      payment_terms_days: 0,
      outstanding_millimes: 0,
      open_orders_millimes: 0,
      unbilled_millimes: 0,
      invoiced_due_millimes: 0,
      available_millimes: 50_000,
      overdue_invoices: 0,
      account_payment: "allowed",
    };
    const own = await balance(m);
    expect(own.statusCode).toBe(200);
    expect(own.json()).toEqual(want);
    expect(matchesContract(own.json())).toBe(true);
    for (const role of ["management", "operations", "accountant", "admin"]) {
      const res = await balance(await staff(role), m.company);
      expect([role, res.statusCode, res.json()]).toEqual([role, 200, want]);
    }
  });

  it("T41 R211: without a contract the limit and what is left are null; nothing left is creditLimitReached, never below 0", async () => {
    const none = (await balance(await merchant(null))).json();
    expect(none).toMatchObject({
      credit_limit_millimes: null,
      payment_terms_days: null,
      available_millimes: null,
      account_payment: "contractRequired",
    });
    expect(matchesContract(none)).toBe(true);
    const m = await merchant();
    expect((await order(m)).statusCode).toBe(201);
    await setLimit(m, 1);
    expect((await balance(m)).json()).toMatchObject({
      available_millimes: 0,
      account_payment: "creditLimitReached",
    });
  });

  it("T41 R211: company_id is 400 staffOnly for a merchant and 400 required for staff; unknown or closed is 404; other roles 403, no session 401", async () => {
    const m = await merchant();
    const other = await merchant();
    const ops = await staff("operations");
    for (const id of [m.company, other.company])
      expect(problem(await balance(m, id))).toEqual([400, ["company_id:staffOnly"]]);
    expect(problem(await balance(ops))).toEqual([400, ["company_id:required"]]);
    expect((await balance(ops, "not-a-uuid")).statusCode).toBe(400);
    expect((await balance(ops, randomUUID())).statusCode).toBe(404);
    await q("update core.companies set status = 'closed' where id = $1", [other.company]);
    expect((await balance(ops, other.company)).statusCode).toBe(404);
    for (const role of ["agent", "logistics", "customer_service", "cashier", "individual"]) {
      const res = await balance(await staff(role), m.company);
      expect([role, res.statusCode]).toEqual([role, 403]);
    }
    expect((await call("GET", "/v1/credit-balance")).statusCode).toBe(401);
  });

  it("T41 R211: the definers answer the company's own merchant and the staff only", async () => {
    const m = await merchant();
    const other = await merchant();
    const ask = (role: string, companyId: string) =>
      appDb.withActor(
        { userId: other.id, accountId: companyId, role: role as never },
        async (tx) => {
          const rows = await tx.execute(
            sql`select * from core.credit_balance(${m.company}::uuid, now())`,
          );
          const check = await tx.execute(
            sql`select core.account_credit_check(${m.company}::uuid, 1, now()) as r`,
          );
          return [rows.rows.length, (check.rows[0] as Json).r];
        },
      );
    expect(await ask("merchant", other.company)).toEqual([0, "contractRequired"]);
    expect(await ask("customer_service", other.company)).toEqual([0, "contractRequired"]);
    for (const role of ["agent", "operations", "logistics"])
      expect(await ask(role, "")).toEqual([1, null]);
  });
});
