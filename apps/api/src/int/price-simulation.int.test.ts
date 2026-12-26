/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import type { Actor } from "../http/session.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// XB5 (BO-14, R204, R206, DR02, DR03): the price simulation over HTTP, against a real database and Redis. The past orders are real ones made
// through the API, so the prices of the simulation are compared with what the API charged and charges. All data is fake.

const ORIGIN = "https://gofast.example";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;
const ZONES = { alpha: randomUUID(), bravo: randomUUID() };
const PIN = { from: { x: 10.05, y: 36.05 }, to: { x: 10.15, y: 36.05 } };

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10, 36)}, true),
       ($2, 'Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1, 36)}, true)`,
    [ZONES.alpha, ZONES.bravo],
  );
  await q("update core.pricing_settings set fragile_fee_millimes = 1500");
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions(deps),
    merchantsOptions(deps),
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
let ipSeq = 0;
const call = async (
  method: "GET" | "POST" | "PATCH",
  url: string,
  opts: { body?: unknown; who?: Who; key?: string } = {},
): Promise<{ status: number; body: Json }> => {
  const res = await app.inject({
    method,
    url,
    remoteAddress: `10.83.0.${(ipSeq += 1) % 250}`,
    payload: opts.body as object | undefined,
    headers: {
      ...(opts.who ? { cookie: `session=${opts.who.cookie}`, origin: ORIGIN } : {}),
      ...(method === "POST" ? { "idempotency-key": opts.key ?? randomUUID() } : {}),
    },
  });
  return { status: res.statusCode, body: res.json() as Json };
};
const refusal = (r: { status: number; body: Json }) => [
  r.status,
  r.body.error?.code,
  (r.body.error?.fields ?? []).map((f: Json) => `${f.name}:${f.reason}`),
];

let phoneSeq = 0;
type Who = { id: string; cookie: string; phone: string; company?: string };
async function person(role: string): Promise<Who> {
  const customer = role === "individual" || role === "merchant";
  phoneSeq += 1;
  const phone = `+2162277${String(1000 + phoneSeq)}`;
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ($1, $2, 'Test Grille', $3, ${customer ? "now()" : "null"}) returning id`,
      [role === "merchant" ? "merchant" : customer ? "customer" : "staff", role, phone],
    )
  ).rows[0].id as string;
  let company: string | undefined;
  if (role === "merchant") {
    company = (
      await q(
        "insert into core.companies (legal_name) values ('Boutique Test Grille') returning id",
      )
    ).rows[0].id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [company, id],
    );
  }
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  return {
    id,
    phone,
    company,
    cookie: await new SessionStore(redis).create(id, !customer, validFrom),
  };
}

let ops: Who;
let admin: Who;
let mgmt: Who;
let agent: Who;
beforeAll(async () => {
  ops = await person("operations");
  admin = await person("admin");
  mgmt = await person("management");
  agent = await person("agent");
});

const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Tunis" });
const lines = (standard: number) => [
  { service: "standard", zone_id: null, base_millimes: standard, packaging_millimes: 2000 },
];
const draft = async (standard: number, over: Json = {}, who = ops) => {
  const res = await call("POST", "/v1/price-lists", {
    who,
    body: { effective_on: today(), prices: lines(standard), ...over },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
};
const approve = async (id: string, who = mgmt) =>
  call("POST", `/v1/price-lists/${id}/approve`, { who });
/** Prepared by operations and approved by management. */
const grid = async (standard: number, over: Json = {}) => {
  const made = await draft(standard, over);
  const res = await approve(made.id as string);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const contractFor = async (who: Who) => {
  const made = await call("POST", "/v1/contracts", {
    who: ops,
    body: {
      company_id: who.company,
      credit_limit_millimes: 5_000_000,
      payment_terms_days: 30,
      cod_cycle: "weekly",
    },
  });
  expect(made.status).toBe(201);
  expect((await call("POST", `/v1/contracts/${made.body.id}/approve`, { who: ops })).status).toBe(
    200,
  );
  return made.body.id as string;
};

const quoteBody = (over: Json = {}) => ({
  service: "standard",
  parcel_type: "small",
  parcels: [{ weight_g: 1000 }],
  departure: { text: "12 Rue Test Grille", pin: PIN.from },
  arrival: { text: "34 Avenue Test Grille", pin: PIN.to },
  ...over,
});
const quote = async (who?: Who, over: Json = {}) => {
  const res = await call("POST", "/v1/quotes", { who, body: quoteBody(over) });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; total_millimes: number };
};
const total = async (who?: Who, over: Json = {}) => (await quote(who, over)).total_millimes;
const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const order = async (who: Who, over: Json = {}) => {
  const q0 = await quote(who, over);
  const sender = who;
  const made = await call("POST", "/v1/orders", {
    who,
    body: {
      quote_id: q0.id,
      accepted_total_millimes: q0.total_millimes,
      sender: {
        name: "Expediteur Test Grille",
        phone: sender.phone,
        address: { text: "12 Rue Test Grille", pin: PIN.from },
        slot: { start_at: hours(24), end_at: hours(26) },
      },
      recipient: {
        name: "Destinataire Test Grille",
        phone: "+21620777001",
        address: { text: "34 Avenue Test Grille", pin: PIN.to },
        instructions: "",
        sms_locale: "fr",
      },
      parcel: {
        type: "small",
        parcels: over.parcels ?? [{ weight_g: 1000 }],
        content: "Documents",
        fragile: over.fragile ?? false,
        packaging: over.packaging ?? false,
      },
      service: { code: "standard" },
      payment_mode: "cashPickup",
      terms_accepted: true,
    },
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body as { id: string; tracking_number: string; total_millimes: number };
};

const simulate = (body: Json, who = ops) => call("POST", "/v1/price-simulations", { who, body });
const ok = (r: { status: number; body: Json }) => {
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
const item = (sim: Json, id: string) => sim.items.find((i: Json) => i.id === id) as Json;
/** Every row that a price, an order, an invoice or a grid could write. */
const TABLES = [
  "core.orders",
  "core.parcels",
  "core.quotes",
  "core.price_lists",
  "core.prices",
  "core.pricing_settings",
  "core.promo_codes",
  "core.outbox",
  "gestion.invoices",
  "gestion.invoice_lines",
  "gestion.audit_events",
];
const snapshot = async () => {
  const out: Record<string, unknown> = {};
  // #679: one connection, so one query at a time.
  for (const t of TABLES)
    out[t] = (
      await q(
        `select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as h from ${t} x`,
      )
    ).rows[0].h;
  return out;
};

/** Takes an order out of every simulation, as a cancel does. */
const cancel = async (id: string) => {
  await q("set session_replication_role = replica");
  await q(
    "update core.orders set status = 'canceled', canceled_at = now(), cancel_fee = 'none' where id = $1",
    [id],
  );
  await q("set session_replication_role = origin");
};

let individual: Who;
let merchant: Who;
let contract: string;
let plain: Awaited<ReturnType<typeof order>>;
let rich: Awaited<ReturnType<typeof order>>;
let own: Awaited<ReturnType<typeof order>>;

describe("BO-14: a price grid tried on past orders", () => {
  beforeAll(async () => {
    individual = await person("individual");
    merchant = await person("merchant");
    contract = await contractFor(merchant);
    const code = ok({
      ...(await call("POST", "/v1/promo-codes", {
        who: ops,
        body: {
          code: "SIMU-10",
          kind: "percent",
          percent: 10,
          max_discount_millimes: 50_000,
          starts_on: today(),
          ends_on: "2099-12-31",
          max_uses: 10,
          max_uses_per_customer: 10,
        },
      })),
      status: 200,
    });
    ok(await call("POST", `/v1/promo-codes/${code.id}/approve`, { who: mgmt }));
    // One held surcharge, then switched off: the past order keeps it (R205).
    await q(
      "update core.pricing_settings set rain_active = true, rain_surcharge_millimes = 1300, rain_ceiling_millimes = 5000",
    );
    rich = await order(individual, {
      parcels: [{ weight_g: 7200 }, { weight_g: 1000 }],
      fragile: true,
      packaging: true,
      promo_code: "SIMU-10",
    });
    await q("update core.pricing_settings set rain_active = false");
    plain = await order(individual);
    await grid(7000, { contract_id: contract });
    own = await order(merchant);
  });

  it("R204: on the grid in force, each past order costs what it was charged, with its weights, options, surcharge and promo code", async () => {
    const list = (await call("GET", "/v1/price-lists?scope=general&in_force=true", { who: ops }))
      .body.items[0];
    const sim = ok(await simulate({ prices: list.prices, fees: list.fees }));
    expect(sim).toMatchObject({
      orders: 2,
      raised: 0,
      lowered: 0,
      unchanged: 2,
      difference_millimes: 0,
      not_offered: { orders: 0, current_millimes: 0 },
      left_out: 0,
      to: today(),
    });
    expect(sim.current_millimes).toBe(plain.total_millimes + rich.total_millimes);
    for (const o of [plain, rich])
      expect(item(sim, o.id)).toMatchObject({
        tracking_number: o.tracking_number,
        current_millimes: o.total_millimes,
        simulated_millimes: o.total_millimes,
      });
    expect(Date.parse(sim.to) - Date.parse(sim.from)).toBe(29 * 86_400_000);
  });

  it("R206: the contract grid is tried on the orders of its company, and the general one leaves them out", async () => {
    const sim = ok(await simulate({ contract_id: contract, prices: lines(6000) }));
    expect(sim.items.map((i: Json) => i.id)).toEqual([own.id]);
    expect(sim).toMatchObject({
      orders: 1,
      lowered: 1,
      current_millimes: own.total_millimes,
      difference_millimes: -1000,
    });
    const general = ok(await simulate({ prices: lines(12000) }));
    expect(item(general, own.id)).toBeUndefined();
  });

  it("R206: a company whose contract has no grid pays the general one: it is in the general simulation, and its first grid is compared with it", async () => {
    const bare = await person("merchant");
    const itsContract = await contractFor(bare);
    const made = await order(bare);
    const general = ok(await simulate({ prices: lines(12000) }));
    expect(item(general, made.id)).toMatchObject({ current_millimes: made.total_millimes });
    const first = ok(await simulate({ contract_id: itsContract, prices: lines(6000) }));
    expect(first).toMatchObject({
      orders: 1,
      left_out: 0,
      current_millimes: made.total_millimes,
      difference_millimes: -4000,
    });
    await cancel(made.id);
  });

  it("an order whose weight no quote accepts is left out, the others are compared", async () => {
    const heavy = await order(individual);
    await q("set session_replication_role = replica");
    await q("update core.parcels set weight_declared_g = 2000000 where order_id = $1", [heavy.id]);
    await q("set session_replication_role = origin");
    const sim = ok(await simulate({ prices: lines(12000) }));
    expect(sim).toMatchObject({ orders: 2, left_out: 1 });
    await cancel(heavy.id);
  });

  it("BO-14 R202: nothing is written, not even an audit row", async () => {
    const before = await snapshot();
    ok(await simulate({ prices: lines(99000) }));
    ok(await simulate({ contract_id: contract, prices: lines(99000) }, mgmt));
    expect(await snapshot()).toEqual(before);
  });

  it("DR02 DR03: management gets the same figures without the orders; the other roles get 403", async () => {
    const mine = ok(await simulate({ prices: lines(12000) }));
    const theirs = ok(await simulate({ prices: lines(12000) }, mgmt));
    expect(theirs).toEqual({ ...mine, items: null });
    expect(mine.items).toHaveLength(2);
    expect((await simulate({ prices: lines(12000) }, admin)).body).toEqual(mine);
    for (const role of ["accountant", "logistics", "customer_service", "cashier", "hr"])
      expect((await simulate({ prices: lines(1) }, await person(role))).status, role).toBe(403);
    for (const who of [agent, merchant, individual])
      expect((await simulate({ prices: lines(1) }, who)).status).toBe(403);
    // the definer checks the stored role itself
    await expectDbError(
      appDb.withActor({ userId: agent.id, role: "agent", accountId: agent.id } as Actor, (tx) =>
        tx.execute(
          sql`select * from core.orders_to_simulate(current_date, current_date, null, '{}')`,
        ),
      ),
      /forbidden/,
    );
    const seen = await appDb.withActor(
      { userId: mgmt.id, role: "management", accountId: mgmt.id } as Actor,
      (tx) =>
        tx.execute(
          sql`select id, tracking_number from core.orders_to_simulate(current_date - 1, current_date + 1, null, '{}')`,
        ),
    );
    expect(seen.rows.length).toBeGreaterThan(0);
    for (const row of seen.rows) expect(row).toEqual({ id: null, tracking_number: null });
  });

  it("an order of a service or an option the grid does not sell is counted apart, first in the list", async () => {
    const noPackaging = [{ ...lines(11000)[0], packaging_millimes: null }];
    const sim = ok(await simulate({ prices: noPackaging }));
    expect(sim).toMatchObject({
      orders: 1,
      difference_millimes: 1000,
      not_offered: { orders: 1, current_millimes: rich.total_millimes },
    });
    expect(sim.items[0]).toMatchObject({
      id: rich.id,
      simulated_millimes: null,
      difference_millimes: null,
    });
    const other = ok(
      await simulate({
        prices: [{ service: "express", zone_id: null, base_millimes: 1, packaging_millimes: null }],
      }),
    );
    expect(other).toMatchObject({ orders: 0, services: [], not_offered: { orders: 2 } });
  });

  it("a canceled order, one older than 30 days and one that cannot be priced are not compared", async () => {
    const [canceled, old, broken] = [
      await order(individual),
      await order(individual),
      await order(individual),
    ];
    await q("set session_replication_role = replica");
    await q(
      "update core.orders set status = 'canceled', canceled_at = now(), cancel_fee = 'none' where id = $1",
      [canceled.id],
    );
    await q("update core.orders set created_at = now() - interval '31 days' where id = $1", [
      old.id,
    ]);
    await q("update core.orders set arrival_zone_id = null, quote_id = null where id = $1", [
      broken.id,
    ]);
    await q("set session_replication_role = origin");
    const sim = ok(await simulate({ prices: lines(12000) }));
    expect(sim.orders).toBe(2);
    expect(sim.left_out).toBe(1);
    await q(
      "update core.orders set status = 'canceled', canceled_at = now(), cancel_fee = 'none' where id = $1",
      [broken.id],
    );
  });

  it("refuses what the preparation of the grid refuses", async () => {
    expect(refusal(await simulate({ prices: [...lines(1), ...lines(2)] }))).toEqual([
      400,
      "VALIDATION_FAILED",
      ["prices.1:duplicate"],
    ]);
    expect(
      refusal(await simulate({ prices: [{ ...lines(1)[0], zone_id: randomUUID() }] })),
    ).toEqual([422, "RULE_REFUSED", ["prices.0.zone_id:unknownZone"]]);
    expect((await simulate({ contract_id: randomUUID(), prices: lines(1) })).status).toBe(404);
    const gone = await person("merchant");
    const ended = await contractFor(gone);
    await q("set session_replication_role = replica");
    await q("update core.contracts set status = 'ended', ended_at = now() where id = $1", [ended]);
    await q("set session_replication_role = origin");
    expect(refusal(await simulate({ contract_id: ended, prices: lines(1) }))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:contractEnded"],
    ]);
  });

  // Last: it applies the grid for good.
  it("R204 R206: once the simulated grid is approved, the same inputs are quoted at the simulated price, the line of the zone first", async () => {
    const body = {
      prices: [
        ...lines(12000),
        // Bravo is the arrival zone: its line beats the other as a whole.
        { ...lines(13500)[0], zone_id: ZONES.bravo.toUpperCase(), packaging_millimes: 2700 },
      ],
      fees: {
        distance_millimes: 900,
        weight_included_g: 3000,
        weight_per_kg_millimes: 450,
        fragile_millimes: 1800,
      },
    };
    const sim = ok(await simulate(body));
    expect(sim.raised).toBe(2);
    const made = await call("POST", "/v1/price-lists", {
      who: ops,
      body: { effective_on: today(), ...body },
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    ok(await approve(made.body.id as string));
    expect(await total(individual)).toBe(item(sim, plain.id).simulated_millimes);
    await q("update core.pricing_settings set rain_active = true");
    expect(
      await total(individual, {
        parcels: [{ weight_g: 7200 }, { weight_g: 1000 }],
        fragile: true,
        packaging: true,
        promo_code: "SIMU-10",
      }),
    ).toBe(item(sim, rich.id).simulated_millimes);
  });
});
