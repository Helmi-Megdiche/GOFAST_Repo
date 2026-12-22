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
import { mergeOptions } from "../pricing/wiring.ts";
import { reportsOptions } from "../reports/wiring.ts";
import { expectDbError, seedMerchants, startRedis, startTestDb, type TestDb } from "./harness.ts";

// BOR9 (BO-17, DR32, T31): the orders report over HTTP and at the database level, against a real database and Redis (needs Docker).

const ORIGIN = "https://gofast.example";
const NOW = new Date("2026-12-15T11:00:00.000Z");

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
let ids: Awaited<ReturnType<typeof seedMerchants>>;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Res = { statusCode: number; headers: Json; json: () => Json };
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false, validateFormats: false });
const matchesContract = (body: unknown) =>
  ajv.compile({
    ...spec.paths["/v1/reports/orders"].get.responses["200"].content["application/json"].schema,
    components: spec.components,
  })(body);

const get = (url: string, cookie?: string): Promise<Res> =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.26.0.5",
    headers: cookie ? { cookie: `session=${cookie}` } : {},
  }) as unknown as Promise<Res>;
const report = (from: string, to: string, cookie: string) =>
  get(`/v1/reports/orders?from=${from}&to=${to}`, cookie);

let phoneSeq = 0;
const phone = () => `+2162266${String(1000 + (phoneSeq += 1))}`;

async function staff(role: string): Promise<{ id: string; cookie: string }> {
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name) values ('staff', $1, 'Test') returning id`,
      [role],
    )
  ).rows[0].id as string;
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return { id, cookie: await new SessionStore(redis).create(id, true, validFrom) };
}

type Owner = { account?: string; company?: string; address: string; creator: string };
async function individual(name: string): Promise<Owner> {
  const account = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164) values ('customer', 'individual', $1, $2) returning id`,
      [name, phone()],
    )
  ).rows[0].id as string;
  const address = (
    await q(
      `insert into core.addresses (owner_account_id, line) values ($1, 'Rue Test') returning id`,
      [account],
    )
  ).rows[0].id as string;
  return { account, address, creator: account };
}

let seq = 0;
async function order(
  owner: Owner,
  createdAt: string,
  o: { service?: string; status?: string; from?: string | null; to?: string | null } = {},
): Promise<void> {
  seq += 1;
  const column = owner.company ? "owner_company_id" : "owner_account_id";
  const ownerId = owner.company ?? owner.account;
  const recipient = (
    await q(
      `insert into core.recipients (${column}, name, phone_e164) values ($1, 'D', '+21620000099') returning id`,
      [ownerId],
    )
  ).rows[0].id as string;
  await q(
    `insert into core.orders (tracking_number, ${column}, created_by, service, payment_mode, freight_payer, total_millimes,
                              pickup_address_id, recipient_id, status, created_at, departure_zone_id, arrival_zone_id, sender_name)
     values ($1, $2, $3, $4, 'cashPickup', 'sender', 5000, $5, $6, $7, $8, $9, $10, 'Expediteur Test')`,
    [
      `FG-R${String(seq).padStart(3, "0")}-0000`,
      ownerId,
      owner.creator,
      o.service ?? "standard",
      owner.address,
      recipient,
      o.status ?? "received",
      createdAt,
      o.from ?? null,
      o.to ?? null,
    ],
  );
}

const zone = async (name: string): Promise<string> =>
  (
    await q(`insert into core.zones (name, name_ar, name_en) values ($1, $2, $3) returning id`, [
      name,
      `${name} ar`,
      `${name} en`,
    ])
  ).rows[0].id as string;

const sum = (rows: Json[], key = "orders") => rows.reduce((n, r) => n + (r[key] as number), 0);

let management = "";
let zoneA = "";
let zoneB = "";
let companyA: Owner;
let first: Owner;
let twin: Owner;
let closed: Owner;

beforeAll(async () => {
  testDb = await startTestDb();
  ids = await seedMerchants(testDb);
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, reportsOptions({ db: appDb, now: () => NOW }));
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb),
    },
  );

  management = (await staff("management")).cookie;
  zoneA = await zone("Zone Alpha");
  zoneB = await zone("Zone Beta");
  companyA = { company: ids.companyA, address: ids.addressA, creator: ids.userA };
  first = await individual("Nom Pareil");
  twin = await individual("Nom Pareil");
  closed = await individual("Compte Ferme");

  // December 2026 in Tunis (UTC+1): from 30 Nov 23:00Z (included) to 31 Dec 23:00Z (excluded).
  await order(companyA, "2026-11-30T22:59:59.999Z"); // the day before: out
  await order(companyA, "2026-11-30T23:00:00.000Z", { from: zoneA, to: zoneB, service: "express" });
  await order(companyA, "2026-12-10T10:00:00Z", { from: zoneA, to: zoneA, status: "canceled" });
  await order(companyA, "2026-12-31T22:59:59.999Z", { from: zoneB, status: "delivered" });
  await order(companyA, "2026-12-31T23:00:00.000Z"); // the day after: out
  await order(first, "2026-12-11T10:00:00Z", { from: zoneA, to: zoneB });
  await order(twin, "2026-12-12T10:00:00Z", { service: "scheduled" });
  await order(closed, "2026-12-13T10:00:00Z");
  await q(
    `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, phone_verified_at = null where id = $1`,
    [closed.account],
  );
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

describe("BO-17 T31: the orders report", () => {
  it("BO-17 T31: the Tunis days of the period, canceled included, each breakdown sums to the total", async () => {
    const res = await report("2026-12-01", "2026-12-31", management);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const b = res.json();
    expect(matchesContract(b), JSON.stringify(b)).toBe(true);
    expect(b).toMatchObject({
      from: "2026-12-01",
      to: "2026-12-31",
      generated_at: NOW.toISOString(),
      total: 6,
      other_customers: { customers: 0, orders: 0 },
    });
    expect(sum(b.by_status)).toBe(6);
    expect(sum(b.by_service)).toBe(6);
    expect(sum(b.by_zone, "pickup_orders")).toBe(6);
    expect(sum(b.by_zone, "delivery_orders")).toBe(6);
    expect(sum(b.by_customer)).toBe(6);
    expect(b.by_status.find((r: Json) => r.status === "canceled").orders).toBe(1);
    expect(b.by_service.map((r: Json) => r.orders)).toEqual([1, 4, 1]);
  });

  it("BO-17: pickups and deliveries by zone, an order across two zones counted in each, no zone in one row", async () => {
    const b = (await report("2026-12-01", "2026-12-31", management)).json();
    expect(b.by_zone).toEqual([
      {
        zone_id: zoneA,
        name: "Zone Alpha",
        name_ar: "Zone Alpha ar",
        name_en: "Zone Alpha en",
        pickup_orders: 3,
        delivery_orders: 1,
      },
      {
        zone_id: null,
        name: null,
        name_ar: null,
        name_en: null,
        pickup_orders: 2,
        delivery_orders: 3,
      },
      {
        zone_id: zoneB,
        name: "Zone Beta",
        name_ar: "Zone Beta ar",
        name_en: "Zone Beta en",
        pickup_orders: 1,
        delivery_orders: 2,
      },
    ]);
  });

  it("BO-17 R105: two customers of one name stay two rows; a closed account has no name, never the sender's", async () => {
    const b = (await report("2026-12-01", "2026-12-31", management)).json();
    const pair = [first.account!, twin.account!].sort();
    expect(b.by_customer).toEqual([
      { customer_id: ids.companyA, kind: "company", name: "Boutique Test A", orders: 3 },
      { customer_id: pair[0], kind: "person", name: "Nom Pareil", orders: 1 },
      { customer_id: pair[1], kind: "person", name: "Nom Pareil", orders: 1 },
      { customer_id: closed.account, kind: "person", name: null, orders: 1 },
    ]);
  });

  it("BO-17: the customers after the cap are counted together", async () => {
    const who = await staff("accountant");
    const body = await appDb.withActor(
      { accountId: who.id, userId: who.id, role: "accountant" },
      async (tx) => {
        const r = await tx.execute(
          sql`select core.orders_report('2026-12-01'::date, '2026-12-31'::date, 1) as body`,
        );
        return (r.rows[0] as { body: Json }).body;
      },
    );
    expect(body.by_customer).toHaveLength(1);
    expect(body.by_customer[0].customer_id).toBe(ids.companyA);
    expect(body.other_customers).toEqual({ customers: 3, orders: 3 });
    expect(body.total).toBe(6);
  });

  it("BO-17: a period with no order gives zeros and empty lists", async () => {
    const b = (await report("2025-01-01", "2025-01-31", management)).json();
    expect(matchesContract(b), JSON.stringify(b)).toBe(true);
    expect(b).toMatchObject({
      total: 0,
      by_zone: [],
      by_customer: [],
      other_customers: { customers: 0, orders: 0 },
    });
    expect(sum(b.by_status)).toBe(0);
    expect(sum(b.by_service)).toBe(0);
  });

  it("BO-17: a bad period is 400", async () => {
    for (const [from, to, reason] of [
      ["2026-12-02", "2026-12-01", "invalid"],
      ["2026-01-01", "2027-01-02", "tooLong"],
    ] as const) {
      const res = await report(from, to, management);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatchObject({
        code: "VALIDATION_FAILED",
        fields: [{ name: "to", reason }],
      });
    }
  });

  it("DR32: cashier, driver and merchant are refused by the database itself", async () => {
    const cashier = (await staff("cashier")).id;
    const driver = (await staff("driver")).id;
    const actors = [
      { accountId: cashier, userId: cashier, role: "cashier" as const },
      { accountId: driver, userId: driver, role: "driver" as const },
      { accountId: ids.companyA, userId: ids.userA, role: "merchant" as const },
    ];
    for (const actor of actors)
      await expectDbError(
        appDb.withActor(actor, (tx) =>
          tx.execute(sql`select core.orders_report('2026-12-01', '2026-12-31', 100)`),
        ),
        /forbidden/,
      );
  });
});
