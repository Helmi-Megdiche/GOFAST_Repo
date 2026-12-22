/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { reportsOptions } from "../reports/wiring.ts";
import { account, seedMission } from "./cash-seed.ts";
import { codMerchant, countSession, type CodMerchant } from "./cod-seed.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// BOR10 (GES-04, DR02, R708): the indicators of screen A30 over HTTP, against a real database and Redis (needs Docker). Orders are ended by an
// UPDATE as the owner with a fixed `ended_at`, so the real trigger of R601 writes their invoice or draft line. Every expected figure is worked
// out by hand from the rows below.

const ORIGIN = "https://gofast.example";
const NOW = "2027-01-15T11:00:00.000Z";
const TUESDAY = "2027-01-12";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
/** The API clock (RV-08), moved by some tests. */
let clock = new Date(NOW);
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows[0] as Record<string, any>;

type Json = Record<string, any>;
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const validate = new Ajv2020({
  strict: false,
  validateSchema: false,
  validateFormats: false,
}).compile({
  ...spec.paths["/v1/indicators"].get.responses["200"].content["application/json"].schema,
  components: spec.components,
});

const get = (url: string, cookie?: string) =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.27.0.5",
    headers: cookie ? { cookie: `session=${cookie}` } : {},
  });
const post = (url: string, cookie: string, body?: object) =>
  app.inject({
    method: "POST",
    url,
    remoteAddress: "10.27.0.5",
    ...(body === undefined ? {} : { payload: body }),
    headers: { cookie: `session=${cookie}`, origin: ORIGIN, "idempotency-key": randomUUID() },
  });

async function signIn(role: string): Promise<{ id: string; cookie: string }> {
  const id = await account(testDb, role);
  const { v } = await one(
    "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
    [id],
  );
  const driver =
    role === "driver"
      ? {
          deviceId: (
            await one(
              "insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id",
              [id, randomUUID().replace(/-/g, "").padEnd(43, "A")],
            )
          ).id as string,
          bearer: false,
        }
      : undefined;
  if (role === "merchant")
    await q(
      `with c as (insert into core.companies (legal_name) values ('Societe Fictive') returning id)
       insert into core.company_members (company_id, account_id, role) select c.id, $1, 'admin' from c`,
      [id],
    );
  const staff = role !== "individual" && role !== "merchant";
  return { id, cookie: await new SessionStore(redis).create(id, staff, v as string, driver) };
}

let management = "";
let accountant: { id: string; cookie: string };

const indicators = async (month: string): Promise<Json> => {
  const res = await get(`/v1/indicators?month=${month}`, management);
  expect(res.statusCode, res.body).toBe(200);
  const body = res.json() as Json;
  expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
  return body;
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
    reportsOptions({ db: appDb, now }),
    invoicesOptions({ db: appDb, now }),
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
  management = (await signIn("management")).cookie;
  accountant = await signIn("accountant");
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

const noRevenue = {
  total_millimes: 0,
  order_invoices_millimes: 0,
  monthly_billing_millimes: 0,
  credit_notes_millimes: 0,
};
const noCod = {
  to_pay_out_millimes: 0,
  to_prepare_millimes: 0,
  to_transfer_millimes: 0,
  with_drivers_millimes: 0,
};

describe("GES-04: an empty platform", () => {
  it("GES-04 DR02: every figure is 0 and the month before is named, across the new year too", async () => {
    for (const [month, before] of [
      ["2027-01", "2026-12"],
      ["2026-03", "2026-02"],
    ] as const) {
      const res = await get(`/v1/indicators?month=${month}`, management);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(await indicators(month)).toEqual({
        month,
        generated_at: NOW,
        volumes: { orders_created: 0, orders_delivered: 0 },
        revenue: noRevenue,
        previous: { month: before, orders_created: 0, orders_delivered: 0, revenue_millimes: 0 },
        receivables: {
          total_millimes: 0,
          invoices: 0,
          overdue_millimes: 0,
          overdue_invoices: 0,
        },
        cod: noCod,
      });
    }
  });

  it("GES-04: a missing, badly written or not yet started month is 400", async () => {
    for (const url of [
      "/v1/indicators",
      "/v1/indicators?month=2026-13",
      "/v1/indicators?month=0000-01",
      "/v1/indicators?month=1999-12",
    ]) {
      const res = await get(url, management);
      expect(res.statusCode, url).toBe(400);
      expect(res.json().error.code).toBe("VALIDATION_FAILED");
      expect(res.json().error.fields[0].name).toBe("month");
    }
    const res = await get("/v1/indicators?month=2027-02", management);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "month", reason: "future" }],
    });
  });
});

type Person = { account: string; address: string; recipient: string };
type Order = { id: string; codParcel?: string };
let seq = 0;

async function individual(): Promise<Person> {
  const id = await account(testDb, "individual");
  const address = (
    await one(
      "insert into core.addresses (owner_account_id, line) values ($1, 'Rue Test') returning id",
      [id],
    )
  ).id as string;
  const recipient = (
    await one(
      "insert into core.recipients (owner_account_id, name, phone_e164) values ($1, 'Destinataire', '+21620000077') returning id",
      [id],
    )
  ).id as string;
  return { account: id, address, recipient };
}

/** An order with one parcel (and a second with `codMillimes`, set at order time): paid in cash by a person, or on account by a company. */
async function order(
  owner: Person | CodMerchant,
  createdAt: string,
  base = 1000,
  vat: number | null = null,
  codMillimes = 0,
): Promise<Order> {
  seq += 1;
  const company = "company" in owner;
  const lines = [
    { kind: "base", millimes: base },
    { kind: "vat", millimes: vat },
    { kind: "stamp", millimes: null },
  ];
  const id = (
    await one(
      `insert into core.orders (tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, freight_payer,
                                total_millimes, lines, null_lines, pickup_address_id, recipient_id, created_at)
       values ($1, $2, $3, $4, 'standard', $5, 'sender', $6, $7::jsonb, $8, $9, $10, $11) returning id`,
      [
        `FG-I${String(seq).padStart(3, "0")}-0000`,
        company ? null : owner.account,
        company ? owner.company : null,
        company ? owner.member : owner.account,
        company ? "account" : "cashPickup",
        base + (vat ?? 0),
        JSON.stringify(lines),
        vat === null ? ["vat", "stamp"] : ["stamp"],
        owner.address,
        owner.recipient,
        createdAt,
      ],
    )
  ).id as string;
  await q(
    `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, cod_millimes)
     values ($1, 'small', 800, 'codeOrPhotoWithPosition', 1, 0)`,
    [id],
  );
  if (codMillimes === 0) return { id };
  const { id: codParcel } = await one(
    `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, cod_millimes, barcode)
     values ($1, 'small', 800, 'codeOrAgentPhoneWithSignatureAndPhoto', 2, $2, $3) returning id`,
    [id, codMillimes, `PIND${seq}`],
  );
  return { id, codParcel: codParcel as string };
}

/** Ends the order at `at`; the deferred trigger of R601 runs at COMMIT. */
async function end(o: Order, at: string, status = "delivered", cancelFee: number | null = null) {
  await q("alter table core.orders disable trigger orders_touch");
  try {
    await q(
      `update core.orders set status = $2, ended_at = $3::timestamptz,
         cancel_fee = case when $2 <> 'canceled' then null when $4::bigint is null then 'none' else 'applies' end,
         cancel_fee_millimes = $4::bigint, canceled_at = case when $2 = 'canceled' then $3::timestamptz end
       where id = $1`,
      [o.id, status, at, cancelFee],
    );
  } finally {
    await q("alter table core.orders enable trigger orders_touch");
  }
}

const invoiceOf = async (o: Order): Promise<string> =>
  (await one("select id from gestion.invoices where source_order_id = $1", [o.id])).id as string;

/** A credit note taken as far as `status`, with fixed times. */
async function creditNote(
  invoice: string,
  total: number,
  status: "proposed" | "approved" | "issued",
  at: string,
) {
  const [by, approver, issuer] = [
    await account(testDb, "customer_service"),
    await account(testDb, "operations"),
    accountant.id,
  ];
  const { id } = await one(
    "insert into gestion.credit_notes (invoice_id, total_millimes, reason, proposed_by, proposed_at) values ($1, $2, 'motif', $3, $4) returning id",
    [invoice, total, by, at],
  );
  if (status === "proposed") return;
  await q(
    "update gestion.credit_notes set status = 'approved', approved_by = $2, approved_at = $3 where id = $1",
    [id, approver, at],
  );
  if (status === "approved") return;
  seq += 1;
  await q(
    "update gestion.credit_notes set status = 'issued', issued_by = $2, issued_at = $3, number = $4 where id = $1",
    [id, issuer, at, `AV-2026-${String(seq).padStart(7, "0")}`],
  );
}

async function pay(invoice: string, amount: number) {
  await q(
    `insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at)
     values ($1, $2, 'cash', 'R-FAKE-1', '2026-12-20', 'manual', $3, '2026-12-20T10:00:00Z')`,
    [invoice, amount, accountant.id],
  );
}

/** The driver collects the COD of the order, in a cash session of its own; `countedAt` null = still with the driver. */
async function cod(o: Order, amount: number, countedAt: string | null) {
  const driver = await account(testDb, "driver");
  const mission = await seedMission(testDb, o.id, driver, { kind: "delivery" });
  const session = (
    await one(
      "insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', '2026-12-18T08:00:00Z') returning id",
      [driver],
    )
  ).id as string;
  await q(
    `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, parcel_id, segment, kind, expected_millimes,
                                       collected_millimes, collected_at)
     values ($1, $2, $3, $4, $5, 'b2b', 'cod', $6, $6, '2026-12-18T09:00:00Z')`,
    [session, driver, mission, o.id, o.codParcel, amount],
  );
  await q("update core.parcels set status = 'handed_over' where id = $1", [o.codParcel]);
  if (countedAt !== null) await countSession(testDb, session, amount, countedAt);
}

// December 2026 in Tunis (UTC+1) runs from 30 Nov 23:00Z (included) to 31 Dec 23:00Z (excluded).
describe("GES-04: the figures of a month", () => {
  let companyD: CodMerchant;
  let a2: Order;
  let a3: Order;
  let a4: Order;

  beforeAll(async () => {
    const person = await individual();
    const companyC = await codMerchant(testDb, { name: "Boutique Indicateurs C" });
    companyD = await codMerchant(testDb, { name: "Boutique Indicateurs D" });

    // Paid in cash: one invoice per order (R601). The VAT of p1 is never revenue.
    const p1 = await order(person, "2026-11-30T23:00:00.000Z", 10_000, 1_900); // the first instant of December
    await end(p1, "2026-12-10T10:00:00Z");
    const p2 = await order(person, "2026-11-30T22:59:59.999Z", 4_000); // the last instant of November
    await end(p2, "2026-12-31T22:59:59.999Z", "partially_delivered");
    const p3 = await order(person, "2026-12-31T22:59:59.999Z", 3_000);
    await end(p3, "2026-12-31T23:00:00.000Z"); // January
    await order(person, "2026-12-31T23:00:00.000Z"); // p4: January, still running
    const p5 = await order(person, "2026-12-05T10:00:00Z", 9_000);
    await end(p5, "2026-12-05T12:00:00Z", "canceled", 2_500); // only the fee is billed
    const p6 = await order(person, "2026-12-06T10:00:00Z", 1_500);
    await end(p6, "2026-12-08T10:00:00Z", "returned"); // billed, not delivered
    const p7 = await order(person, "2026-11-10T10:00:00Z", 8_000);
    await end(p7, "2026-11-20T10:00:00Z");

    // Paid on account: a line in the company's draft of the month (FIN-02).
    const a1 = await order(companyC, "2026-11-15T10:00:00Z", 20_000, 3_800);
    await end(a1, "2026-11-25T10:00:00Z");
    a2 = await order(companyC, "2026-12-07T10:00:00Z", 7_000, null, 7_000);
    await end(a2, "2026-12-09T10:00:00Z");
    a3 = await order(companyC, "2026-12-12T10:00:00Z", 600, null, 48_501);
    await end(a3, "2026-12-14T10:00:00Z");
    a4 = await order(companyD, "2026-12-13T10:00:00Z", 900, null, 60_000);
    await end(a4, "2026-12-13T12:00:00Z");

    // The November draft of company C is issued on 3 December: its invoice (23 800, due 2 January) is not December's revenue.
    const draft = (
      await one("select id from gestion.invoice_drafts where company_id = $1 and period = $2", [
        companyC.company,
        "2026-11",
      ])
    ).id as string;
    clock = new Date("2026-12-03T10:00:00Z");
    const issued = await post(`/v1/invoice-drafts/${draft}/issue`, accountant.cookie);
    expect(issued.statusCode, issued.body).toBe(200);
    clock = new Date(NOW);
    const monthly = (
      await one("select id from gestion.invoices where company_id = $1 and period = '2026-11'", [
        companyC.company,
      ])
    ).id as string;

    await creditNote(await invoiceOf(p1), 1_200, "issued", "2026-12-15T10:00:00Z");
    await creditNote(await invoiceOf(p1), 900, "approved", "2026-12-15T10:00:00Z");
    await creditNote(await invoiceOf(p6), 700, "proposed", "2026-12-15T10:00:00Z");
    await creditNote(await invoiceOf(p7), 300, "issued", "2026-11-30T23:00:00.000Z"); // December
    await creditNote(await invoiceOf(p7), 500, "issued", "2026-11-30T22:59:59.999Z"); // November
    await creditNote(await invoiceOf(p7), 4_000, "issued", "2027-01-05T10:00:00Z"); // January

    await pay(monthly, 3_800); // partly paid: 20 000 left
    await pay(await invoiceOf(p6), 1_500); // paid: not a receivable
    // The rows above are inserted by hand, so the settle that the API definers call (due = total - issued notes - payments) is run here.
    await q("select gestion.invoice_settle(id) from gestion.invoices");
  }, 120_000);

  it("GES-04: volumes and revenue of December and of November before it", async () => {
    const b = await indicators("2026-12");
    // created: p1 p3 p5 p6 a2 a3 a4; delivered: p1 p2 a2 a3 a4
    expect(b.volumes).toEqual({ orders_created: 7, orders_delivered: 5 });
    expect(b.revenue).toEqual({
      total_millimes: 25_000,
      order_invoices_millimes: 18_000, // p1 10000 + p2 4000 + p5 2500 + p6 1500
      monthly_billing_millimes: 8_500, // a2 7000 + a3 600 + a4 900, drafts still open
      credit_notes_millimes: 1_500, // 1200 + 300
    });
    // created: p2 p7 a1; delivered: p7 a1; revenue: 8000 + 20000 - 500
    expect(b.previous).toEqual({
      month: "2026-11",
      orders_created: 3,
      orders_delivered: 2,
      revenue_millimes: 27_500,
    });
    const november = await indicators("2026-11");
    expect(november.revenue).toMatchObject({
      total_millimes: 27_500,
      order_invoices_millimes: 8_000,
      monthly_billing_millimes: 20_000,
      credit_notes_millimes: 500,
    });
  });

  it("GES-04: a month whose credit notes pass its billing is below 0", async () => {
    const b = await indicators("2027-01");
    expect(b.volumes).toEqual({ orders_created: 1, orders_delivered: 1 });
    expect(b.revenue).toEqual({
      total_millimes: -1_000,
      order_invoices_millimes: 3_000,
      monthly_billing_millimes: 0,
      credit_notes_millimes: 4_000,
    });
    expect(b.previous).toEqual({
      month: "2026-12",
      orders_created: 7,
      orders_delivered: 5,
      revenue_millimes: 25_000,
    });
  });

  it("GES-04: orders_created is the total of the orders report of the same month", async () => {
    for (const [month, last, created] of [
      ["2026-11", "30", 3],
      ["2026-12", "31", 7],
      ["2027-01", "15", 1],
    ] as const) {
      const report = await get(
        `/v1/reports/orders?from=${month}-01&to=${month}-${last}`,
        management,
      );
      expect(report.json().total).toBe(created);
      expect((await indicators(month)).volumes.orders_created).toBe(created);
    }
  });

  it("GES-04: receivables are what is still due; late only after the due day in Tunis, never without one", async () => {
    // p1 11900-1200, p2 4000, p3 3000, p5 2500, p7 8000-4800, the monthly invoice 20000; p6 is paid.
    const due = { total_millimes: 43_400, invoices: 6 };
    expect((await indicators("2026-12")).receivables).toEqual({
      ...due,
      overdue_millimes: 20_000,
      overdue_invoices: 1,
    });
    try {
      // Due on 2 January: not late during that day in Tunis, late from 3 January 00:00 Tunis.
      for (const [at, late] of [
        ["2027-01-01T23:00:00.000Z", 0],
        ["2027-01-02T22:59:59.999Z", 0],
        ["2027-01-02T23:00:00.000Z", 1],
      ] as const) {
        clock = new Date(at);
        expect((await indicators("2026-12")).receivables, at).toEqual({
          ...due,
          overdue_millimes: late * 20_000,
          overdue_invoices: late,
        });
      }
    } finally {
      clock = new Date(NOW);
    }
  });

  it("GES-04 R708: the COD changes `cod` only; to transfer and with drivers are those of getCodBalance", async () => {
    const before = await indicators("2026-12");
    expect(before.cod).toEqual(noCod);

    // Counted on the day of the read: in to prepare at once, whatever the next payout day.
    await cod(a3, 48_501, NOW);
    await cod(a4, 60_000, "2026-12-18T16:00:00Z");
    await cod(a2, 7_000, null);
    const counted = await indicators("2026-12");
    expect(counted).toEqual({
      ...before,
      cod: {
        to_pay_out_millimes: 108_501,
        to_prepare_millimes: 108_501,
        to_transfer_millimes: 0,
        with_drivers_millimes: 7_000,
      },
    });

    const prepared = await post("/v1/cod-payouts", accountant.cookie, {
      company_id: companyD.company,
      payout_on: TUESDAY,
    });
    expect(prepared.statusCode, prepared.body).toBe(201);
    const after = await indicators("2026-12");
    expect(after).toEqual({
      ...before,
      cod: {
        to_pay_out_millimes: 108_501,
        to_prepare_millimes: 48_501,
        to_transfer_millimes: 60_000,
        with_drivers_millimes: 7_000,
      },
    });
    const balance = (
      await get(`/v1/cod-balance?payout_on=${TUESDAY}`, accountant.cookie)
    ).json() as Json;
    expect(balance).toMatchObject({
      to_transfer_millimes: after.cod.to_transfer_millimes,
      with_drivers_millimes: after.cod.with_drivers_millimes,
    });

    const transferred = await post(
      `/v1/cod-payouts/${prepared.json().id}/transfer`,
      accountant.cookie,
      { reference: "VIR-0001", transferred_on: "2027-01-15" },
    );
    expect(transferred.statusCode, transferred.body).toBe(200);
    expect(await indicators("2026-12")).toEqual({
      ...before,
      cod: {
        to_pay_out_millimes: 48_501,
        to_prepare_millimes: 48_501,
        to_transfer_millimes: 0,
        with_drivers_millimes: 7_000,
      },
    });
  });
});

describe("DR02: who reads the indicators", () => {
  const READERS = ["management", "operations", "accountant", "admin"] as const;
  const REFUSED = [
    "agent",
    "logistics",
    "customer_service",
    "cashier",
    "hr",
    "driver",
    "individual",
    "merchant",
  ] as const;

  it("DR02: management, operations, accountant and admin read them; every other role is 403, no session 401", async () => {
    for (const [role, status] of [
      ...READERS.map((r) => [r, 200] as const),
      ...REFUSED.map((r) => [r, 403] as const),
    ]) {
      const res = await get("/v1/indicators?month=2026-12", (await signIn(role)).cookie);
      expect(res.statusCode, role).toBe(status);
    }
    expect((await get("/v1/indicators?month=2026-12")).statusCode).toBe(401);
  });

  it("DR02: the database function refuses those roles itself", async () => {
    for (const role of REFUSED) {
      const id = await account(testDb, role);
      await expectDbError(
        appDb.withActor({ accountId: id, userId: id, role }, (tx) =>
          tx.execute(sql`select gestion.indicators('2026-12-01'::date, ${NOW}::timestamptz)`),
        ),
        /forbidden/,
      );
    }
  });

  it("DR02: the database function refuses a reader whose account is closed", async () => {
    const id = await account(testDb, "management");
    const read = () =>
      appDb.withActor({ accountId: id, userId: id, role: "management" }, (tx) =>
        tx.execute(sql`select gestion.indicators('2026-12-01'::date, ${NOW}::timestamptz)`),
      );
    expect((await read()).rows).toHaveLength(1);
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
              google_sub = null, password_hash = null, phone_verified_at = null where id = $1`,
      [id],
    );
    await expectDbError(read(), /forbidden/);
  });

  it("DR02: only the app may execute it, not PUBLIC, the worker or the read-only login", async () => {
    const r = await q(
      `select pg_get_userbyid(p.proowner) as owner, p.prosecdef,
              has_function_privilege('fastgo_app', p.oid, 'execute') as app,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro,
              has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                       where x.grantee = 0 and x.privilege_type = 'EXECUTE') as public
         from pg_proc p where p.pronamespace = 'gestion'::regnamespace and p.proname = 'indicators'`,
    );
    expect(r.rows).toEqual([
      {
        owner: "fastgo_invoice_writer",
        prosecdef: true,
        app: true,
        ro: false,
        worker: false,
        public: false,
      },
    ]);
  });
});
