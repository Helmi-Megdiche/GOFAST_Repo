/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accountingOptions } from "../accounting/wiring.ts";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { dashboardOptions } from "../dashboard/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { paymentsOptions } from "../payments/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account } from "./cash-seed.ts";
import {
  codMerchant,
  codParcel,
  countSession,
  monthlyInvoice,
  type CodMerchant,
} from "./cod-seed.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// MER4 (PRO-04, FIN-08, R707, R708, D10, EX11, DR30): the weekly COD payouts, against a real database and Redis. The clock is the API's
// (RV-08): 2026-12-22 and 2026-12-29 are Tuesdays. Fake names, Tunisian-format fake phones.

const ORIGIN = "https://gofast.example";
const TUESDAY = "2026-12-22";
const NEXT_TUESDAY = "2026-12-29";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
let clock = new Date("2026-12-22T09:00:00Z");
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[];

type Who = { id: string; cookie: string };
async function signIn(id: string, role: string): Promise<Who> {
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return { id, cookie: await new SessionStore(redis).create(id, role !== "merchant", validFrom) };
}
const staff = async (role: string) => signIn(await account(testDb, role), role);

let accountant: Who;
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
    merchantsOptions({ db: appDb, redis, now }),
    invoicesOptions({ db: appDb, now }),
    paymentsOptions({ db: appDb, now }),
    accountingOptions({ db: appDb }),
    dashboardOptions({ db: appDb, now }),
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
  accountant = await staff("accountant");
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

beforeEach(() => {
  clock = new Date("2026-12-22T09:00:00Z");
});

const get = (url: string, cookie?: string) =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.44.0.1",
    headers: cookie ? { cookie: `session=${cookie}` } : {},
  });
const post = (url: string, body: unknown, cookie: string, key: string = randomUUID()) =>
  app.inject({
    method: "POST",
    url,
    remoteAddress: "10.44.0.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: { cookie: `session=${cookie}`, origin: ORIGIN, "idempotency-key": key },
  });
const codes = (r: { statusCode: number; json: () => any }) => [
  r.statusCode,
  r.json().error?.code,
  r.json().error?.fields?.[0]?.name,
  r.json().error?.fields?.[0]?.reason,
];
const prepare = (company: string, payout_on = TUESDAY, key?: string, cookie = accountant.cookie) =>
  post("/v1/cod-payouts", { company_id: company, payout_on }, cookie, key);
const transfer = (id: string, over: Record<string, string> = {}, key?: string) =>
  post(
    `/v1/cod-payouts/${id}/transfer`,
    { reference: "VIR-0001", transferred_on: TUESDAY, ...over },
    accountant.cookie,
    key,
  );
const merchantOf = (m: CodMerchant) => signIn(m.member, "merchant");
const payoutRows = (company: string) =>
  rows("select * from gestion.cod_payouts where company_id = $1 order by payout_on", [company]);

/** The payout of T28: three eligible parcels, one still with the driver, one counted on the Tuesday itself (00:00 in Tunis). */
async function t28(m: CodMerchant) {
  const a = await codParcel(testDb, m, {
    cod: 48_500,
    deliveredAt: "2026-12-16T10:00:00.000Z",
  });
  const b = await codParcel(testDb, m, {
    cod: 20_001,
    collected: 15_000,
    reason: "Le destinataire n'avait pas la monnaie",
    deliveredAt: "2026-12-15T10:00:00.000Z",
  });
  // Counted one second before Tuesday 00:00 in Tunis: still in.
  const c = await codParcel(testDb, m, {
    cod: 999,
    deliveredAt: "2026-12-18T10:00:00.000Z",
    countedAt: "2026-12-21T22:59:59.000Z",
  });
  const withDriver = await codParcel(testDb, m, { cod: 5_000, countedAt: null });
  const onTheDay = await codParcel(testDb, m, {
    cod: 6_000,
    countedAt: "2026-12-21T23:00:00.000Z",
  });
  return { a, b, c, withDriver, onTheDay };
}

describe("T28 PRO-04 FIN-08 R707: the weekly payout and its statement", () => {
  it("T28 R707 EX11: takes exactly the counted, delivered parcels; the sums match to the millime, oldest delivery first; the merchant reads it, another one does not", async () => {
    const m = await codMerchant(testDb, { name: "Boutique Alpha" });
    const other = await codMerchant(testDb, { name: "Boutique Beta" });
    const p = await t28(m);
    // Not the payout's: nothing collected, and a parcel that is not delivered.
    await codParcel(testDb, m, { cod: 700, collected: 0, reason: "Refus de payer" });
    await codParcel(testDb, m, { cod: 800, status: "returning" });

    const created = await prepare(m.company);
    expect(created.statusCode, created.body).toBe(201);
    const payout = created.json();
    expect(payout).toMatchObject({
      company_id: m.company,
      company_name: "Boutique Alpha",
      payout_on: TUESDAY,
      period_from: "2026-12-15",
      period_to: "2026-12-21",
      status: "prepared",
      parcel_count: 3,
      collected_millimes: 48_500 + 15_000 + 999,
      fees_millimes: 0,
      deducted_millimes: 0,
      net_millimes: 64_499,
      transferred_on: null,
      transfer_reference: null,
      deductions: [],
    });
    expect(payout.lines).toEqual(
      [p.b, p.a, p.c].map((x) => ({
        parcel_id: x.parcel,
        barcode: x.barcode,
        tracking_number: x.tracking,
        delivered_at: x.deliveredAt,
        cod_millimes: x.cod,
        collected_millimes: x.collected,
        fee_millimes: 0,
      })),
    );

    const mine = await merchantOf(m);
    const list = await get("/v1/cod-payouts", mine.cookie);
    const summary = { ...payout };
    delete summary.lines;
    delete summary.deductions;
    expect(list.json()).toEqual({ items: [summary], next_cursor: null });
    // MER7 P05: the merchant reads its recipients' names too; the staff's answer (above) has none.
    const own = (await get(`/v1/cod-payouts/${payout.id}`, mine.cookie)).json();
    expect(own).toEqual({
      ...payout,
      lines: payout.lines.map((l: any) => ({ ...l, recipient_name: "Destinataire" })),
    });

    const theirs = await merchantOf(other);
    expect(codes(await get(`/v1/cod-payouts/${payout.id}`, theirs.cookie)).slice(0, 2)).toEqual([
      404,
      "NOT_FOUND",
    ]);
    expect((await get("/v1/cod-payouts", theirs.cookie)).json()).toEqual({
      items: [],
      next_cursor: null,
    });
    expect(codes(await get(`/v1/cod-payouts?company_id=${m.company}`, theirs.cookie))).toEqual([
      400,
      "VALIDATION_FAILED",
      "company_id",
      "staffOnly",
    ]);
    const audit = await rows(
      "select actor_id from gestion.audit_events where action = 'codPayoutPrepared' and entity_id = $1",
      [payout.id],
    );
    expect(audit).toEqual([{ actor_id: accountant.id }]);

    // The two left out are paid the next Tuesday, once the session is counted.
    await countSession(testDb, p.withDriver.session, 5_000, "2026-12-23T15:00:00.000Z");
    clock = new Date("2026-12-29T09:00:00Z");
    const next = await prepare(m.company, NEXT_TUESDAY);
    clock = new Date("2026-12-22T09:00:00Z");
    expect(next.statusCode, next.body).toBe(201);
    expect(
      next
        .json()
        .lines.map((l: any) => l.parcel_id)
        .sort(),
    ).toEqual([p.withDriver.parcel, p.onTheDay.parcel].sort());
    expect(next.json().net_millimes).toBe(11_000);
  });

  it("T28 R703 R707 #734: a driver who entered too much: the payout, the balance and the merchant's home give the COD of the parcel, no more", async () => {
    const m = await codMerchant(testDb);
    // The cashier counted the real cash and the gap is not decided yet: the driver's entry says 900,000 DT for a COD of 30 DT.
    const over = await codParcel(testDb, m, {
      cod: 30_000,
      collected: 900_000_000,
      reason: "paidMore",
      countedAt: null,
    });
    await countSession(testDb, over.session, 30_000, "2026-12-18T16:00:00.000Z", 900_000_000);
    // Paid less than asked: what was collected, as before.
    await codParcel(testDb, m, { cod: 10_000, collected: 4_000, reason: "Refus de payer" });

    const mine = await merchantOf(m);
    const home = async () => (await get("/v1/me/merchant-dashboard", mine.cookie)).json().cod;
    const balance = async () =>
      (
        await get(`/v1/cod-balance?payout_on=${TUESDAY}&company_id=${m.company}`, accountant.cookie)
      ).json();
    expect(await home()).toMatchObject({
      to_prepare_millimes: 34_000,
      collected_week_millimes: 34_000,
    });
    expect((await balance()).to_prepare_millimes).toBe(34_000);
    const created = await prepare(m.company);
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ collected_millimes: 34_000, net_millimes: 34_000 });
    expect(
      created
        .json()
        .lines.map((l: any) => [l.cod_millimes, l.collected_millimes])
        .sort(),
    ).toEqual([
      [10_000, 4_000],
      [30_000, 30_000],
    ]);
    // The entry, and so the gap of the cash session, keep what the driver entered.
    const entry = await rows("select collected_millimes from gestion.cash_entries where id = $1", [
      over.entry,
    ]);
    expect(Number(entry[0]!.collected_millimes)).toBe(900_000_000);
  });

  it("T28 PRO-04: the list is newest Tuesday first then company name, paged by cursor, filtered by status, day and company", async () => {
    const zed = await codMerchant(testDb, { name: "Zed Liste" });
    const abc = await codMerchant(testDb, { name: "Abc Liste" });
    for (const m of [zed, abc]) await codParcel(testDb, m, { cod: 1000 });
    const first = (await prepare(zed.company, "2026-12-22")).json();
    const second = (await prepare(abc.company, "2026-12-22")).json();
    await codParcel(testDb, zed, { cod: 2000, countedAt: "2026-12-24T10:00:00.000Z" });
    clock = new Date("2026-12-29T09:00:00Z");
    const later = (await prepare(zed.company, NEXT_TUESDAY)).json();
    clock = new Date("2026-12-22T09:00:00Z");
    const read = await staff("management");
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page: any = (
        await get(`/v1/cod-payouts?limit=1${cursor ? `&cursor=${cursor}` : ""}`, read.cookie)
      ).json();
      ids.push(...page.items.map((i: any) => i.id));
      cursor = page.next_cursor;
    } while (cursor);
    const mine = ids.filter((id) => [first.id, second.id, later.id].includes(id));
    expect(mine).toEqual([later.id, second.id, first.id]);
    expect(new Set(ids).size).toBe(ids.length);
    const byBoth = await get(
      `/v1/cod-payouts?company_id=${zed.company}&payout_on=2026-12-22&status=prepared`,
      read.cookie,
    );
    expect(byBoth.json().items.map((i: any) => i.id)).toEqual([first.id]);
    expect(
      (await get(`/v1/cod-payouts?company_id=${zed.company}&status=offset`, read.cookie)).json()
        .items,
    ).toEqual([]);
    expect(codes(await get("/v1/cod-payouts?cursor=abc", read.cookie))).toEqual([
      400,
      "VALIDATION_FAILED",
      "cursor",
      "invalid",
    ]);
  });
});

describe("T47 R708: the COD never enters the revenue", () => {
  it("T47 R708: from before the COD parcel to the prepared payout, the revenue grows by exactly the freight, never the COD", async () => {
    const m = await codMerchant(testDb);
    // An invoice already there, so the export has a row.
    await monthlyInvoice(testDb, await codMerchant(testDb), { total: 4_000, dueOn: "2026-01-15" });
    // Two windows (the export caps its range): the old invoice's month, and the month the payout is prepared in.
    const exportOf = async (kind: "invoices" | "payments") => {
      const files: string[] = [];
      for (const range of ["from=2025-12-01&to=2025-12-31", "from=2026-12-01&to=2026-12-31"]) {
        const r = await get(`/v1/accounting-export?kind=${kind}&${range}`, accountant.cookie);
        expect(r.statusCode, r.body).toBe(200);
        files.push(r.body);
      }
      return files.join("");
    };
    const sum = async (text: string) => Number((await rows(text))[0]!.n);
    const snapshot = async () => ({
      invoiced: await sum("select coalesce(sum(total_millimes), 0) as n from gestion.invoices"),
      // What is not yet invoiced: the lines of the open monthly drafts.
      drafted: await sum(
        `select coalesce(sum(l.net_millimes), 0) as n from gestion.invoice_draft_lines l
           join gestion.invoice_drafts d on d.id = l.draft_id where d.status = 'open'`,
      ),
      invoiceExport: await exportOf("invoices"),
      paymentExport: await exportOf("payments"),
    });
    const before = await snapshot();
    expect(before.invoiceExport).toContain("FAC-2025-");

    // Delivered, COD collected and counted. The order is on account: freight 7000.
    await codParcel(testDb, m, { cod: 123_456 });
    const created = await prepare(m.company);
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().collected_millimes).toBe(123_456);
    expect((await transfer(created.json().id)).statusCode).toBe(200);

    expect(await snapshot()).toEqual({ ...before, drafted: before.drafted + 7_000 });
  });
});

describe("R707: overdue invoices are taken from the COD when the contract says so", () => {
  it("R707 FIN-08: oldest due date first, partly then fully paid by codPayout payments; an invoice not yet due is left; the payment cannot be canceled", async () => {
    const m = await codMerchant(testDb, { offsets: true });
    const old = await monthlyInvoice(testDb, m, { total: 30_000, dueOn: "2026-11-30" });
    const recent = await monthlyInvoice(testDb, m, { total: 25_000, dueOn: "2026-12-21" });
    const dueOnTheDay = await monthlyInvoice(testDb, m, { total: 1_000, dueOn: TUESDAY });
    await codParcel(testDb, m, { cod: 40_000 });
    const created = await prepare(m.company);
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({
      status: "offset",
      collected_millimes: 40_000,
      deducted_millimes: 40_000,
      net_millimes: 0,
      deductions: [
        {
          invoice_id: old.id,
          invoice_number: old.number,
          due_on: "2026-11-30",
          amount_millimes: 30_000,
        },
        {
          invoice_id: recent.id,
          invoice_number: recent.number,
          due_on: "2026-12-21",
          amount_millimes: 10_000,
        },
      ],
    });
    const state = async (id: string) =>
      (await rows("select status, due_millimes from gestion.invoices where id = $1", [id]))[0];
    expect(await state(old.id)).toEqual({ status: "paid", due_millimes: "0" });
    expect(await state(recent.id)).toEqual({ status: "partial", due_millimes: "15000" });
    expect(await state(dueOnTheDay.id)).toEqual({ status: "unpaid", due_millimes: "1000" });

    const listed = await get(`/v1/payments?invoice_id=${old.id}`, accountant.cookie);
    expect(listed.json().items).toEqual([
      expect.objectContaining({
        source: "codPayout",
        method: "codOffset",
        cod_payout_id: created.json().id,
        amount_millimes: 30_000,
        paid_on: TUESDAY,
        reference: null,
        entered_by: null,
        cash_session_id: null,
        invoice_status: "paid",
      }),
    ]);
    const paymentId = listed.json().items[0].id as string;
    expect(
      codes(
        await post(`/v1/payments/${paymentId}/cancel`, { reason: "erreur" }, accountant.cookie),
      ),
    ).toEqual([409, "STATE_CONFLICT", "status", "codPayout"]);
    expect(await state(old.id)).toEqual({ status: "paid", due_millimes: "0" });
    // The database itself refuses it too, whoever writes (the guard's backstop behind the definer).
    await expectDbError(
      q(
        "update gestion.payments set canceled_at = now(), canceled_by = $2, cancel_reason = 'x' where id = $1",
        [paymentId, accountant.id],
      ),
      /COD offset is never canceled/,
    );
    // The accountant cannot enter a codOffset payment by hand.
    expect(
      (
        await post(
          "/v1/payments",
          {
            invoice_id: recent.id,
            amount_millimes: 1,
            method: "codOffset",
            reference: "X",
            paid_on: TUESDAY,
          },
          accountant.cookie,
        )
      ).statusCode,
    ).toBe(400);

    // The next week pays the rest (and the invoice now overdue), and sends what is left.
    await codParcel(testDb, m, { cod: 50_000, countedAt: "2026-12-24T10:00:00.000Z" });
    clock = new Date("2026-12-29T09:00:00Z");
    const next = await prepare(m.company, NEXT_TUESDAY);
    clock = new Date("2026-12-22T09:00:00Z");
    expect(next.json()).toMatchObject({
      status: "prepared",
      deducted_millimes: 16_000,
      net_millimes: 34_000,
    });
    expect(await state(recent.id)).toEqual({ status: "paid", due_millimes: "0" });
    expect(await state(dueOnTheDay.id)).toEqual({ status: "paid", due_millimes: "0" });

    // FIN-05: the Mode filter of A21 keeps the payments taken from a COD payout, and only them.
    const manual = await monthlyInvoice(testDb, m, { total: 5_000, dueOn: "2027-01-31" });
    const entered = await post(
      "/v1/payments",
      {
        invoice_id: manual.id,
        amount_millimes: 5_000,
        method: "transfer",
        reference: "VIR-FILTER",
        paid_on: TUESDAY,
      },
      accountant.cookie,
    );
    expect(entered.statusCode, entered.body).toBe(201);
    const offsets = await get("/v1/payments?method=codOffset&limit=100", accountant.cookie);
    expect(offsets.statusCode, offsets.body).toBe(200);
    const items = offsets.json().items as { id: string; method: string }[];
    expect(items.map((p) => p.id)).toContain(paymentId);
    expect(items.map((p) => p.id)).not.toContain(entered.json().id);
    expect(items.filter((p) => p.method !== "codOffset")).toEqual([]);
  });

  it("R707 R204: an old invoice of 0 is settled from the start and takes nothing from the COD", async () => {
    const m = await codMerchant(testDb, { offsets: true });
    const zero = await monthlyInvoice(testDb, m, { total: 0, dueOn: "2026-11-30" });
    await codParcel(testDb, m, { cod: 40_000 });
    const created = await prepare(m.company);
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({
      deducted_millimes: 0,
      net_millimes: 40_000,
      deductions: [],
    });
    expect(await rows("select status from gestion.invoices where id = $1", [zero.id])).toEqual([
      { status: "paid" },
    ]);
  });

  it("R707: with cod_offsets_overdue false nothing is deducted", async () => {
    const m = await codMerchant(testDb);
    const invoice = await monthlyInvoice(testDb, m, { total: 30_000, dueOn: "2026-11-30" });
    await codParcel(testDb, m, { cod: 40_000 });
    const created = await prepare(m.company);
    expect(created.json()).toMatchObject({
      deducted_millimes: 0,
      net_millimes: 40_000,
      deductions: [],
    });
    expect(
      await rows("select id from gestion.payments where invoice_id = $1", [invoice.id]),
    ).toEqual([]);
  });
});

describe("FIN-08: one parcel, one payout, also under concurrency", () => {
  /** Holds the company's lock while both calls arrive, so they really overlap. */
  async function together(company: string, calls: () => Promise<any>[]) {
    const waiting = async () => {
      // Inside a transaction the statistics views are a snapshot: drop it before each look.
      await q("select pg_stat_clear_snapshot()");
      return Number(
        (
          await rows(
            "select count(*) as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%create_cod_payout%' and pid <> pg_backend_pid()",
          )
        )[0]!.n,
      );
    };
    await q("begin");
    let started: Promise<any>[];
    try {
      await q("select pg_advisory_xact_lock(hashtextextended('codPayout:' || $1, 0))", [company]);
      started = calls();
      for (let i = 0; i < 200 && (await waiting()) < 2; i++)
        await new Promise((r) => setTimeout(r, 25));
      expect(await waiting()).toBe(2);
    } finally {
      await q("commit");
    }
    return Promise.all(started);
  }
  /** Holds the invoice row while both arrive, `first` queued before `second`. */
  async function queuedOnInvoice(invoice: string, first: () => any, second: () => any) {
    const waiting = async (n: number) => {
      let found = 0;
      for (let i = 0; i < 200 && found < n; i++) {
        await q("select pg_stat_clear_snapshot()");
        found = Number(
          (
            await rows(
              "select count(*) as n from pg_stat_activity where wait_event_type = 'Lock' and query ~ 'create_(cod_payout|payment)' and pid <> pg_backend_pid()",
            )
          )[0]!.n,
        );
        if (found < n) await new Promise((r) => setTimeout(r, 25));
      }
      expect(found).toBe(n);
    };
    await q("begin");
    const started: Promise<any>[] = [];
    try {
      await q("select id from gestion.invoices where id = $1 for update", [invoice]);
      // `then` sends the request now: an inject chain is lazy until it is awaited.
      started.push(first().then((r: any) => r));
      await waiting(1);
      started.push(second().then((r: any) => r));
      await waiting(2);
    } finally {
      await q("commit");
    }
    return Promise.all(started);
  }

  it.each(["payment", "payout"] as const)(
    "R707 FIN-08: a manual payment and a prepare on one overdue invoice, the %s first: never more than the total",
    async (winner) => {
      const m = await codMerchant(testDb, { offsets: true });
      const invoice = await monthlyInvoice(testDb, m, { total: 30_000, dueOn: "2026-11-30" });
      await codParcel(testDb, m, { cod: 20_000 });
      const pay = () =>
        post(
          "/v1/payments",
          {
            invoice_id: invoice.id,
            amount_millimes: 15_000,
            method: "transfer",
            reference: "VIR-RACE",
            paid_on: TUESDAY,
          },
          accountant.cookie,
        );
      const off = () => prepare(m.company);
      const answers = await queuedOnInvoice(
        invoice.id,
        ...((winner === "payment" ? [pay, off] : [off, pay]) as [typeof pay, typeof pay]),
      );
      const [paid, prepared] = winner === "payment" ? answers : [answers[1]!, answers[0]!];
      expect(prepared!.statusCode, prepared!.body).toBe(201);
      expect(paid!.statusCode, paid!.body).toBe(winner === "payment" ? 201 : 422);

      const manual = winner === "payment" ? 15_000 : 0;
      const deducted = prepared!.json().deducted_millimes as number;
      expect(deducted).toBe(Math.min(20_000, 30_000 - manual));
      expect(deducted + manual).toBeLessThanOrEqual(30_000);
      expect(
        (await rows("select due_millimes from gestion.invoices where id = $1", [invoice.id]))[0],
      ).toEqual({ due_millimes: String(30_000 - deducted - manual) });
    },
  );

  const onPayouts = (company: string) =>
    rows(
      `select l.parcel_id, p.collected_millimes as total, l.collected_millimes from gestion.cod_payout_lines l
         join gestion.cod_payouts p on p.id = l.payout_id where p.company_id = $1`,
      [company],
    );

  it("FIN-08: two prepares of one company and Tuesday: one 201, one 409 alreadyPrepared, each parcel once", async () => {
    const m = await codMerchant(testDb);
    for (const cod of [100, 200, 300]) await codParcel(testDb, m, { cod });
    const answers = await together(m.company, () => [prepare(m.company), prepare(m.company)]);
    expect(answers.map((a) => a.statusCode).sort()).toEqual([201, 409]);
    expect(codes(answers.find((a) => a.statusCode === 409)!)).toEqual([
      409,
      "STATE_CONFLICT",
      "payout_on",
      "alreadyPrepared",
    ]);
    expect(await payoutRows(m.company)).toHaveLength(1);
    expect(await onPayouts(m.company)).toHaveLength(3);
  });

  it("FIN-08: two prepares for two Tuesdays at once: no parcel on two payouts, the totals equal the parcels", async () => {
    const m = await codMerchant(testDb);
    for (const cod of [100, 200, 300]) await codParcel(testDb, m, { cod });
    clock = new Date("2026-12-29T09:00:00Z");
    const answers = await together(m.company, () => [
      prepare(m.company, TUESDAY),
      prepare(m.company, NEXT_TUESDAY),
    ]);
    clock = new Date("2026-12-22T09:00:00Z");
    expect(answers.map((a) => a.statusCode).sort()).toEqual([201, 409]);
    expect(codes(answers.find((a) => a.statusCode === 409)!)[3]).toBe("nothingToPay");
    const lines = await onPayouts(m.company);
    expect(new Set(lines.map((l) => l.parcel_id)).size).toBe(3);
    expect(lines).toHaveLength(3);
    expect(
      (await payoutRows(m.company)).reduce((s, p) => s + Number(p.collected_millimes), 0),
    ).toBe(600);
  });

  it("FIN-08 RV-21: the database refuses a parcel on a second payout, a changed or deleted payout, and a write by the app", async () => {
    const m = await codMerchant(testDb);
    const p = await codParcel(testDb, m, { cod: 100 });
    const payout = (await prepare(m.company)).json();
    const insertLine = (payoutId: string, entry: string) =>
      q(
        `insert into gestion.cod_payout_lines (payout_id, parcel_id, cash_entry_id, order_id, barcode, tracking_number, cod_millimes,
                                               collected_millimes, fee_millimes, delivered_at)
         values ($1, $2, $3, $4, 'X', 'X', 100, 100, 0, now())`,
        [payoutId, p.parcel, entry, p.order],
      );
    const second = (
      await q(
        `insert into gestion.cod_payouts (company_id, payout_on, period_from, period_to, status, collected_millimes, fees_millimes,
                                          deducted_millimes, net_millimes, prepared_by, prepared_at)
         values ($1, '2026-12-29', '2026-12-22', '2026-12-28', 'prepared', 100, 0, 0, 100, $2, now()) returning id`,
        [m.company, accountant.id],
      )
    ).rows[0].id as string;
    const otherEntry = (await codParcel(testDb, m, { cod: 1, countedAt: null })).entry;
    await expectDbError(insertLine(second, otherEntry), /cod_payout_lines_parcel_id_key/);
    for (const text of [
      "update gestion.cod_payouts set net_millimes = 1 where id = $1",
      "update gestion.cod_payouts set status = 'offset' where id = $1",
      "delete from gestion.cod_payouts where id = $1",
      "update gestion.cod_payout_lines set collected_millimes = 1 where payout_id = $1",
      "delete from gestion.cod_payout_lines where payout_id = $1",
    ])
      await expectDbError(q(text, [payout.id]), /FIN-08/);
    await expectDbError(q("truncate gestion.cod_payouts cascade"), /FIN-08|R608|never/);
    await expectDbError(
      appDb.withActor(
        { accountId: accountant.id, userId: accountant.id, role: "accountant" },
        (tx) => tx.execute(sql`update gestion.cod_payouts set transfer_reference = 'x'`),
      ),
      /permission denied/,
    );
    const definers = await rows(
      `select p.proname, pg_get_userbyid(p.proowner) as owner, has_function_privilege('fastgo_app', p.oid, 'execute') as app,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro, has_function_privilege('fastgo_worker', p.oid, 'execute') as worker
         from pg_proc p where p.pronamespace = 'gestion'::regnamespace and p.proname like '%cod_payout' order by 1`,
    );
    expect(definers).toEqual(
      ["create_cod_payout", "transfer_cod_payout"].map((proname) => ({
        proname,
        owner: "fastgo_invoice_writer",
        app: true,
        ro: false,
        worker: false,
      })),
    );
    // RV-19: the definer reads the STORED role.
    const fake = await account(testDb, "operations");
    await expectDbError(
      appDb.withActor({ accountId: fake, userId: fake, role: "accountant" }, (tx) =>
        tx.execute(sql`select gestion.create_cod_payout(${m.company}::uuid, '2026-12-22', now())`),
      ),
      /forbidden/,
    );
  });
});

describe("FIN-08 D10: refusals, transfer and replay", () => {
  it("FIN-08: notTuesday, unknown company, tooEarly, nothingToPay and alreadyPrepared write nothing", async () => {
    const m = await codMerchant(testDb);
    expect(codes(await prepare(m.company))).toEqual([
      409,
      "STATE_CONFLICT",
      "payout_on",
      "nothingToPay",
    ]);
    await codParcel(testDb, m, { cod: 100 });
    expect(codes(await prepare(m.company, "2026-12-21"))).toEqual([
      400,
      "VALIDATION_FAILED",
      "payout_on",
      "notTuesday",
    ]);
    expect(codes(await prepare(randomUUID())).slice(0, 2)).toEqual([404, "NOT_FOUND"]);
    expect(codes(await prepare(m.company, NEXT_TUESDAY))).toEqual([
      409,
      "STATE_CONFLICT",
      "payout_on",
      "tooEarly",
    ]);
    expect(await payoutRows(m.company)).toEqual([]);
    expect((await prepare(m.company)).statusCode).toBe(201);
    await codParcel(testDb, m, { cod: 200 });
    expect(codes(await prepare(m.company))[3]).toBe("alreadyPrepared");
    expect(await payoutRows(m.company)).toHaveLength(1);
  });

  it("FIN-08: a transfer dated before the payout's Tuesday is 422 beforePayout; the Tuesday itself passes", async () => {
    const m = await codMerchant(testDb);
    await codParcel(testDb, m, { cod: 100 });
    const id = (await prepare(m.company)).json().id as string;
    const before = await payoutRows(m.company);
    expect(codes(await transfer(id, { transferred_on: "2026-12-21" }))).toEqual([
      422,
      "RULE_REFUSED",
      "transferred_on",
      "beforePayout",
    ]);
    expect(await payoutRows(m.company)).toEqual(before);
    expect((await transfer(id, { transferred_on: TUESDAY })).statusCode).toBe(200);
  });

  it("FIN-08 D10: prepared -> transferred once, with a reference and a day that is not after today", async () => {
    const m = await codMerchant(testDb);
    await codParcel(testDb, m, { cod: 100 });
    const id = (await prepare(m.company)).json().id as string;
    expect(codes(await transfer(id, { reference: "   " }))).toEqual([
      400,
      "VALIDATION_FAILED",
      "reference",
      "required",
    ]);
    expect(codes(await transfer(id, { transferred_on: "2026-12-23" }))).toEqual([
      422,
      "RULE_REFUSED",
      "transferred_on",
      "futureDate",
    ]);
    expect(codes(await transfer(randomUUID())).slice(0, 2)).toEqual([404, "NOT_FOUND"]);
    const key = randomUUID();
    const done = await transfer(id, { reference: "  VIR-42 " }, key);
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({
      status: "transferred",
      transferred_on: TUESDAY,
      transfer_reference: "VIR-42",
      net_millimes: 100,
    });
    const replay = await transfer(id, { reference: "  VIR-42 " }, key);
    expect([replay.statusCode, replay.json()]).toEqual([200, done.json()]);
    expect(codes(await transfer(id, { reference: "VIR-43" }, key)).slice(0, 2)).toEqual([
      409,
      "KEY_REUSED",
    ]);
    expect(codes(await transfer(id))).toEqual([409, "STATE_CONFLICT", "status", "notPrepared"]);
    expect(
      await rows(
        "select count(*)::int as n from gestion.audit_events where action = 'codPayoutTransferred' and entity_id = $1",
        [id],
      ),
    ).toEqual([{ n: 1 }]);
  });

  it("FIN-08: an offset payout is never transferred", async () => {
    const m = await codMerchant(testDb, { offsets: true });
    await monthlyInvoice(testDb, m, { total: 500, dueOn: "2026-11-30" });
    await codParcel(testDb, m, { cod: 100 });
    const created = (await prepare(m.company)).json();
    expect(created.status).toBe("offset");
    expect(codes(await transfer(created.id))[3]).toBe("notPrepared");
  });

  it("R202: a replay of createCodPayout answers the same 201 body; the same key with other content is KEY_REUSED", async () => {
    const m = await codMerchant(testDb);
    await codParcel(testDb, m, { cod: 100 });
    const key = randomUUID();
    const first = await prepare(m.company, TUESDAY, key);
    const again = await prepare(m.company, TUESDAY, key);
    expect([again.statusCode, again.json()]).toEqual([201, first.json()]);
    expect(codes(await prepare(m.company, NEXT_TUESDAY, key)).slice(0, 2)).toEqual([
      409,
      "KEY_REUSED",
    ]);
    expect(await payoutRows(m.company)).toHaveLength(1);
  });

  it("DR30: only the accountant prepares and transfers; management, operations and admin read; the others get 403", async () => {
    const m = await codMerchant(testDb);
    await codParcel(testDb, m, { cod: 100 });
    const id = (await prepare(m.company)).json().id as string;
    for (const role of ["management", "operations", "admin", "accountant"]) {
      const who = await staff(role);
      expect([role, (await get(`/v1/cod-payouts/${id}`, who.cookie)).statusCode]).toEqual([
        role,
        200,
      ]);
    }
    for (const role of ["management", "operations", "admin", "agent", "cashier", "logistics"]) {
      const who = await staff(role);
      expect([role, (await prepare(m.company, TUESDAY, undefined, who.cookie)).statusCode]).toEqual(
        [role, 403],
      );
    }
    for (const role of ["agent", "cashier", "logistics", "customer_service"]) {
      const who = await staff(role);
      expect([role, (await get("/v1/cod-payouts", who.cookie)).statusCode]).toEqual([role, 403]);
    }
  });
});

describe("MER4: the contract says whether overdue invoices are taken (cod_offsets_overdue)", () => {
  it("R707: created true is read back, the default is false, and the value never changes", async () => {
    const ops = await staff("operations");
    const company = (
      await rows("insert into core.companies (legal_name) values ('Boutique Contrat') returning id")
    )[0]!.id as string;
    const body = {
      company_id: company,
      credit_limit_millimes: 0,
      payment_terms_days: 30,
      cod_cycle: "weekly",
    };
    const on = await post("/v1/contracts", { ...body, cod_offsets_overdue: true }, ops.cookie);
    expect(on.statusCode, on.body).toBe(201);
    expect(on.json().cod_offsets_overdue).toBe(true);
    const off = await post("/v1/contracts", body, ops.cookie);
    expect(off.json().cod_offsets_overdue).toBe(false);
    const approved = await post(`/v1/contracts/${on.json().id}/approve`, undefined, ops.cookie);
    expect(approved.json().cod_offsets_overdue).toBe(true);
    const listed = (await get(`/v1/contracts?company_id=${company}`, ops.cookie)).json().items;
    expect(listed.map((c: any) => c.cod_offsets_overdue).sort()).toEqual([false, true]);
    await expectDbError(
      q("update core.contracts set cod_offsets_overdue = false where id = $1", [on.json().id]),
      /R104/,
    );
  });
});
