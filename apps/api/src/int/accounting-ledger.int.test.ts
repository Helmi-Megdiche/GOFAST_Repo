/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { bundledSpecPath } from "../http/spec.ts";
import { parse } from "yaml";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountingOptions } from "../accounting/wiring.ts";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { refundsOptions } from "../refunds/wiring.ts";
import { account, asApp, individual, seedMission, seedOrder } from "./cash-seed.ts";
import { codMerchant, codParcel, countSession, monthlyInvoice } from "./cod-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// XA9 (GES-05, DR02): the accounting journals and the ledger of A24 over HTTP, against a real database and Redis. One world holds a record of
// every kind; payments, refunds and the COD payout go through their routes, credit notes and counts through their definers. Fake names and phones.

const ORIGIN = "https://gofast.example";
const ALL = "from=2026-01-01&to=2026-12-31";
const READERS = ["accountant", "management", "operations", "admin"] as const;
const OTHERS = [
  "customer_service",
  "agent",
  "logistics",
  "cashier",
  "driver",
  "individual",
  "merchant",
] as const;
const JOURNALS = ["sales", "bank", "cash", "misc"] as const;
const ACCOUNTS = [
  "customers",
  "bank",
  "revenue",
  "vat",
  "stamp",
  "cashDesk",
  "driverCash",
  "cashToAllocate",
  "merchantCod",
  "cashGap",
] as const;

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
let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
let clock = new Date("2026-11-01T09:00:00Z");
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows[0] as Record<string, any>;
/** A sum of millimes as a number. */
const sum = async (text: string) => Number((await one(text)).v ?? 0);

async function signIn(id: string, role: string): Promise<string> {
  const validFrom = (
    await one(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).v as string;
  const driver =
    role === "driver"
      ? {
          deviceId: (
            await one(
              `insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id`,
              [id, randomUUID().replace(/-/g, "").padEnd(43, "A")],
            )
          ).id as string,
          bearer: false,
        }
      : undefined;
  const staff = role !== "individual" && role !== "merchant";
  return new SessionStore(redis).create(id, staff, validFrom, driver);
}

const get = (url: string, cookie?: string) =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.90.0.1",
    headers: cookie ? { cookie: `session=${cookie}` } : {},
  });
const post = async (url: string, body: unknown, status = 201) => {
  const res = await app.inject({
    method: "POST",
    url,
    remoteAddress: "10.90.0.1",
    payload: body as object,
    headers: { cookie: `session=${cookie}`, origin: ORIGIN, "idempotency-key": randomUUID() },
  });
  expect(res.statusCode, res.body).toBe(status);
  return res.json();
};

/** Past the guards (replica role): fixtures no route can make at a chosen instant. */
async function asFixture(text: string, values: unknown[]): Promise<void> {
  await q("begin");
  try {
    await q("set local session_replication_role = replica");
    await q(text, values);
    await q("commit");
  } catch (e) {
    await q("rollback");
    throw e;
  }
}

let cookie: string;
let accountant: string;
let priv: Awaited<ReturnType<typeof individual>>;
const number = async (id: string) =>
  (await one("select number from gestion.invoices where id = $1", [id])).number as string;

/** An order of the individual ends, then its invoice is issued at `at`. */
async function invoice(order: string, at: string): Promise<string> {
  await asFixture("update core.orders set status = 'delivered' where id = $1", [order]);
  return (await one("select gestion.issue_invoice($1, $2::timestamptz) as id", [order, at]))
    .id as string;
}
const order = async (total: number, paymentMode: "cashPickup" | "cashDelivery" = "cashPickup") =>
  seedOrder(testDb, {} as never, priv, { segment: "b2c", total, paymentMode });

async function payment(
  invoiceId: string,
  amount: number,
  method: "cash" | "transfer",
  day: string,
) {
  clock = new Date(`${day}T10:00:00Z`);
  return (
    await post("/v1/payments", {
      invoice_id: invoiceId,
      amount_millimes: amount,
      method,
      reference: "VIR-FAKE-1",
      paid_on: day,
    })
  ).id as string;
}
async function cancel(id: string, at: string) {
  clock = new Date(at);
  await post(`/v1/payments/${id}/cancel`, { reason: "Erreur de saisie" }, 200);
}

/** A credit note through its definers, stopped at `until`; three different people. */
async function creditNote(
  invoiceId: string,
  total: number,
  until: "proposed" | "approved" | "issued",
  at: string,
): Promise<string> {
  const who = async (role: string) => ({ user: await account(testDb, role), role });
  await asApp(
    testDb,
    await who("customer_service"),
    "select gestion.propose_credit_note($1::uuid, $2::bigint, 'geste commercial', $3::timestamptz)",
    [invoiceId, total, at],
  );
  const { id } = await one(
    "select id from gestion.credit_notes where invoice_id = $1 and status = 'proposed'",
    [invoiceId],
  );
  if (until === "proposed") return id as string;
  await asApp(
    testDb,
    await who("operations"),
    "select gestion.approve_credit_note($1::uuid, $2::timestamptz)",
    [id, at],
  );
  if (until === "issued")
    await asApp(
      testDb,
      await who("accountant"),
      "select gestion.issue_credit_note($1::uuid, $2::timestamptz)",
      [id, at],
    );
  return id as string;
}

/** A driver's cash session holding the freight of one order. */
async function freight(total: number, at: string) {
  const o = await order(total, "cashDelivery");
  const driver = await account(testDb, "driver");
  const mission = await seedMission(testDb, o.id, driver, { kind: "delivery" });
  const session = (
    await one(
      "insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', $2) returning id",
      [driver, at],
    )
  ).id as string;
  await q(
    `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, segment, kind, expected_millimes, collected_millimes,
                                       collected_at)
     values ($1, $2, $3, $4, 'b2c', 'freight', $5, $5, $6)`,
    [session, driver, mission, o.id, total, at],
  );
  return { order: o, driver, session, mission };
}
/** The handover then the count, through their definers. */
async function count(session: string, driver: string, counted: number, at: string) {
  await asApp(
    testDb,
    { user: driver, role: "driver" },
    "select gestion.declare_cash_handover($1::uuid, 'open', $2::bigint, $3::timestamptz)",
    [session, counted, at],
  );
  await asApp(
    testDb,
    { user: await account(testDb, "cashier"), role: "cashier" },
    "select gestion.count_cash_session($1::uuid, 'declared', $2::bigint, 'ecart compte', $3::timestamptz)",
    [session, counted, at],
  );
}

const world = {} as {
  taxed: string;
  zero: string;
  plain: string;
  canceled: string;
  proposed: string;
  approved: string;
  midnightOrder: string;
};

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const now = () => clock;
  const merged = mergeOptions(
    auth,
    accountingOptions({ db: appDb }),
    paymentsOptions({ db: appDb, now }),
    refundsOptions({ db: appDb, now }),
    merchantsOptions({ db: appDb, redis, now }),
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
  accountant = await account(testDb, "accountant");
  cookie = await signIn(accountant, "accountant");
  priv = await individual(testDb);

  // Invoices: one paid and credited, one with VAT and stamp (no value is decided yet: fixture values), one of 0.
  world.plain = await invoice((await order(20_000)).id, "2026-11-05T09:00:00Z");
  world.taxed = await invoice((await order(10_000)).id, "2026-11-06T09:00:00Z");
  await asFixture(
    "update gestion.invoices set vat_millimes = 1900, stamp_millimes = 1000, total_millimes = 12900, due_millimes = 12900 where id = $1",
    [world.taxed],
  );
  world.zero = await invoice((await order(0)).id, "2026-11-07T09:00:00Z");
  // Payments: a cash one, and a transfer canceled the next month.
  world.canceled = await payment(world.plain, 15_000, "transfer", "2026-11-10");
  await cancel(world.canceled, "2026-12-02T10:00:00Z");
  await payment(world.plain, 20_000, "cash", "2026-11-12");
  // Credit notes: issued (then partly refunded), proposed, approved.
  const issued = await creditNote(world.plain, 4_000, "issued", "2026-11-20T10:00:00Z");
  world.proposed = await creditNote(world.plain, 100, "proposed", "2026-11-21T10:00:00Z");
  world.approved = await creditNote(world.taxed, 200, "approved", "2026-11-21T10:00:00Z");
  clock = new Date("2026-11-22T10:00:00Z");
  await post("/v1/refunds", {
    credit_note_id: issued,
    amount_millimes: 3_000,
    method: "transfer",
    reference: "RMB-FAKE-1",
    refunded_on: "2026-11-22",
  });

  // Freight collected at 23:30 UTC on 30 November: 1 December in Tunis. Invoiced after, counted short by 500.
  const a = await freight(7_000, "2026-11-30T23:30:00Z");
  world.midnightOrder = a.order.tracking;
  await invoice(a.order.id, "2026-12-01T08:00:00Z");
  await count(a.session, a.driver, 6_500, "2026-12-03T16:00:00Z");
  await asApp(
    testDb,
    { user: a.driver, role: "driver" },
    "select gestion.confirm_cash_count($1::uuid, 'counted', true, null, $2::timestamptz)",
    [a.session, "2026-12-03T17:00:00Z"],
  );
  // Freight counted over by 200, and freight never counted (with the driver).
  const b = await freight(3_000, "2026-12-04T10:00:00Z");
  await count(b.session, b.driver, 3_200, "2026-12-04T16:00:00Z");
  await freight(900, "2026-12-05T10:00:00Z");

  // COD: a parcel counted (paid out, less the overdue invoice of 2025 offset), one still with the driver.
  const m = await codMerchant(testDb, { name: "Boutique Grand Livre", offsets: true });
  await monthlyInvoice(testDb, m, { total: 5_000, dueOn: "2025-12-15" });
  await codParcel(testDb, m, { cod: 48_500 });
  await codParcel(testDb, m, { cod: 6_000, countedAt: null });
  clock = new Date("2026-12-22T09:00:00Z");
  const payout = await post("/v1/cod-payouts", { company_id: m.company, payout_on: "2026-12-22" });
  await post(
    `/v1/cod-payouts/${payout.id}/transfer`,
    { reference: "VIR-COD-1", transferred_on: "2026-12-22" },
    200,
  );
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

const read = async (path: string) => {
  const res = await get(path, cookie);
  expect(res.statusCode, `${path} ${res.body}`).toBe(200);
  return res.json();
};
const journal = (query = ALL) => read(`/v1/accounting-journal?limit=100&${query}`);
const ledger = (account: string, query = ALL) =>
  read(`/v1/accounting-ledger?limit=100&account=${account}&${query}`);
const signed = (b: { amount_millimes: number; side: string | null }) =>
  b.side === "credit" ? -b.amount_millimes : b.amount_millimes;
const closing = async (account: string) => signed((await ledger(account)).closing);
const total = (rows: any[], key: string): number => rows.reduce((n, r) => n + r[key], 0);
/** Every page of a read, following the cursor. */
async function walk(path: string, limit: number): Promise<any[]> {
  const items: any[] = [];
  let cursor: string | null = null;
  do {
    const page: any = await read(
      `${path}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    expect(page.items.length).toBeLessThanOrEqual(limit);
    items.push(...page.items);
    cursor = page.next_cursor;
  } while (cursor);
  return items;
}

describe("GES-05 the accounting journals", () => {
  it("GES-05 a record of each of the nine kinds, every entry balanced, debit = credit for each journal and all together", async () => {
    const all = await journal();
    expect(matchesContract("/v1/accounting-journal", "get", 200, all)).toBe(true);
    expect(all.next_cursor).toBeNull();
    expect([...new Set(all.items.map((e: any) => e.source.kind))].sort()).toEqual(
      [
        "cashCount",
        "codCollected",
        "codPayout",
        "creditNote",
        "freightCollected",
        "invoice",
        "payment",
        "paymentCancel",
        "refund",
      ].sort(),
    );
    for (const e of all.items) {
      expect([e.id, total(e.lines, "debit_millimes")]).toEqual([
        e.id,
        total(e.lines, "credit_millimes"),
      ]);
      expect(e.lines.length).toBeGreaterThanOrEqual(2);
    }
    let debit = 0;
    let entries = 0;
    for (const j of JOURNALS) {
      const part = await journal(`${ALL}&journal=${j}`);
      expect(part.items.every((e: any) => e.journal === j)).toBe(true);
      const lines = part.items.flatMap((e: any) => e.lines);
      expect(part.totals).toEqual({
        debit_millimes: total(lines, "debit_millimes"),
        credit_millimes: total(lines, "credit_millimes"),
      });
      expect(part.totals.debit_millimes).toBe(part.totals.credit_millimes);
      expect(part.items.length).toBeGreaterThan(0);
      debit += part.totals.debit_millimes;
      entries += part.items.length;
    }
    expect(all.totals).toEqual({ debit_millimes: debit, credit_millimes: debit });
    expect(entries).toBe(all.items.length);
    // A count is named by the cashier's receipt, which the driver's confirmation issues; before it, the count has no name.
    const counts = all.items.filter((x: any) => x.source.kind === "cashCount");
    const receipt = await one("select number from gestion.cash_receipts where party = 'cashier'");
    expect(counts.map((x: any) => x.source.reference).filter(Boolean)).toEqual([receipt.number]);
    expect(counts).toHaveLength(3);
    // Newest day first.
    const days = all.items.map((e: any) => e.day);
    expect(days).toEqual([...days].sort().reverse());
  });

  it("GES-05 VAT and stamp give their two lines; an invoice of 0 and a proposed or approved credit note give nothing", async () => {
    const all = await journal();
    const taxed = all.items.find((e: any) => e.source.invoice_id === world.taxed);
    expect(taxed.lines).toEqual(
      [
        ["customers", "411", 12_900, 0],
        ["revenue", "706", 0, 10_000],
        ["vat", "4366", 0, 1_900],
        ["stamp", "4367", 0, 1_000],
      ].map(([account, account_code, debit_millimes, credit_millimes]) => ({
        account,
        account_code,
        debit_millimes,
        credit_millimes,
      })),
    );
    expect(taxed.source.reference).toBe(await number(world.taxed));
    expect(await sum("select count(*) as v from gestion.invoices where total_millimes = 0")).toBe(
      1,
    );
    expect(all.items.some((e: any) => e.source.invoice_id === world.zero)).toBe(false);
    for (const id of [world.proposed, world.approved])
      expect(all.items.some((e: any) => e.id === `creditNote:${id}`)).toBe(false);
  });

  it("GES-05 R608 a payment canceled the next month: the payment in its month, the reversal in the next", async () => {
    const november = await journal("from=2026-11-01&to=2026-11-30");
    const december = await journal("from=2026-12-01&to=2026-12-31");
    const entry = november.items.find((e: any) => e.id === `payment:${world.canceled}`);
    expect(entry).toMatchObject({ day: "2026-11-10", journal: "bank" });
    expect(november.items.some((e: any) => e.id === `paymentCancel:${world.canceled}`)).toBe(false);
    const back = december.items.find((e: any) => e.id === `paymentCancel:${world.canceled}`);
    expect(back).toMatchObject({ day: "2026-12-02", journal: "bank" });
    expect(back.lines.map((l: any) => [l.account, l.debit_millimes, l.credit_millimes])).toEqual([
      ["bank", 0, 15_000],
      ["customers", 15_000, 0],
    ]);
  });

  it("GES-05 midnight is Tunis midnight: 23:30 UTC on 30 November is 1 December", async () => {
    const has = async (query: string) =>
      (await journal(query)).items.some(
        (e: any) =>
          e.source.kind === "freightCollected" && e.source.reference === world.midnightOrder,
      );
    expect(await has("from=2026-11-01&to=2026-11-30")).toBe(false);
    expect(await has("from=2026-12-01&to=2026-12-01")).toBe(true);
  });
});

describe("GES-05 the general ledger", () => {
  it("GES-05 the closings are what the records say, and all of them sum to 0", async () => {
    const customers =
      (await sum("select sum(total_millimes) as v from gestion.invoices")) -
      (await sum(
        "select sum(total_millimes) as v from gestion.credit_notes where status = 'issued'",
      )) -
      (await sum(
        "select sum(amount_millimes) as v from gestion.payments where canceled_at is null",
      )) +
      (await sum("select sum(amount_millimes) as v from gestion.refunds"));
    expect(await closing("customers")).toBe(customers);

    const withDrivers = await sum(
      `select sum(e.collected_millimes) as v from gestion.cash_entries e join gestion.cash_sessions s on s.id = e.session_id
        where s.counted_at is null`,
    );
    expect(withDrivers).toBe(900 + 6_000);
    expect(await closing("driverCash")).toBe(withDrivers);

    const owed =
      (await sum(
        "select sum(collected_millimes) as v from gestion.cash_entries where kind = 'cod'",
      )) -
      (await sum(
        "select sum(net_millimes) as v from gestion.cod_payouts where status = 'transferred'",
      )) -
      (await sum(
        "select sum(amount_millimes) as v from gestion.payments where source = 'codPayout' and canceled_at is null",
      ));
    // The parcel with the driver: the payout took the other one, net of the offset.
    expect(owed).toBe(6_000);
    expect(await closing("merchantCod")).toBe(-owed);

    const toAllocate =
      (await sum(
        "select sum(collected_millimes) as v from gestion.cash_entries where kind = 'freight'",
      )) -
      (await sum(
        "select sum(amount_millimes) as v from gestion.payments where source = 'cashSession' and canceled_at is null",
      ));
    expect(await closing("cashToAllocate")).toBe(-toAllocate);

    // 500 short, 200 over.
    expect(await closing("cashGap")).toBe(300);
    let all = 0;
    for (const account of ACCOUNTS) all += await closing(account);
    expect(all).toBe(0);
  });

  it("GES-05 opening, running balance and closing follow the lines; the opening is the closing of the period before", async () => {
    for (const account of ACCOUNTS) {
      const out = await ledger(account, "from=2026-12-01&to=2026-12-31");
      expect(matchesContract("/v1/accounting-ledger", "get", 200, out)).toBe(true);
      let balance = signed(out.opening);
      for (const l of out.items) {
        balance += l.debit_millimes - l.credit_millimes;
        expect([account, signed(l.balance)]).toEqual([account, balance]);
      }
      expect([account, signed(out.closing)]).toEqual([account, balance]);
      expect(out.totals).toEqual({
        debit_millimes: total(out.items, "debit_millimes"),
        credit_millimes: total(out.items, "credit_millimes"),
      });
      const before = await ledger(account, "from=2026-01-01&to=2026-11-30");
      expect([account, out.opening]).toEqual([account, before.closing]);
    }
  });

  it("GES-05 pages of 1 or 2 give the same entries as one page, no entry split, and the balance continues", async () => {
    const all = await journal();
    for (const limit of [1, 2])
      expect(await walk(`/v1/accounting-journal?${ALL}`, limit)).toEqual(all.items);
    for (const account of ["customers", "driverCash"]) {
      const whole = await ledger(account);
      expect(whole.items.length).toBeGreaterThan(2);
      for (const limit of [1, 2])
        expect(await walk(`/v1/accounting-ledger?account=${account}&${ALL}`, limit)).toEqual(
          whole.items,
        );
    }
  });
});

describe("DR02 GES-05 who reads the journals and the ledger", () => {
  const paths = [`/v1/accounting-journal?${ALL}`, `/v1/accounting-ledger?account=customers&${ALL}`];

  it("DR02 GES-05 every reader sees the same figures, with no copy kept; other roles 403, no session 401", async () => {
    for (const path of paths) {
      const bodies: string[] = [];
      for (const role of READERS) {
        const res = await get(path, await signIn(await account(testDb, role), role));
        expect([role, res.statusCode]).toEqual([role, 200]);
        expect(res.headers["cache-control"]).toBe("no-store");
        // What was typed with a payment or a refund is the accountant's (DR26), the receipt of a count is not the admin's (DR27).
        const items = res.json().items as any[];
        const named = (...kinds: string[]) =>
          items.filter((e) => kinds.includes(e.source.kind) && e.source.reference !== null).length;
        const paid = named("payment", "paymentCancel", "refund");
        expect([role, paid > 0]).toEqual([role, role === "accountant"]);
        if (path === paths[0])
          expect([role, named("cashCount")]).toEqual([role, role === "admin" ? 0 : 1]);
        expect([role, named("invoice", "creditNote") > 0]).toEqual([role, true]);
        for (const e of items) delete e.source.reference;
        bodies.push(JSON.stringify(items));
      }
      expect(new Set(bodies).size).toBe(1);
      for (const role of OTHERS) {
        const id =
          role === "merchant" ? (await codMerchant(testDb)).member : await account(testDb, role);
        const res = await get(path, await signIn(id, role));
        expect([role, res.statusCode]).toEqual([role, 403]);
        expect(res.json().error.code).toBe("ACCESS_DENIED");
      }
      expect((await get(path)).statusCode).toBe(401);
    }
  });

  it("DR02 GES-05 the definers check the role again", async () => {
    const who = { user: await account(testDb, "customer_service"), role: "customer_service" };
    for (const call of [
      "select gestion.accounting_journal('2026-01-01', '2026-12-31', null, null, null, null, 20)",
      "select gestion.accounting_ledger('bank', '2026-01-01', '2026-12-31', null, null, null, 20)",
    ])
      await expect(asApp(testDb, who, call)).rejects.toMatchObject({ code: "42501" });
  });

  it("GES-05 a bad period or cursor is 400 and names the field", async () => {
    for (const base of ["/v1/accounting-journal?", "/v1/accounting-ledger?account=bank&"]) {
      for (const [query, name] of [
        ["to=2026-01-31", "from"],
        ["from=2026-02-30&to=2026-03-31", "from"],
        ["from=2026-02-01&to=2026-01-31", "to"],
        ["from=2025-01-01&to=2026-01-02", "to"],
        [`${ALL}&cursor=nope`, "cursor"],
      ]) {
        const res = await get(base + query, cookie);
        expect([query, res.statusCode]).toEqual([query, 400]);
        expect([query, res.json().error.fields[0].name]).toEqual([query, name]);
      }
    }
  });
});

// Last on purpose: it adds records of 2027, which the sums above do not expect.
describe("GES-05 a driver's corrected cash", () => {
  it("GES-05 R608 a correction after midnight restates the day of the collection: no double credit on that day", async () => {
    const day = async (account: string) =>
      signed((await ledger(account, "from=2027-01-31&to=2027-01-31")).closing) -
      signed((await ledger(account, "from=2027-01-01&to=2027-01-30")).closing);
    const f = await freight(7_000, "2027-01-31T20:00:00Z");
    await invoice(f.order.id, "2027-01-31T20:01:00Z");
    expect([await day("customers"), await day("cashToAllocate")]).toEqual([0, 0]);
    await asApp(
      testDb,
      { user: f.driver, role: "driver" },
      "select gestion.enter_mission_cash($1::uuid, '2027-01-31T23:30:00Z'::timestamptz, 5000::bigint, 'paidLess', null)",
      [f.mission],
    );
    // The old payment is canceled by the platform the next day in Tunis, and a new one of 5 000 is on the day of the collection.
    expect(
      await sum(
        "select count(*) as v from gestion.payments where cancel_reason = 'cashCorrected' and canceled_by is null",
      ),
    ).toBe(1);
    expect([await day("customers"), await day("cashToAllocate"), await day("driverCash")]).toEqual([
      2_000, 0, 5_000,
    ]);
    const next = await journal("from=2027-02-01&to=2027-02-01");
    expect(next.items).toEqual([]);
  });

  it("GES-05 R608 a correction after the accountant canceled the cash payment restates the day too", async () => {
    const at = async (account: string) =>
      signed((await ledger(account, "from=2027-03-10&to=2027-03-10")).closing) -
      signed((await ledger(account, "from=2027-03-01&to=2027-03-09")).closing);
    const f = await freight(7_000, "2027-03-10T10:00:00Z");
    const id = await invoice(f.order.id, "2027-03-10T11:00:00Z");
    const paid = await one(
      "select id from gestion.payments where invoice_id = $1 and source = 'cashSession'",
      [id],
    );
    // issue_invoice stamps the payment with the database clock: put it back on the day of the test.
    await asFixture("update gestion.payments set entered_at = $2 where id = $1", [
      paid.id,
      "2027-03-10T11:00:00Z",
    ]);
    await cancel(paid.id as string, "2027-03-11T10:00:00Z");
    const entries = async (query: string) =>
      (await journal(query)).items.map((e: any) => e.source.kind).sort();
    expect(await entries("from=2027-03-11&to=2027-03-11")).toEqual(["paymentCancel"]);
    await asApp(
      testDb,
      { user: f.driver, role: "driver" },
      "select gestion.enter_mission_cash($1::uuid, '2027-03-11T12:00:00Z'::timestamptz, 5000::bigint, 'paidLess', null)",
      [f.mission],
    );
    expect([await at("customers"), await at("cashToAllocate"), await at("driverCash")]).toEqual([
      2_000, 0, 5_000,
    ]);
    expect(await entries("from=2027-03-11&to=2027-03-11")).toEqual([]);
  });

  it("GES-05 R703 R707 #734: the merchants are owed the COD of the parcel; what a driver entered above it is a gap", async () => {
    const before = { owed: await closing("merchantCod"), gap: await closing("cashGap") };
    const m = await codMerchant(testDb, { name: "Boutique Trop Saisi" });
    const enter = async (collected: number, counted: number) => {
      const p = await codParcel(testDb, m, {
        cod: 30_000,
        collected,
        reason: "paidMore",
        countedAt: null,
      });
      await countSession(testDb, p.session, counted, "2026-12-18T16:00:00.000Z", collected);
    };
    // A typing mistake: the cashier counted the real cash, and nothing is left on the gap account.
    await enter(900_000_000, 30_000);
    expect(await closing("merchantCod")).toBe(before.owed - 30_000);
    expect(await closing("cashGap")).toBe(before.gap);
    // The recipient really paid 5 DT more: the surplus is in the desk and waits on the gap account.
    await enter(35_000, 35_000);
    expect(await closing("merchantCod")).toBe(before.owed - 60_000);
    expect(await closing("cashGap")).toBe(before.gap - 5_000);
    const { items } = await journal("from=2026-12-17&to=2026-12-17");
    for (const e of items)
      expect(total(e.lines, "debit_millimes")).toBe(total(e.lines, "credit_millimes"));
  });
});
