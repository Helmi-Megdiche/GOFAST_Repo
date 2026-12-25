/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { LEDGER_ACCOUNTS } from "@fastgo/domain";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { accountingOptions } from "../accounting/wiring.ts";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { cashOptions } from "../cash/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { refundsOptions } from "../refunds/wiring.ts";
import { account, asApp, individual, seedMission, seedOrder } from "./cash-seed.ts";
import { codMerchant, codParcel, type CodMerchant } from "./cod-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// XA10 (GES-05, DR02): the trial balance and the month closing of A24 over HTTP, against a real database and Redis. The API has its own clock;
// the months of 2026 below are past for it. January and February get closed, March is left for the races. Fake names and phones.

const ORIGIN = "https://gofast.example";
const READERS = ["accountant", "management", "operations", "admin"] as const;
const ROLES = [
  ...READERS,
  "customer_service",
  "agent",
  "logistics",
  "cashier",
  "driver",
  "individual",
  "merchant",
] as const;
const JAN = "from=2026-01-01&to=2026-01-31";
const FEB = "from=2026-02-01&to=2026-02-28";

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
const matchesContract = (path: string, method: "get" | "post", body: unknown): boolean => {
  const validate = ajv.compile({
    ...deref(spec.paths[path][method].responses["200"]).content["application/json"].schema,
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
let clock = new Date("2026-01-01T09:00:00Z");
const at = (instant: string) => {
  clock = new Date(instant);
};
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows[0] as Record<string, any>;
const num = async (text: string, values: unknown[] = []) =>
  Number((await one(text, values)).v ?? 0);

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
  return new SessionStore(redis).create(
    id,
    role !== "individual" && role !== "merchant",
    validFrom,
    driver,
  );
}

const sessions: Record<string, { id: string; cookie: string }> = {};
const get = (url: string, role: string | null = "accountant") =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.91.0.1",
    headers: role ? { cookie: `session=${sessions[role]!.cookie}` } : {},
  });
const post = (url: string, body: unknown, role: string | null = "accountant", cookie?: string) =>
  app.inject({
    method: "POST",
    url,
    remoteAddress: "10.91.0.1",
    payload: body as object,
    headers: {
      ...(role ? { cookie: `session=${cookie ?? sessions[role]!.cookie}` } : {}),
      origin: ORIGIN,
      "idempotency-key": randomUUID(),
    },
  });
const ok = async (url: string, role = "accountant") => {
  const res = await get(url, role);
  expect(res.statusCode, `${url} ${res.body}`).toBe(200);
  return res.json();
};
const done = async (url: string, body: unknown, status = 201, role = "accountant") => {
  const res = await post(url, body, role);
  expect(res.statusCode, `${url} ${res.body}`).toBe(status);
  return res.json();
};
/** The status and the first field of a refusal. */
const refusal = (res: { statusCode: number; json: () => any }) => {
  const f = res.json().error?.fields?.[0];
  return [res.statusCode, f?.name, f?.reason];
};
const hintOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "written",
    (e: { hint?: string; code?: string }) => e.hint ?? e.code ?? "no-code",
  );

const balance = (query: string) => ok(`/v1/accounting-balance?${query}`);
const months = () => ok("/v1/accounting-months");
const ledger = (name: string, query: string) =>
  ok(`/v1/accounting-ledger?limit=100&account=${name}&${query}`);
const journal = (query: string) => ok(`/v1/accounting-journal?limit=100&${query}`);
const closeMonth = (month: string, body: unknown = { bank_checked: true }, role = "accountant") =>
  post(`/v1/accounting-months/${month}/close`, body, role);
const reopenMonth = (month: string, reason: string, role = "management") =>
  post(`/v1/accounting-months/${month}/reopen`, { reason }, role);
const ACCEPT = { bank_checked: true, open_cash_accepted: true };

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

let priv: Awaited<ReturnType<typeof individual>>;
/** A delivered order of the individual, not invoiced yet. */
async function delivered(total: number, mode: "cashPickup" | "cashDelivery" = "cashPickup") {
  const o = await seedOrder(testDb, {} as never, priv, {
    segment: "b2c",
    total,
    paymentMode: mode,
  });
  await asFixture("update core.orders set status = 'delivered' where id = $1", [o.id]);
  return o;
}
const issue = async (order: string, when: string) =>
  (await one("select gestion.issue_invoice($1, $2::timestamptz) as id", [order, when]))
    .id as string;
const invoice = async (total: number, when: string) => issue((await delivered(total)).id, when);
const numberOf = async (id: string) =>
  (await one("select number from gestion.invoices where id = $1", [id])).number as string;

const paymentBody = (invoiceId: string, amount: number, day: string) => ({
  invoice_id: invoiceId,
  amount_millimes: amount,
  method: "transfer",
  reference: "VIR-FAKE-1",
  paid_on: day,
});
const refundBody = (creditNote: string, amount: number, day: string) => ({
  credit_note_id: creditNote,
  amount_millimes: amount,
  method: "transfer",
  reference: "RMB-FAKE-1",
  refunded_on: day,
});

const staff = async (role: string) => ({ user: await account(testDb, role), role });
/** A credit note through its definers, three different people. Returns its id. */
async function creditNote(
  invoiceId: string,
  total: number,
  until: "approved" | "issued",
  when: string,
): Promise<string> {
  await asApp(
    testDb,
    await staff("customer_service"),
    "select gestion.propose_credit_note($1::uuid, $2::bigint, 'geste commercial', $3::timestamptz)",
    [invoiceId, total, when],
  );
  const { id } = await one(
    "select id from gestion.credit_notes where invoice_id = $1 and status = 'proposed'",
    [invoiceId],
  );
  await asApp(
    testDb,
    await staff("operations"),
    "select gestion.approve_credit_note($1::uuid, $2::timestamptz)",
    [id, when],
  );
  if (until === "issued") await issueNote(id as string, when);
  return id as string;
}
const issueNote = async (id: string, when: string) =>
  asApp(
    testDb,
    await staff("accountant"),
    "select gestion.issue_credit_note($1::uuid, $2::timestamptz)",
    [id, when],
  );

/** A driver's open cash session holding the freight of one order (a new one, or `order`). */
async function freight(total: number, when: string, order?: string) {
  const o = order
    ? { id: order }
    : await seedOrder(testDb, {} as never, priv, {
        segment: "b2c",
        total,
        paymentMode: "cashDelivery",
      });
  const driver = await account(testDb, "driver");
  const mission = await seedMission(testDb, o.id, driver, { kind: "delivery" });
  const session = (
    await one(
      "insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', $2) returning id",
      [driver, when],
    )
  ).id as string;
  await q(
    `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, segment, kind, expected_millimes, collected_millimes,
                                       collected_at)
     values ($1, $2, $3, $4, 'b2c', 'freight', $5, $5, $6)`,
    [session, driver, mission, o.id, total, when],
  );
  return { order: o.id, driver, session, mission, total };
}
async function declare(c: { session: string; driver: string }, amount: number, when: string) {
  await asApp(
    testDb,
    { user: c.driver, role: "driver" },
    "select gestion.declare_cash_handover($1::uuid, 'open', $2::bigint, $3::timestamptz)",
    [c.session, amount, when],
  );
}
async function count(session: string, amount: number, when: string) {
  await asApp(
    testDb,
    await staff("cashier"),
    "select gestion.count_cash_session($1::uuid, 'declared', $2::bigint, 'ecart compte', $3::timestamptz)",
    [session, amount, when],
  );
}

let companySeq = 0;
/** A merchant with one counted COD parcel; with `overdue`, an unpaid monthly invoice the payout deducts. */
async function cod(o: { overdue?: boolean } = {}): Promise<CodMerchant> {
  companySeq += 1;
  const m = await codMerchant(testDb, { offsets: true });
  await codParcel(testDb, m, {
    cod: 40_000,
    deliveredAt: "2026-01-13T10:00:00.000Z",
    countedAt: "2026-01-14T16:00:00.000Z",
  });
  if (o.overdue)
    await q(
      `insert into gestion.invoices (number, customer_id, company_id, issued_at, net_millimes, total_millimes, due_millimes, buyer_name,
                                     period, due_on)
       values ($1, $2, $3, '2026-01-02T08:00:00Z', 5000, 5000, 5000, 'Boutique', '2025-12', '2026-01-10')`,
      [`FAC-2026-900000${companySeq}`, m.member, m.company],
    );
  return m;
}
const preparePayout = (m: CodMerchant, day: string) =>
  post("/v1/cod-payouts", { company_id: m.company, payout_on: day });
const transfer = (id: string, day: string) =>
  post(`/v1/cod-payouts/${id}/transfer`, { reference: "VIR-COD-1", transferred_on: day });

/** Everything a refused write could have left. */
const written = async () =>
  one(`select
    (select count(*) from gestion.invoices) as invoices,
    (select coalesce(sum(last_number), 0) from gestion.invoice_counters) as numbers,
    (select count(*) from gestion.credit_notes where status = 'issued') as notes,
    (select count(*) from gestion.payments) as payments,
    (select count(*) from gestion.payments where canceled_at is not null) as canceled,
    (select count(*) from gestion.refunds) as refunds,
    (select count(*) from gestion.cod_payouts) as payouts,
    (select count(*) from gestion.cod_payouts where status = 'transferred') as transferred,
    (select coalesce(sum(collected_millimes), 0) from gestion.cash_entries) as cash,
    (select count(*) from gestion.cash_entries) as entries,
    (select count(*) from gestion.cash_sessions where counted_at is not null) as counted,
    (select count(*) from gestion.mission_cash_entries) as corrections,
    (select count(*) from gestion.accounting_closings) as closings,
    (select count(*) from gestion.audit_events) as audit`);

const world = {} as {
  paid: string;
  due: string;
  note: string;
  approved: [string, string];
  transferPayment: string;
  cashPayment: string;
  correction: Awaited<ReturnType<typeof freight>>;
  late: Awaited<ReturnType<typeof freight>>;
  lateInvoice: string;
  payout: string;
  deducted: CodMerchant;
  /** Collected in January, sent once January was closed: one the driver corrects in February, one left alone. */
  lateCorrected: Awaited<ReturnType<typeof freight>>;
  lateKept: Awaited<ReturnType<typeof freight>>;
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
    accountingOptions({ db: appDb, now }),
    paymentsOptions({ db: appDb, now }),
    refundsOptions({ db: appDb, now }),
    merchantsOptions({ db: appDb, redis, now }),
    cashOptions({ db: appDb, now }),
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
  priv = await individual(testDb);
  for (const role of ROLES) {
    if (role === "merchant") {
      const m = await codMerchant(testDb);
      sessions[role] = { id: m.member, cookie: await signIn(m.member, role) };
      continue;
    }
    const id = await account(testDb, role);
    sessions[role] = { id, cookie: await signIn(id, role) };
  }

  world.paid = await invoice(20_000, "2026-01-05T09:00:00Z");
  world.due = await invoice(10_000, "2026-01-06T09:00:00Z");
  await asFixture(
    "update gestion.invoices set vat_millimes = 1900, stamp_millimes = 1000, total_millimes = 12900, due_millimes = 12900 where id = $1",
    [world.due],
  );
  at("2026-01-10T10:00:00Z");
  world.transferPayment = (
    await done("/v1/payments", paymentBody(world.paid, 15_000, "2026-01-10"))
  ).id;
  at("2026-01-12T10:00:00Z");
  world.cashPayment = (await done("/v1/payments", paymentBody(world.paid, 5_000, "2026-01-12"))).id;
  world.note = await creditNote(world.paid, 4_000, "issued", "2026-01-20T10:00:00Z");
  world.approved = [
    await creditNote(world.due, 100, "approved", "2026-01-21T10:00:00Z"),
    await creditNote(
      await invoice(3_000, "2026-01-07T09:00:00Z"),
      100,
      "approved",
      "2026-01-21T11:00:00Z",
    ),
  ];
  at("2026-01-22T10:00:00Z");
  await done("/v1/refunds", refundBody(world.note, 1_000, "2026-01-22"));

  // Freight counted short by 500 and not settled; two sessions never counted.
  const counted = await freight(7_000, "2026-01-25T10:00:00Z");
  await asFixture("update core.orders set status = 'delivered' where id = $1", [counted.order]);
  await issue(counted.order, "2026-01-25T11:00:00Z");
  await declare(counted, 6_500, "2026-01-26T10:00:00Z");
  await count(counted.session, 6_500, "2026-01-26T11:00:00Z");
  world.correction = await freight(3_000, "2026-01-28T10:00:00Z");
  world.late = await freight(900, "2026-01-29T10:00:00Z");

  // COD: one payout sent in January, one prepared and not sent, one merchant with an invoice to deduct.
  const paidOut = await cod();
  const waiting = await cod();
  world.deducted = await cod({ overdue: true });
  at("2026-01-20T10:00:00Z");
  const sent = await preparePayout(paidOut, "2026-01-20");
  expect(sent.statusCode, sent.body).toBe(201);
  expect((await transfer(sent.json().id, "2026-01-20")).statusCode).toBe(200);
  at("2026-01-27T10:00:00Z");
  const prepared = await preparePayout(waiting, "2026-01-27");
  expect(prepared.statusCode, prepared.body).toBe(201);
  world.payout = prepared.json().id;

  // A record of February, in the month that stays open while January is closed.
  await invoice(2_000, "2026-02-02T09:00:00Z");
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

const signed = (b: { amount_millimes: number; side: string | null }) =>
  b.side === "credit" ? -b.amount_millimes : b.amount_millimes;
const total = (rows: any[], key: string): number => rows.reduce((n, r) => n + r[key], 0);
/** The balances derived from every entry up to the end of a day, as the superuser. */
const derived = async (to: string) =>
  Object.fromEntries(
    (
      await q(
        "select account, sum(debit - credit)::text as v from gestion.accounting_lines('-infinity', $1::date) group by account",
        [to],
      )
    ).rows.map((r: any) => [r.account, Number(r.v)]),
  );
const stored = async (month: string) =>
  Object.fromEntries(
    (
      await q(
        `select b.account, b.balance::text as v from gestion.accounting_closing_balances b
           join gestion.accounting_closings c on c.id = b.closing_id where c.month = $1::date and c.reopened_at is null`,
        [`${month}-01`],
      )
    ).rows.map((r: any) => [r.account, Number(r.v)]),
  );
/** The driver's entry of the cash received (AL12), signed in as that driver. */
const correct = async (c: { mission: string; driver: string }) =>
  post(
    `/v1/missions/${c.mission}/cash`,
    { collected_millimes: 2_000, reason: "paidLess" },
    "driver",
    await signIn(c.driver, "driver"),
  );
/** A cash entry with its two days: the collection (Tunis) and the day booked when that one was closed. */
const entryOf = (mission: string) =>
  one(
    `select id, collected_millimes::int as collected, to_char(collected_at at time zone 'Africa/Tunis', 'YYYY-MM-DD') as day,
            to_char(accounting_on, 'YYYY-MM-DD') as accounting_on from gestion.cash_entries where mission_id = $1`,
    [mission],
  );
/** `open_cash_sessions` of the list "Avant la clôture" of a month. */
const openCash = (month: string) =>
  num("select open_cash_sessions as v from gestion.accounting_month_checks($1::date)", [
    `${month}-01`,
  ]);
const collectionLine = async (entry: string, query: string) =>
  (await journal(query)).items.find((e: any) => e.id === `freightCollected:${entry}`);
const ledgerOpenings = async (query: string) => {
  const out: Json = {};
  for (const name of LEDGER_ACCOUNTS) out[name] = signed((await ledger(name, query)).opening);
  return out;
};

async function balanceIsTheLedger(query: string) {
  const out = await balance(query);
  expect(matchesContract("/v1/accounting-balance", "get", out)).toBe(true);
  expect(out.items.map((i: any) => i.account)).toEqual(LEDGER_ACCOUNTS);
  expect(out.items).toHaveLength(10);
  for (const item of out.items) {
    const l = await ledger(item.account, query);
    expect([item.account, item.account_code, item.opening, item.closing]).toEqual([
      item.account,
      l.account_code,
      l.opening,
      l.closing,
    ]);
    expect([item.debit_millimes, item.credit_millimes]).toEqual([
      l.totals.debit_millimes,
      l.totals.credit_millimes,
    ]);
  }
  for (const key of ["opening", "movements", "closing"] as const)
    expect([key, out[key].debit_millimes]).toEqual([key, out[key].credit_millimes]);
  expect(out.movements.debit_millimes).toBe(total(out.items, "debit_millimes"));
  return out;
}

let openingsOfFebruary: Json;

describe("GES-05 the trial balance", () => {
  it("GES-05 the 10 accounts, each with the ledger's opening and closing, both sides equal", async () => {
    const jan = await balanceIsTheLedger(JAN);
    expect(jan.movements.debit_millimes).toBeGreaterThan(0);
    const feb = await balanceIsTheLedger(FEB);
    expect(feb.opening).toEqual(jan.closing);
    openingsOfFebruary = await ledgerOpenings(FEB);
  });

  it("GES-05 366 days are read, 367 are 400 on `to`; a bad day is 400", async () => {
    expect((await get("/v1/accounting-balance?from=2025-01-01&to=2026-01-01")).statusCode).toBe(
      200,
    );
    expect(refusal(await get("/v1/accounting-balance?from=2025-01-01&to=2026-01-02"))).toEqual([
      400,
      "to",
      "tooLong",
    ]);
    expect(refusal(await get("/v1/accounting-balance?from=2026-02-30&to=2026-03-01"))).toEqual([
      400,
      "from",
      "format",
    ]);
  });

  it("DR02 GES-05 the four readers get the balance and the months with no copy kept; other roles 403, no session 401", async () => {
    for (const path of [`/v1/accounting-balance?${JAN}`, "/v1/accounting-months"]) {
      for (const role of ROLES) {
        const res = await get(path, role);
        const reads = (READERS as readonly string[]).includes(role);
        expect([path, role, res.statusCode]).toEqual([path, role, reads ? 200 : 403]);
        if (reads) expect(res.headers["cache-control"]).toBe("no-store");
      }
      expect((await get(path, null)).statusCode).toBe(401);
    }
    const who = await staff("customer_service");
    for (const call of [
      "select gestion.accounting_balance('2026-01-01', '2026-01-31')",
      "select gestion.accounting_months(now(), 24)",
      "select gestion.close_accounting_month('2026-01-01', true, true, now())",
      "select gestion.reopen_accounting_month('2026-01-01', 'x', now())",
    ])
      await expect(asApp(testDb, who, call)).rejects.toMatchObject({ code: "42501" });
  });
});

describe("GES-05 closing a month", () => {
  const nothingWritten = async (work: () => Promise<unknown>) => {
    const before = await written();
    await work();
    expect(await written()).toEqual(before);
  };

  it("GES-05 the month to close with what is open in it; a running month is not over and is refused", async () => {
    at("2026-01-31T22:30:00Z"); // 23:30 in Tunis
    const out = await months();
    expect(matchesContract("/v1/accounting-months", "get", out)).toBe(true);
    const ttn = await num(
      `select count(*) as v from gestion.ttn_submissions t left join gestion.invoices i on i.id = t.invoice_id
         left join gestion.credit_notes c on c.id = t.credit_note_id
        where t.status <> 'accepted' and coalesce(i.issued_at, c.issued_at) < '2026-01-31T23:00:00Z'`,
    );
    expect(ttn).toBeGreaterThan(0);
    expect(out).toEqual({
      closed_through: null,
      next: {
        month: "2026-01",
        ended: false,
        // The freight counted short and the three COD sessions, none confirmed by its driver.
        checks: {
          open_cash_sessions: 2,
          undecided_counts: 4,
          ttn_pending: ttn,
          expenses_without_receipt: 0,
        },
      },
      closings: [],
    });
    await nothingWritten(async () =>
      expect(refusal(await closeMonth("2026-01", ACCEPT))).toEqual([422, "month", "running"]),
    );
    at("2026-01-31T23:30:00Z"); // 1 February in Tunis
    expect((await months()).next.ended).toBe(true);
  });

  it("GES-05 a month is not skipped, the bank is checked, a month that is no month is refused", async () => {
    at("2026-04-02T09:00:00Z");
    await nothingWritten(async () => {
      for (const month of ["2026-02", "2025-12"])
        expect(refusal(await closeMonth(month, ACCEPT))).toEqual([422, "month", "notNext"]);
      for (const body of [{}, { bank_checked: false, open_cash_accepted: true }]) {
        const res = await closeMonth("2026-01", body);
        expect(refusal(res).slice(0, 2)).toEqual([400, "bank_checked"]);
      }
      expect((await closeMonth("2026-13", ACCEPT)).statusCode).toBe(400);
    });
    // The definer refuses it too.
    const who = { user: sessions.accountant!.id, role: "accountant" };
    expect(
      await hintOf(
        asApp(testDb, who, "select gestion.close_accounting_month('2026-01-01', false, true, $1)", [
          clock.toISOString(),
        ]),
      ),
    ).toBe("bankNotChecked");
  });

  it("GES-05 only the accountant closes; every other role is 403, no session 401, nothing written", async () => {
    await nothingWritten(async () => {
      for (const role of ROLES.filter((r) => r !== "accountant"))
        expect([role, (await closeMonth("2026-01", ACCEPT, role)).statusCode]).toEqual([role, 403]);
      expect((await post("/v1/accounting-months/2026-01/close", ACCEPT, null)).statusCode).toBe(
        401,
      );
    });
  });

  it("GES-05 cash not counted stops the closing until it is accepted; the closing is stored, audited and replayed", async () => {
    at("2026-02-03T09:00:00Z");
    await nothingWritten(async () => {
      for (const body of [
        { bank_checked: true },
        { bank_checked: true, open_cash_accepted: false },
      ])
        expect(refusal(await closeMonth("2026-01", body))).toEqual([
          422,
          "open_cash_accepted",
          "openCash",
        ]);
    });
    const checks = (await months()).next.checks;
    const res = await closeMonth("2026-01", ACCEPT);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const closing = res.json();
    expect(matchesContract("/v1/accounting-months/{month}/close", "post", closing)).toBe(true);
    expect(closing).toMatchObject({
      month: "2026-01",
      closed_at: "2026-02-03T09:00:00.000Z",
      checks,
      reopened: null,
    });
    expect(closing.checks.open_cash_sessions).toBe(2);
    expect(
      (
        await q(
          "select actor_id, actor_role, entity, entity_id, details from gestion.audit_events where action = 'accountingMonthClosed'",
        )
      ).rows,
    ).toEqual([
      {
        actor_id: sessions.accountant!.id,
        actor_role: "accountant",
        entity: "accountingMonth",
        entity_id: "2026-01",
        details: checks,
      },
    ]);
    await nothingWritten(async () => {
      const again = await closeMonth("2026-01");
      expect([again.statusCode, again.json()]).toEqual([200, closing]);
    });
    const out = await months();
    expect(out.closed_through).toBe("2026-01-31");
    expect(out.next.month).toBe("2026-02");
    expect(out.closings).toEqual([closing]);
  });

  it("GES-05 the stored balances are what the entries give, and the openings do not move", async () => {
    const balances = await stored("2026-01");
    expect(balances).toEqual(await derived("2026-01-31"));
    expect(Object.keys(balances).length).toBeGreaterThan(5);
    expect(await ledgerOpenings(FEB)).toEqual(openingsOfFebruary);
    await balanceIsTheLedger(FEB);
    // A period that starts inside the month after the closing reads the stored balance and the days since.
    await balanceIsTheLedger("from=2026-02-02&to=2026-02-28");
  });
});

describe("GES-05 a closed month refuses a write", () => {
  const refused = async (work: () => Promise<unknown>) => {
    const before = await written();
    await work();
    expect(await written()).toEqual(before);
  };

  it("GES-05 a payment and a refund dated in it are 422; dated in the open month they pass", async () => {
    at("2026-02-10T09:00:00Z");
    await refused(async () => {
      expect(
        refusal(await post("/v1/payments", paymentBody(world.due, 1_000, "2026-01-31"))),
      ).toEqual([422, "paid_on", "monthClosed"]);
      expect(refusal(await post("/v1/refunds", refundBody(world.note, 500, "2026-01-31")))).toEqual(
        [422, "refunded_on", "monthClosed"],
      );
    });
    await done("/v1/payments", paymentBody(world.due, 1_000, "2026-02-01"));
    await done("/v1/refunds", refundBody(world.note, 500, "2026-02-01"));
  });

  it("GES-05 a COD transfer dated in it is 422, a payout with a deduction on its Tuesday 409; in the open month they pass", async () => {
    await refused(async () => {
      expect(refusal(await transfer(world.payout, "2026-01-28"))).toEqual([
        422,
        "transferred_on",
        "monthClosed",
      ]);
      expect(refusal(await preparePayout(world.deducted, "2026-01-27"))).toEqual([
        409,
        "payout_on",
        "monthClosed",
      ]);
    });
    expect((await transfer(world.payout, "2026-02-02")).statusCode).toBe(200);
    const res = await preparePayout(world.deducted, "2026-02-03");
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().deducted_millimes).toBe(5_000);
  });

  it("GES-05 a driver's correction of cash collected in it is 409 `notOpen`; cash of the open month is corrected", async () => {
    await refused(async () =>
      expect(refusal(await correct(world.correction))).toEqual([409, "status", "notOpen"]),
    );
    const open = await freight(3_000, "2026-02-04T10:00:00Z");
    const res = await correct(open);
    expect(res.statusCode, res.body).toBe(200);
  });

  it("GES-05 by direct SQL too: an invoice, a credit note, a count and a cancel dated in it", async () => {
    const order = (await delivered(4_000)).id;
    await declare(world.late, 900, "2026-02-05T09:00:00Z");
    const cancelAt = async (when: string) =>
      asApp(
        testDb,
        { user: sessions.accountant!.id, role: "accountant" },
        "select gestion.cancel_payment($1::uuid, 'Erreur de saisie', $2::timestamptz)",
        [world.cashPayment, when],
      );
    const january = "2026-01-31T22:59:00Z"; // 23:59 in Tunis
    await refused(async () => {
      expect(await hintOf(issue(order, january))).toBe("monthClosed");
      expect(await hintOf(issueNote(world.approved[0], january))).toBe("monthClosed");
      expect(await hintOf(count(world.late.session, 900, january))).toBe("monthClosed");
      expect(await hintOf(cancelAt(january))).toBe("monthClosed");
    });
    const february = "2026-01-31T23:00:00Z"; // 1 February in Tunis
    await issue(order, february);
    await issueNote(world.approved[0], february);
    const open = await freight(1_000, february);
    expect(await entryOf(open.mission)).toMatchObject({ day: "2026-02-01", accounting_on: null });
    await count(world.late.session, 900, "2026-02-05T10:00:00Z");
    await cancelAt(february);
  });

  it("GES-05 cash collected in it and sent later is accepted: its day is kept, its entry is on the first open day, January does not move", async () => {
    const before = await balance(JAN);
    const open = [await openCash("2026-01"), await openCash("2026-02")];
    world.lateCorrected = await freight(3_000, "2026-01-31T22:59:00Z");
    world.lateKept = await freight(3_000, "2026-01-15T10:00:00Z");
    for (const [c, day] of [
      [world.lateCorrected, "2026-01-31"],
      [world.lateKept, "2026-01-15"],
    ] as const) {
      const entry = await entryOf(c.mission);
      expect(entry).toMatchObject({ day, accounting_on: "2026-02-01", collected: 3_000 });
      expect(await collectionLine(entry.id, FEB)).toMatchObject({ day: "2026-02-01" });
      expect(await collectionLine(entry.id, JAN)).toBeUndefined();
    }
    // Their sessions are to count in February, where they are booked.
    expect([await openCash("2026-01"), await openCash("2026-02")]).toEqual([open[0], open[1]! + 2]);
    expect(await balance(JAN)).toEqual(before);
    expect(await stored("2026-01")).toEqual(await derived("2026-01-31"));
  });

  it("GES-05 the driver corrects such a cash entry while its booked month is open: the booked day is restated", async () => {
    const before = await balance(JAN);
    const res = await correct(world.lateCorrected);
    expect(res.statusCode, res.body).toBe(200);
    const entry = await entryOf(world.lateCorrected.mission);
    expect(entry).toMatchObject({
      day: "2026-01-31",
      accounting_on: "2026-02-01",
      collected: 2_000,
    });
    const line = await collectionLine(entry.id, FEB);
    expect([line.day, total(line.lines, "debit_millimes")]).toEqual(["2026-02-01", 2_000]);
    expect(await balance(JAN)).toEqual(before);
    expect(await stored("2026-01")).toEqual(await derived("2026-01-31"));
  });

  it("GES-05 late cash of an order already invoiced pays it, booked no earlier than the entry, and its correction too", async () => {
    const order = (await delivered(3_000, "cashDelivery")).id;
    const invoiceId = await issue(order, "2026-02-06T09:00:00Z");
    const c = await freight(3_000, "2026-01-30T10:00:00Z", order);
    const payments = async () =>
      (
        await q(
          `select id, amount_millimes::int as amount, to_char(paid_on, 'YYYY-MM-DD') as paid_on,
                  to_char(accounting_on, 'YYYY-MM-DD') as accounting_on, canceled_at is null as valid
             from gestion.payments where invoice_id = $1 and source = 'cashSession' order by entered_at`,
          [invoiceId],
        )
      ).rows;
    const booked = { paid_on: "2026-01-30", accounting_on: "2026-02-01" };
    expect(await payments()).toMatchObject([{ ...booked, amount: 3_000, valid: true }]);
    const res = await correct(c);
    expect(res.statusCode, res.body).toBe(200);
    const after = await payments();
    expect(after).toMatchObject([
      { ...booked, amount: 3_000, valid: false },
      { ...booked, amount: 2_000, valid: true },
    ]);
    // The replaced payment leaves the journal with its cancel; the new one is on the entry's day.
    const lines = (await journal(FEB)).items.filter((e: any) =>
      after.some((p: any) => e.id.endsWith(p.id)),
    );
    expect(lines.map((e: any) => [e.id, e.day])).toEqual([
      [`payment:${after[1]!.id}`, "2026-02-01"],
    ]);
    expect(await stored("2026-01")).toEqual(await derived("2026-01-31"));
  });

  it("GES-05 R601 freight cash of a closed month recorded after the order was lost in it: accepted, invoiced on the first open day, January does not move", async () => {
    const before = await balance(JAN);
    const o = await seedOrder(testDb, {} as never, priv, {
      segment: "b2c",
      total: 3_000,
      paymentMode: "cashDelivery",
    });
    await asFixture(
      "update core.orders set status = 'lost', ended_at = '2026-01-20T12:00:00Z' where id = $1",
      [o.id],
    );
    await freight(3_000, "2026-01-20T08:00:00Z", o.id);
    const inv = await one(
      "select id, issued_at, due_millimes::int as due, status from gestion.invoices where source_order_id = $1",
      [o.id],
    );
    expect(inv).toMatchObject({ due: 0, status: "paid" });
    // 1 February, 00:00 in Africa/Tunis: the start of the first open day
    expect((inv.issued_at as Date).toISOString()).toBe("2026-01-31T23:00:00.000Z");
    expect(
      await one(
        "select to_char(accounting_on, 'YYYY-MM-DD') as accounting_on from gestion.payments where invoice_id = $1",
        [inv.id],
      ),
    ).toEqual({ accounting_on: "2026-02-01" });
    expect(await balance(JAN)).toEqual(before);
    expect(await stored("2026-01")).toEqual(await derived("2026-01-31"));
  });

  it("GES-05 the booked day of a cash entry and of a payment never changes", async () => {
    const entry = await entryOf(world.lateKept.mission);
    const payment = await one(
      "select id from gestion.payments where source = 'cashSession' and accounting_on is not null limit 1",
    );
    for (const day of ["2026-02-02", "2026-01-15", null]) {
      // An entry's other columns are frozen for every login (0054); a payment's booked day by the books guard.
      await expect(
        q("update gestion.cash_entries set accounting_on = $2 where id = $1", [entry.id, day]),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        q("update gestion.payments set accounting_on = $2 where id = $1", [payment.id, day]),
      ).rejects.toMatchObject({ code: "23001" });
    }
    expect((await entryOf(world.lateKept.mission)).accounting_on).toBe("2026-02-01");
  });

  it("GES-05 late corrections are entries of the open month: the closed month does not move", async () => {
    const before = await balance(JAN);
    const entries = (await journal(JAN)).items;
    at("2026-02-12T09:00:00Z");
    await done(`/v1/payments/${world.transferPayment}/cancel`, { reason: "Erreur de saisie" }, 200);
    await issueNote(world.approved[1], "2026-02-12T09:30:00Z");
    expect(await balance(JAN)).toEqual(before);
    expect((await journal(JAN)).items).toEqual(entries);
    const feb = (await journal(FEB)).items;
    expect(feb.find((e: any) => e.id === `paymentCancel:${world.transferPayment}`)?.day).toBe(
      "2026-02-12",
    );
    expect(feb.find((e: any) => e.id === `creditNote:${world.approved[1]}`)?.day).toBe(
      "2026-02-12",
    );
    expect(await stored("2026-01")).toEqual(await derived("2026-01-31"));
  });

  it("GES-05 cash of the month invoiced after the closing keeps its day and is booked on the invoice's day", async () => {
    await asFixture("update core.orders set status = 'delivered' where id = $1", [
      world.late.order,
    ]);
    world.lateInvoice = await issue(world.late.order, "2026-02-13T09:00:00Z");
    const paid = await one(
      `select id, to_char(paid_on, 'YYYY-MM-DD') as paid_on, to_char(accounting_on, 'YYYY-MM-DD') as accounting_on
         from gestion.payments where invoice_id = $1 and source = 'cashSession'`,
      [world.lateInvoice],
    );
    expect(paid).toMatchObject({ paid_on: "2026-01-29", accounting_on: "2026-02-13" });
    const feb = (await journal(FEB)).items.find((e: any) => e.id === `payment:${paid.id}`);
    expect(feb?.day).toBe("2026-02-13");
    expect((await journal(JAN)).items.some((e: any) => e.id === `payment:${paid.id}`)).toBe(false);
    // The export of a month holds the payments of its journal.
    const number = await numberOf(world.lateInvoice);
    const exported = async (query: string) => {
      const res = await get(`/v1/accounting-export?kind=payments&${query}`);
      expect(res.statusCode, res.body).toBe(200);
      return res.body.split("\n").find((line) => line.includes(number));
    };
    expect(await exported(FEB)).toContain("2026-01-29");
    expect(await exported(JAN)).toBeUndefined();
    expect(await stored("2026-01")).toEqual(await derived("2026-01-31"));
  });

  it("GES-05 a second closing stores the balances of its own end", async () => {
    at("2026-03-03T09:00:00Z");
    const openings = await ledgerOpenings("from=2026-03-01&to=2026-03-31");
    const res = await closeMonth("2026-02", ACCEPT);
    expect(res.statusCode, res.body).toBe(200);
    expect(await stored("2026-02")).toEqual(await derived("2026-02-28"));
    expect(await stored("2026-01")).toEqual(await derived("2026-01-31"));
    expect(await ledgerOpenings("from=2026-03-01&to=2026-03-31")).toEqual(openings);
    await balanceIsTheLedger("from=2026-03-01&to=2026-03-31");
    await balanceIsTheLedger(FEB);
  });

  it("GES-05 once the month a late cash entry is booked in is closed, its driver corrects it no more", async () => {
    const before = await written();
    expect(refusal(await correct(world.lateKept))).toEqual([409, "status", "notOpen"]);
    // Below the definer, as the role it writes with: the books guard itself refuses.
    await q("begin");
    try {
      await q("set local role fastgo_cash_writer");
      expect(
        await hintOf(
          q(
            "update gestion.cash_entries set collected_millimes = 1, reason = 'x' where mission_id = $1",
            [world.lateKept.mission],
          ),
        ),
      ).toBe("monthClosed");
    } finally {
      await q("rollback");
    }
    expect(await written()).toEqual(before);
  });
});

describe("GES-05 reopening", () => {
  const nothingWritten = async (work: () => Promise<unknown>) => {
    const before = await written();
    await work();
    expect(await written()).toEqual(before);
  };

  it("DR02 GES-05 only management reopens; a reason, a closed month, the last one", async () => {
    at("2026-03-04T09:00:00Z");
    await nothingWritten(async () => {
      for (const role of ROLES.filter((r) => r !== "management"))
        expect([role, (await reopenMonth("2026-02", "Erreur", role)).statusCode]).toEqual([
          role,
          403,
        ]);
      expect(
        (await post("/v1/accounting-months/2026-02/reopen", { reason: "x" }, null)).statusCode,
      ).toBe(401);
      for (const reason of ["", "   "])
        expect(refusal(await reopenMonth("2026-02", reason)).slice(0, 2)).toEqual([400, "reason"]);
      expect(refusal(await reopenMonth("2026-03", "Erreur"))).toEqual([409, "month", "notClosed"]);
      expect(refusal(await reopenMonth("2026-01", "Erreur"))).toEqual([409, "month", "notLast"]);
    });
  });

  it("GES-05 the reopened closing stays as history, writes pass again, and the month is closed again", async () => {
    const res = await reopenMonth("2026-02", "  Facture oubliée  ");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const reopened = res.json();
    expect(matchesContract("/v1/accounting-months/{month}/reopen", "post", reopened)).toBe(true);
    expect(reopened.reopened).toMatchObject({
      at: "2026-03-04T09:00:00.000Z",
      reason: "Facture oubliée",
    });
    expect(
      await one(
        "select actor_role, entity_id, details from gestion.audit_events where action = 'accountingMonthReopened'",
      ),
    ).toEqual({
      actor_role: "management",
      entity_id: "2026-02",
      details: { reason: "Facture oubliée" },
    });
    await nothingWritten(async () =>
      expect(refusal(await reopenMonth("2026-02", "Erreur"))).toEqual([409, "month", "notClosed"]),
    );
    expect((await months()).closed_through).toBe("2026-01-31");
    await done("/v1/payments", paymentBody(world.due, 100, "2026-02-20"));
    const again = await closeMonth("2026-02", ACCEPT);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().reopened).toBeNull();
    expect(await stored("2026-02")).toEqual(await derived("2026-02-28"));
    const out = await months();
    expect(matchesContract("/v1/accounting-months", "get", out)).toBe(true);
    expect(
      out.closings.map((c: any) => [c.month, c.closed_at.slice(0, 10), c.reopened === null]),
    ).toEqual([
      ["2026-02", "2026-03-04", true],
      ["2026-02", "2026-03-03", false],
      ["2026-01", "2026-02-03", true],
    ]);
  });
});

/** A connection of the app login inside a transaction of the accountant. */
async function accountantTx() {
  const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
  await c.connect();
  await c.query("begin");
  await c.query("select set_config('app.user_id', $1, true), set_config('app.role', $2, true)", [
    sessions.accountant!.id,
    "accountant",
  ]);
  return c;
}
const PAY = `select gestion.create_payment($1::uuid, 100::bigint, 'transfer', 'VIR-FAKE-2', $2::date, $3::timestamptz, null, null)`;

describe("GES-05 a closing and a write at the same time", () => {
  it("GES-05 a payment of the month not committed yet: the closing is 409 `busy` and writes nothing", async () => {
    at("2026-04-02T09:00:00Z");
    const writer = await accountantTx();
    try {
      await writer.query(PAY, [world.due, "2026-03-10", clock.toISOString()]);
      const res = await closeMonth("2026-03", ACCEPT);
      expect(refusal(res)).toEqual([409, "request", "busy"]);
      expect(
        await num(
          "select count(*) as v from gestion.accounting_closings where month = '2026-03-01'",
        ),
      ).toBe(0);
    } finally {
      await writer.query("rollback");
      await writer.end();
    }
  });

  it("GES-05 a write that waits on a closing in progress is refused once it commits", async () => {
    const closer = await accountantTx();
    const writer = await accountantTx();
    try {
      await closer.query("select gestion.close_accounting_month('2026-03-01', true, true, $1)", [
        clock.toISOString(),
      ]);
      const outcome = hintOf(writer.query(PAY, [world.due, "2026-03-11", clock.toISOString()]));
      await expect
        .poll(() =>
          num(
            "select count(*) as v from pg_stat_activity where wait_event_type = 'Lock' and wait_event = 'advisory'",
          ),
        )
        .toBe(1);
      await closer.query("commit");
      expect(await outcome).toBe("monthClosed");
      expect(
        await num("select count(*) as v from gestion.payments where paid_on = '2026-03-11'"),
      ).toBe(0);
    } finally {
      await closer.query("rollback");
      await writer.query("rollback");
      await closer.end();
      await writer.end();
    }
  });
});

describe("GES-05 the closings are kept", () => {
  it("GES-05 no update, delete or truncate, and the app reads neither table", async () => {
    const before = await num("select count(*) as v from gestion.accounting_closing_balances");
    expect(before).toBeGreaterThan(0);
    for (const call of [
      "update gestion.accounting_closings set closed_at = now()",
      "update gestion.accounting_closings set reopened_by = null, reopened_at = null, reopen_reason = null where reopened_at is not null",
      "update gestion.accounting_closing_balances set balance = 0",
      "delete from gestion.accounting_closing_balances",
      "delete from gestion.accounting_closings",
      "truncate gestion.accounting_closing_balances",
      "truncate gestion.accounting_closings, gestion.accounting_closing_balances",
    ])
      await expect(q(call), call).rejects.toMatchObject({ code: "23001" });
    expect(await num("select count(*) as v from gestion.accounting_closing_balances")).toBe(before);
    const who = { user: sessions.accountant!.id, role: "accountant" };
    for (const table of ["accounting_closings", "accounting_closing_balances"])
      await expect(asApp(testDb, who, `select 1 from gestion.${table}`)).rejects.toMatchObject({
        code: "42501",
      });
  });
});
