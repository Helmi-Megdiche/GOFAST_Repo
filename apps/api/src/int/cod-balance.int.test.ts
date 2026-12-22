/* eslint-disable @typescript-eslint/no-explicit-any */
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account } from "./cash-seed.ts";
import { codMerchant, codParcel, monthlyInvoice, type CodMerchant } from "./cod-seed.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// MER9 (FIN-08, R707, D10, DR30): the COD still to pay out, against a real database and Redis. The clock is the API's (RV-08):
// 2026-12-22 and 2026-12-29 are Tuesdays; Tunis is UTC+1. Every test starts on an empty set of companies' cash. Fake data.

const ORIGIN = "https://gofast.example";
const TUESDAY = "2026-12-22";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
let clock = new Date("2026-12-22T09:00:00Z");
let accountantId: string;
let accountantCookie: string;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

async function signIn(id: string, role: string): Promise<string> {
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return new SessionStore(redis).create(id, role !== "merchant", validFrom);
}
const staff = async (role: string) => signIn(await account(testDb, role), role);

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, merchantsOptions({ db: appDb, redis, now: () => clock }));
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb),
    },
  );
  accountantId = await account(testDb, "accountant");
  accountantCookie = await signIn(accountantId, "accountant");
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
});
beforeEach(async () => {
  clock = new Date("2026-12-22T09:00:00Z");
  // The payouts are append-only (0075): the owner empties them with the guards off.
  await q("set session_replication_role = replica");
  await q(
    "truncate gestion.cod_payout_deductions, gestion.cod_payout_lines, gestion.cod_payouts, gestion.cash_entries cascade",
  );
  await q("set session_replication_role = origin");
});

const get = (url: string, cookie: string = accountantCookie) =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.44.0.1",
    headers: cookie ? { cookie: `session=${cookie}` } : {},
  });
const balance = async (query = "", payoutOn = TUESDAY) => {
  const r = await get(`/v1/cod-balance?payout_on=${payoutOn}${query}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as Record<string, any>;
};
const prepare = async (m: CodMerchant, payoutOn = TUESDAY) => {
  const r = await app.inject({
    method: "POST",
    url: "/v1/cod-payouts",
    remoteAddress: "10.44.0.1",
    payload: { company_id: m.company, payout_on: payoutOn },
    headers: {
      cookie: `session=${accountantCookie}`,
      origin: ORIGIN,
      "idempotency-key": randomUUID(),
    },
  });
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as Record<string, any>;
};
const item = (m: CodMerchant, name: string, count: number, collected: number) => ({
  company_id: m.company,
  company_name: name,
  parcel_count: count,
  collected_millimes: collected,
});
const totals = (b: Record<string, any>) => [
  b.company_count,
  b.to_prepare_millimes,
  b.to_transfer_millimes,
  b.with_drivers_millimes,
  b.transferred_month_millimes,
];

/** A payout written by the owner, as the definers would leave it. */
async function payout(
  m: CodMerchant,
  o: { payoutOn: string; status: "prepared" | "transferred" | "offset"; net: number; on?: string },
) {
  // A payout is born prepared or offset (0075): a transferred one moves there.
  const id = (
    await q(
      `insert into gestion.cod_payouts (company_id, payout_on, period_from, period_to, status, collected_millimes, fees_millimes,
                                        deducted_millimes, net_millimes, prepared_by, prepared_at)
       values ($1, $2::date, $2::date - 7, $2::date - 1, $3, 100000, 0, 100000 - $4::bigint, $4, $5, now()) returning id`,
      [m.company, o.payoutOn, o.status === "offset" ? "offset" : "prepared", o.net, accountantId],
    )
  ).rows[0].id as string;
  if (o.status === "transferred")
    await q(
      `update gestion.cod_payouts set status = 'transferred', transferred_on = $2, transfer_reference = 'VIR-TEST',
              transferred_by = $3, transferred_at = now() where id = $1`,
      [id, o.on, accountantId],
    );
}

describe("FIN-08 getCodBalance", () => {
  it("FIN-08 DR30: the eligible parcels per company, and exactly what createCodPayout then takes", async () => {
    const m = await codMerchant(testDb, { name: "Accord Boutique", offsets: true });
    await codParcel(testDb, m, { cod: 48_501 });
    await codParcel(testDb, m, { cod: 60_000, collected: 59_999, reason: "montant partiel" });
    // not eligible: nothing collected, not delivered, still with the driver
    await codParcel(testDb, m, { cod: 5_000, collected: 0, reason: "refus" });
    await codParcel(testDb, m, { cod: 6_000, status: "returned" });
    const open = await codParcel(testDb, m, { cod: 7_000, countedAt: null });
    // freight cash in the same open session is not COD (R708)
    await testDb.superClient.query(
      `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, segment, kind, expected_millimes,
                                         collected_millimes, collected_at)
       select session_id, driver_id, mission_id, order_id, segment, 'freight', 9000, 9000, collected_at
         from gestion.cash_entries where id = $1`,
      [open.entry],
    );
    // the deduction of an overdue invoice is not in the balance
    await monthlyInvoice(testDb, m, { total: 10_000, dueOn: "2026-12-01" });

    const before = await balance();
    expect(before.payout_on).toBe(TUESDAY);
    expect(before.items).toEqual([item(m, "Accord Boutique", 2, 108_500)]);
    expect(totals(before)).toEqual([1, 108_500, 0, 7_000, 0]);
    expect(before.next_cursor).toBeNull();

    const made = await prepare(m);
    expect([made.parcel_count, made.collected_millimes, made.net_millimes]).toEqual([
      2, 108_500, 98_500,
    ]);
  });

  it("FIN-08: counted just before Tuesday 00:00 in Tunis is in, counted at 00:00 waits for the next Tuesday", async () => {
    const m = await codMerchant(testDb, { name: "Minuit Boutique" });
    await codParcel(testDb, m, { cod: 1_001, countedAt: "2026-12-21T22:59:59.999Z" });
    await codParcel(testDb, m, { cod: 2_002, countedAt: "2026-12-21T23:00:00.000Z" });
    expect((await balance()).items).toEqual([item(m, "Minuit Boutique", 1, 1_001)]);
    // a Tuesday to come gives what is known so far
    expect((await balance("", "2026-12-29")).items).toEqual([item(m, "Minuit Boutique", 2, 3_003)]);
    expect((await prepare(m)).collected_millimes).toBe(1_001);
  });

  it("FIN-08: a company already prepared for the Tuesday is left out; a later Tuesday takes its later parcels", async () => {
    const m = await codMerchant(testDb, { name: "Deja Boutique" });
    await codParcel(testDb, m, { cod: 3_000 });
    await prepare(m);
    await codParcel(testDb, m, { cod: 4_000 });
    const same = await balance();
    expect(same.items).toEqual([]);
    expect(totals(same)).toEqual([0, 0, 3_000, 0, 0]);
    expect((await balance("", "2026-12-29")).items).toEqual([item(m, "Deja Boutique", 1, 4_000)]);
  });

  it("FIN-08: totals are of every company, items are paged by name then id; company_id keeps one; a closed company is owed", async () => {
    const twins = [
      await codMerchant(testDb, { name: "Jumeau COD" }),
      await codMerchant(testDb, { name: "Jumeau COD" }),
      await codMerchant(testDb, { name: "Jumeau COD" }),
    ].sort((a, b) => (a.company < b.company ? -1 : 1));
    for (const m of twins) await codParcel(testDb, m, { cod: 1_000 });
    await codParcel(testDb, twins[2]!, { cod: 500, countedAt: null });
    await q("update core.companies set status = 'closed' where id = $1", [twins[0]!.company]);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await balance(`&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      expect(totals(page)).toEqual([3, 3_000, 0, 500, 0]);
      seen.push(...page.items.map((i: any) => i.company_id));
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen).toEqual(twins.map((m) => m.company));

    const one = await balance(`&company_id=${twins[2]!.company}`);
    expect(one.items).toEqual([item(twins[2]!, "Jumeau COD", 1, 1_000)]);
    expect(totals(one)).toEqual([1, 1_000, 0, 500, 0]);
    const unknown = await balance("&company_id=00000000-0000-4000-8000-000000000000");
    expect([unknown.items, totals(unknown)]).toEqual([[], [0, 0, 0, 0, 0]]);
    const bad = await get(`/v1/cod-balance?payout_on=${TUESDAY}&cursor=nope`);
    expect([bad.statusCode, bad.json().error.fields[0].name]).toEqual([400, "cursor"]);
  });

  it("FIN-08: to transfer is every prepared payout; transferred this month is by the Tunis date; offsets count in neither", async () => {
    const a = await codMerchant(testDb, { name: "Argent Boutique" });
    await payout(a, { payoutOn: "2025-01-07", status: "prepared", net: 11 });
    await payout(a, { payoutOn: "2026-12-15", status: "prepared", net: 22 });
    await payout(a, { payoutOn: "2026-12-01", status: "offset", net: 0 });
    await payout(a, { payoutOn: "2026-11-24", status: "transferred", net: 100, on: "2026-11-30" });
    await payout(a, { payoutOn: "2026-12-08", status: "transferred", net: 200, on: "2026-12-01" });
    await payout(a, { payoutOn: "2026-12-22", status: "transferred", net: 400, on: "2026-12-31" });
    await payout(a, { payoutOn: "2026-12-29", status: "transferred", net: 800, on: "2027-01-01" });
    expect(totals(await balance())).toEqual([0, 0, 33, 0, 600]);
    // 23:00 UTC on 31 December is already January in Tunis; a second earlier is still December
    clock = new Date("2026-12-31T22:59:59Z");
    expect((await balance()).transferred_month_millimes).toBe(600);
    clock = new Date("2026-12-31T23:00:00Z");
    expect((await balance()).transferred_month_millimes).toBe(800);
  });

  it("FIN-08 DR30: the four roles read; a merchant and other staff get 403; not a Tuesday is 400", async () => {
    const url = `/v1/cod-balance?payout_on=${TUESDAY}`;
    for (const role of ["accountant", "management", "operations", "admin"])
      expect((await get(url, await staff(role))).statusCode, role).toBe(200);
    const m = await codMerchant(testDb);
    expect((await get(url, await signIn(m.member, "merchant"))).statusCode).toBe(403);
    for (const role of ["agent", "customer_service", "logistics", "cashier"])
      expect((await get(url, await staff(role))).statusCode, role).toBe(403);
    expect((await get(url, "")).statusCode).toBe(401);
    const monday = await get("/v1/cod-balance?payout_on=2026-12-21");
    expect([monday.statusCode, monday.json().error.fields[0].reason]).toEqual([400, "notTuesday"]);
  });

  it("FIN-08 DR30: the definer reads the STORED role, whatever the session claims", async () => {
    const agent = await account(testDb, "agent");
    for (const userId of [agent, randomUUID()])
      await expectDbError(
        appDb.withActor({ userId, accountId: userId, role: "accountant" }, (tx) =>
          tx.execute(
            sql`select gestion.cod_balance(${TUESDAY}::date, now(), null, null, null, 20)`,
          ),
        ),
        /forbidden/,
      );
  });

  it("FIN-08: the app calls the balance only; the eligible set is not callable on its own (RV-21)", async () => {
    const r = await q(
      `select p.proname, pg_get_userbyid(p.proowner) as owner, p.prosecdef,
              has_function_privilege('fastgo_app', p.oid, 'execute') as app,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro,
              has_function_privilege('fastgo_worker', p.oid, 'execute') as worker
         from pg_proc p where p.pronamespace = 'gestion'::regnamespace and p.proname in ('cod_balance', 'cod_eligible_entries')
        order by 1`,
    );
    const closed = { owner: "fastgo_invoice_writer", ro: false, worker: false };
    expect(r.rows).toEqual([
      { proname: "cod_balance", prosecdef: true, app: true, ...closed },
      { proname: "cod_eligible_entries", prosecdef: false, app: false, ...closed },
    ]);
  });
});
