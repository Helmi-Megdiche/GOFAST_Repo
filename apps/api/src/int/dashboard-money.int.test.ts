/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { authOptions } from "../auth/wiring.ts";
import { dashboardOptions } from "../dashboard/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { IndicatorsRepo } from "../reports/indicators.repo.ts";
import { reportsOptions } from "../reports/wiring.ts";
import { account, seedMission } from "./cash-seed.ts";
import { codMerchant, countSession } from "./cod-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";
import { indicatorSeed, type Order } from "./indicators-seed.ts";

// BO-01, GES-04, R708, DR02: the money of the dashboard (A01), read on its own route, is the figures of the indicators (A30), against a
// real database and Redis (needs Docker). The clock is fixed and every expected figure is worked out by hand from the rows below.

const ORIGIN = "https://gofast.example";
const NOW = "2026-12-30T11:00:00.000Z";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
/** The API clock (RV-08), moved by some tests. */
let clock = new Date(NOW);
/** The money is kept for a minute by the API clock: a test that changes data or counts reads lets it pass. */
const passAMinute = () => {
  clock = new Date(clock.getTime() + 60_000);
};
let accountant: { id: string; cookie: string };
const { q, one, signIn, individual, order, end, invoiceOf, creditNote } = indicatorSeed({
  db: () => testDb,
  redis: () => redis,
  accountant: () => accountant.id,
});

type Json = Record<string, any>;
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false, validateFormats: false });
const contractOf = (path: string) =>
  ajv.compile({
    ...spec.paths[path].get.responses["200"].content["application/json"].schema,
    components: spec.components,
  });
const validators = {
  "/v1/dashboard": contractOf("/v1/dashboard"),
  "/v1/dashboard/money": contractOf("/v1/dashboard/money"),
  "/v1/indicators": contractOf("/v1/indicators"),
};

const cookies: Record<string, string> = {};
const get = (url: string, role: string) =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.27.0.6",
    headers: { cookie: `session=${cookies[role]}` },
  });
async function read(path: keyof typeof validators, query: string, role: string): Promise<Json> {
  const res = await get(`${path}${query}`, role);
  expect(res.statusCode, res.body).toBe(200);
  const body = res.json() as Json;
  const validate = validators[path];
  expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
  return body;
}
/** The figures without `read_at`, which the tests of the minute check by itself. */
const money = async (role = "management") => {
  const { read_at, ...figures } = await read("/v1/dashboard/money", "", role);
  expect(read_at).toEqual(expect.any(String));
  return figures;
};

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

/** A COD order not collected yet. */
let later: Order;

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
    dashboardOptions({ db: appDb, now }),
    reportsOptions({ db: appDb, now }),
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
  for (const role of [
    "management",
    "operations",
    "admin",
    "agent",
    "logistics",
    "customer_service",
    "cashier",
    "hr",
    "driver",
    "individual",
    "merchant",
  ])
    cookies[role] = (await signIn(role)).cookie;
  accountant = await signIn("accountant");
  cookies.accountant = accountant.cookie;

  const person = await individual();
  const companyC = await codMerchant(testDb, { name: "Boutique Tableau C" });
  const companyD = await codMerchant(testDb, { name: "Boutique Tableau D" });
  // Paid in cash: one invoice per order (R601). The VAT is never revenue.
  const p1 = await order(person, "2026-12-05T10:00:00Z", 10_317, 1_900);
  await end(p1, "2026-12-10T10:00:00Z");
  const november = await order(person, "2026-11-10T10:00:00Z", 8_000);
  await end(november, "2026-11-20T10:00:00Z");
  // On account: lines of the monthly drafts of December.
  const onAccount = async (company: typeof companyC, base: number, codMillimes: number) => {
    const o = await order(company, "2026-12-07T10:00:00Z", base, null, codMillimes);
    await end(o, "2026-12-09T10:00:00Z");
    return o;
  };
  const withDriver = await onAccount(companyC, 7_000, 7_351);
  const counted = await onAccount(companyC, 600, 48_501);
  const prepared = await onAccount(companyD, 900, 60_000);
  later = await onAccount(companyC, 400, 25_000);
  await creditNote(await invoiceOf(p1), 1_200, "issued", "2026-12-15T10:00:00Z");
  // January: nothing billed, one credit note.
  await creditNote(await invoiceOf(p1), 4_000, "issued", "2027-01-05T10:00:00Z");
  await cod(withDriver, 7_351, null);
  await cod(counted, 48_501, "2026-12-18T16:00:00Z");
  await cod(prepared, 60_000, "2026-12-18T16:00:00Z");
  const payout = await app.inject({
    method: "POST",
    url: "/v1/cod-payouts",
    remoteAddress: "10.27.0.6",
    payload: { company_id: companyD.company, payout_on: "2026-12-29" },
    headers: {
      cookie: `session=${accountant.cookie}`,
      origin: ORIGIN,
      "idempotency-key": randomUUID(),
    },
  });
  expect(payout.statusCode, payout.body).toBe(201);
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

// revenue: 10317 (invoice) + 7000 + 600 + 900 + 400 (drafts) - 1200 (credit note); to pay out: 48501 counted + 60000 prepared
const DECEMBER = {
  month: "2026-12",
  revenue_millimes: 18_017,
  cod_with_drivers_millimes: 7_351,
  cod_to_pay_out_millimes: 108_501,
};

describe("BO-01 GES-04: the dashboard's money has its own read", () => {
  it("BO-01 GES-04: the dashboard reads no indicator, and the money is read once a minute for everyone", async () => {
    // Pass-through: it counts the real reads of `gestion.indicators`.
    const reads = vi.spyOn(IndicatorsRepo.prototype, "read");
    try {
      passAMinute();
      for (const role of ["management", "operations", "admin"])
        for (const query of ["", "?period=7d", "?period=30d"])
          await read("/v1/dashboard", query, role);
      expect(reads).toHaveBeenCalledTimes(0);

      const first = await read("/v1/dashboard/money", "", "management");
      expect(first.read_at).toBe(clock.toISOString());
      clock = new Date(clock.getTime() + 59_999);
      for (const role of ["management", "operations", "accountant", "admin"])
        expect(await read("/v1/dashboard/money", "", role)).toEqual(first);
      expect(reads).toHaveBeenCalledTimes(1);

      clock = new Date(clock.getTime() + 1);
      const second = await read("/v1/dashboard/money", "", "operations");
      expect(second.read_at).toBe(clock.toISOString());
      expect(reads).toHaveBeenCalledTimes(2);

      passAMinute();
      const [a, b] = await Promise.all([money("management"), money("admin")]);
      expect(a).toEqual(b);
      expect(reads).toHaveBeenCalledTimes(3);
    } finally {
      reads.mockRestore();
    }
  });

  it("BO-01: a money read that fails leaves the dashboard up, and is not kept", async () => {
    const reads = vi.spyOn(IndicatorsRepo.prototype, "read");
    try {
      passAMinute();
      reads.mockRejectedValueOnce(new Error("indicators down"));
      expect((await get("/v1/dashboard", "operations")).statusCode).toBe(200);
      expect((await get("/v1/dashboard/money", "operations")).statusCode).toBe(500);
      expect((await get("/v1/dashboard/money", "operations")).statusCode).toBe(200);
      expect(reads).toHaveBeenCalledTimes(2);
    } finally {
      reads.mockRestore();
    }
  });
});

describe("BO-01 GES-04: the money of the dashboard is that of the indicators", () => {
  it.each(["management", "operations", "accountant", "admin"])(
    "DR02: %s reads the same figures on both screens",
    async (role) => {
      const a30 = await read("/v1/indicators", "?month=2026-12", role);
      const same = {
        month: a30.month,
        revenue_millimes: a30.revenue.total_millimes,
        cod_with_drivers_millimes: a30.cod.with_drivers_millimes,
        cod_to_pay_out_millimes: a30.cod.to_pay_out_millimes,
      };
      passAMinute();
      const got = await money(role);
      expect(got).toEqual(same);
      expect(got).toEqual(DECEMBER);
    },
  );

  it("GES-04: a month whose credit notes pass its billing is below 0, and one with nothing is 0, not null", async () => {
    try {
      clock = new Date("2027-01-15T11:00:00.000Z");
      expect(await money()).toEqual({
        ...DECEMBER,
        month: "2027-01",
        revenue_millimes: -4_000,
      });
      clock = new Date("2027-03-15T11:00:00.000Z");
      expect(await money()).toEqual({ ...DECEMBER, month: "2027-03", revenue_millimes: 0 });
    } finally {
      clock = new Date(NOW);
    }
  });

  it("R708: collected COD changes the COD figures, never the revenue", async () => {
    await cod(later, 25_000, "2026-12-18T16:00:00Z");
    passAMinute();
    expect(await money()).toEqual({ ...DECEMBER, cod_to_pay_out_millimes: 133_501 });
  });

  it.each(["management", "operations", "admin", "agent", "logistics", "customer_service"])(
    "DR02: the dashboard of %s has no `money` key and none of the amounts",
    async (role) => {
      const body = await read("/v1/dashboard", "", role);
      expect("money" in body).toBe(false);
      const raw = JSON.stringify(body);
      for (const amount of ["millimes", "18017", "7351", "108501", "133501"])
        expect(raw).not.toContain(amount);
    },
  );

  it.each(["agent", "logistics", "customer_service", "cashier", "hr", "driver", "merchant"])(
    "DR02: %s gets 403 on the money, kept figures or not",
    async (role) => {
      await money();
      const res = await get("/v1/dashboard/money", role);
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toContain("millimes");
    },
  );

  it("DR02: the money needs a session", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/dashboard/money" });
    expect(res.statusCode).toBe(401);
  });

  it.each(["accountant", "cashier", "hr", "driver", "individual", "merchant"])(
    "DR01: %s gets 403 on the dashboard",
    async (role) => {
      expect((await get("/v1/dashboard", role)).statusCode).toBe(403);
    },
  );
});
