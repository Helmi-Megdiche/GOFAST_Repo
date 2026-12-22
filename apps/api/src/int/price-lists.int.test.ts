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
import { addPriceList } from "./price-grid.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// ADM2 (GES-01, BO-13, R206, DR14, DR15, DR17, CC4): the price grids over HTTP, against a real database and Redis: who is priced on which grid
// (quote, order, edit), the approval by someone else than the author, the audit log, and who may read a contract grid. All data is fake.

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
const order = async (who: Who, q0: { id: string; total_millimes: number }, customer?: Who) => {
  const sender = customer ?? who;
  return call("POST", "/v1/orders", {
    who,
    body: {
      quote_id: q0.id,
      accepted_total_millimes: q0.total_millimes,
      ...(customer ? { customer_id: customer.id } : {}),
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
        parcels: [{ weight_g: 1000 }],
        content: "Documents",
        fragile: false,
        packaging: false,
      },
      service: { code: "standard" },
      payment_mode: "cashPickup",
      terms_accepted: true,
    },
  });
};
const offer = async (who?: Who) =>
  (await call("GET", "/v1/services", { who })).body.offers.find((o: Json) => o.code === "standard")
    .from_price_millimes as number;

let merchant: Who;
let other: Who;
let individual: Who;
let contract: string;
let contractGrid: Json;

describe("R206: who is priced on which grid", () => {
  beforeAll(async () => {
    merchant = await person("merchant");
    other = await person("merchant");
    individual = await person("individual");
    contract = await contractFor(merchant);
  });

  it("R206: a contract without a grid prices on the general one; a draft prices nothing", async () => {
    expect(await total(merchant)).toBe(10000);
    await draft(6000, { contract_id: contract });
    expect(await total(merchant)).toBe(10000);
    expect(await offer(merchant)).toBe(10000);
  });

  it("R206: once approved, the merchant gets the grid of its contract; another merchant, an individual and a guest the general one", async () => {
    contractGrid = await grid(7000, { contract_id: contract });
    expect(contractGrid).toMatchObject({
      contract_id: contract,
      company_id: merchant.company,
      company_name: "Boutique Test Grille",
      status: "approved",
      in_force: true,
      created_by: ops.id,
      approved_by: mgmt.id,
      prices: lines(7000),
    });
    // a day that has begun: it starts at the approval, never before (R206, T52)
    expect(contractGrid.valid_from).toBe(contractGrid.approved_at);
    expect(await total(merchant)).toBe(7000);
    expect(await offer(merchant)).toBe(7000);
    for (const who of [other, individual, undefined]) {
      expect(await total(who)).toBe(10000);
      expect(await offer(who)).toBe(10000);
    }
    const zone = await call("POST", "/v1/zone-checks", {
      who: merchant,
      body: { zone_id: ZONES.alpha },
    });
    // the contract grid holds Standard only: the other services are not offered under it
    expect(zone.body.services).toEqual(["standard"]);
  });

  it("R206: the quote and the order agree, for the merchant and for the individual", async () => {
    for (const [who, price] of [
      [merchant, 7000],
      [individual, 10000],
    ] as const) {
      const made = await order(who, await quote(who));
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      expect(made.body.total_millimes).toBe(price);
    }
    // a quote made without the session is on the general grid: the merchant's order refuses it
    expect(refusal(await order(merchant, await quote()))).toEqual([
      422,
      "RULE_REFUSED",
      ["quote_id:quoteChanged"],
    ]);
  });

  it("R206: a phone order is priced for its customer through customer_id", async () => {
    expect(await total(agent)).toBe(10000);
    expect(await total(agent, { customer_id: individual.id })).toBe(10000);
    const made = await quote(agent, { customer_id: merchant.id });
    expect(made.total_millimes).toBe(7000);
    const placed = await order(agent, made, merchant);
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(placed.body.total_millimes).toBe(7000);
    expect(
      refusal(
        await call("POST", "/v1/quotes", {
          who: merchant,
          body: quoteBody({ customer_id: merchant.id }),
        }),
      ),
    ).toEqual([400, "VALIDATION_FAILED", ["customer_id:staffOnly"]]);
    expect(
      (await call("POST", "/v1/quotes", { who: agent, body: quoteBody({ customer_id: ops.id }) }))
        .status,
    ).toBe(404);
  });

  it("R206 BO-04: the staff see the offers of one customer's grid through customer_id, and nobody else may send it", async () => {
    const customer = await person("merchant");
    const its = await contractFor(customer);
    // Scheduled exists on this contract's grid only.
    await grid(7000, {
      contract_id: its,
      prices: [
        ...lines(7000),
        { service: "scheduled", zone_id: null, base_millimes: 6000, packaging_millimes: null },
      ],
    });
    const services = (who?: Who, customerId?: string) =>
      call("GET", `/v1/services${customerId ? `?customer_id=${customerId}` : ""}`, { who });
    const codes = (r: { body: Json }) => (r.body.offers as Json[]).map((o) => o.code);
    for (const who of [agent, ops, admin]) {
      const res = await services(who, customer.id);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(codes(res)).toEqual(["scheduled", "standard"]);
      expect(codes(await services(who))).not.toContain("scheduled");
      expect(codes(await services(who, individual.id))).not.toContain("scheduled");
    }
    for (const who of [customer, individual, mgmt, undefined])
      expect(refusal(await services(who, customer.id))).toEqual([
        400,
        "VALIDATION_FAILED",
        ["customer_id:staffOnly"],
      ]);
    for (const unknown of [randomUUID(), ops.id])
      expect((await services(agent, unknown)).status).toBe(404);
  });

  it("R206: a grid of a later day does not price yet, and in_force names the one that does", async () => {
    const later = await grid(5000, { contract_id: contract, effective_on: "2099-03-01" });
    expect(later).toMatchObject({ valid_from: "2099-02-28T23:00:00.000Z", in_force: false });
    expect(await total(merchant)).toBe(7000);
    const current = await call("GET", `/v1/price-lists?contract_id=${contract}&in_force=true`, {
      who: mgmt,
    });
    expect(current.body.items.map((l: Json) => l.id)).toEqual([contractGrid.id]);
    const all = await call("GET", `/v1/price-lists?contract_id=${contract}&limit=2`, { who: mgmt });
    expect(all.body.items[0].id).toBe(later.id);
    const next = await call(
      "GET",
      `/v1/price-lists?contract_id=${contract}&limit=2&cursor=${all.body.next_cursor}`,
      { who: mgmt },
    );
    expect(next.body.items).toHaveLength(1);
    expect(next.body.next_cursor).toBeNull();
    const drafts = await call("GET", "/v1/price-lists?status=draft&scope=contract", { who: ops });
    expect(drafts.body.items.map((l: Json) => l.status)).toEqual(["draft"]);
    const general = await call("GET", "/v1/price-lists?scope=general", { who: ops });
    // the grid that came with the platform
    expect(general.body.items.at(-1)).toMatchObject({
      version: 1,
      created_by: null,
      approved_by: null,
      in_force: true,
    });
  });

  it("R206: a new contract without a grid goes back to the general grid", async () => {
    const third = await person("merchant");
    await grid(6500, { contract_id: await contractFor(third) });
    expect(await total(third)).toBe(6500);
    await contractFor(third);
    expect(await total(third)).toBe(10000);
  });

  it("GES-01: inside a grid the line of the zone beats the line for every zone, packaging included", async () => {
    const fourth = await person("merchant");
    await grid(0, {
      contract_id: await contractFor(fourth),
      prices: [
        ...lines(9000),
        {
          service: "standard",
          zone_id: ZONES.bravo,
          base_millimes: 8000,
          packaging_millimes: null,
        },
      ],
      fees: {
        distance_millimes: 300,
        weight_included_g: null,
        weight_per_kg_millimes: null,
        fragile_millimes: null,
      },
    });
    expect(await total(fourth)).toBe(8300);
    const res = await call("POST", "/v1/quotes", {
      who: fourth,
      body: quoteBody({ packaging: true }),
    });
    expect(refusal(res)).toEqual([422, "RULE_REFUSED", ["packaging:priceUnavailable"]]);
  });
});

describe("CC4 T54 DR15 DR17: preparing and approving a grid", () => {
  it("CC4 T54: the author, even with the management role, gets 403 SAME_ACTOR and nothing is written; another management account approves", async () => {
    const author = await person("operations");
    const made = await draft(11000, { effective_on: "2099-04-01" }, author);
    await q("update core.accounts set role = 'management' where id = $1", [author.id]);
    expect(refusal(await approve(made.id as string, author))).toEqual([
      403,
      "SAME_ACTOR",
      ["status:preparedBySelf"],
    ]);
    const row = await q(
      `select status, approved_by, valid_from, (select count(*)::int from gestion.audit_events where entity_id = $1::text) as events
         from core.price_lists where id = $1::uuid`,
      [made.id],
    );
    expect(row.rows).toEqual([{ status: "draft", approved_by: null, valid_from: null, events: 1 }]);
    expect((await approve(made.id as string)).status).toBe(200);
    // already approved: the author is still refused as the author, anyone else as notDraft
    expect((await approve(made.id as string, author)).status).toBe(403);
    expect(refusal(await approve(made.id as string))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:notDraft"],
    ]);
  });

  it("CC4 DR15: every role that reads the grids reads who prepared and who approved; the first general grid names nobody", async () => {
    const author = await person("operations");
    const approver = await person("management");
    await q("update core.accounts set full_name = 'Auteur Test' where id = $1", [author.id]);
    await q("update core.accounts set full_name = 'Direction Test' where id = $1", [approver.id]);
    // a later day: it prices nothing, so the other tests keep their general grid
    const made = await draft(8000, { effective_on: "2099-01-01" }, author);
    expect(made).toMatchObject({ created_by_name: "Auteur Test", approved_by_name: null });
    const done = await approve(made.id as string, approver);
    expect(done.body).toMatchObject({
      created_by_name: "Auteur Test",
      approved_by_name: "Direction Test",
    });
    const accountant = await person("accountant");
    for (const who of [mgmt, ops, accountant, admin]) {
      const res = await call("GET", "/v1/price-lists?scope=general&limit=100", { who });
      const items = res.body.items as Json[];
      expect(
        items.find((l) => l.id === made.id),
        who.id,
      ).toMatchObject({ created_by_name: "Auteur Test", approved_by_name: "Direction Test" });
      expect(items.find((l) => l.created_by === null)).toMatchObject({
        created_by_name: null,
        approved_by_name: null,
      });
    }
  });

  it("DR15: admin prepares too; the refusals write nothing", async () => {
    expect((await draft(1, {}, admin)).created_by).toBe(admin.id);
    const count = async () =>
      (await q("select count(*)::int as n from core.price_lists")).rows[0].n as number;
    const before = await count();
    const send = (over: Json) =>
      call("POST", "/v1/price-lists", {
        who: ops,
        body: { effective_on: today(), prices: lines(1), ...over },
      });
    expect(refusal(await send({ prices: [...lines(1), ...lines(2)] }))).toEqual([
      400,
      "VALIDATION_FAILED",
      ["prices.1:duplicate"],
    ]);
    expect((await send({ contract_id: randomUUID() })).status).toBe(404);
    for (const day of ["2020-01-01", "0000-01-01"])
      expect(refusal(await send({ effective_on: day }))).toEqual([
        422,
        "RULE_REFUSED",
        ["effective_on:pastDate"],
      ]);
    expect((await send({ contract_id: `urn:uuid:${randomUUID()}` })).status).toBe(400);
    expect(
      refusal(
        await send({
          prices: [
            ...lines(1),
            {
              service: "standard",
              zone_id: randomUUID(),
              base_millimes: 1,
              packaging_millimes: null,
            },
          ],
        }),
      ),
    ).toEqual([422, "RULE_REFUSED", ["prices.1.zone_id:unknownZone"]]);
    expect(await count()).toBe(before);
    expect(
      (
        await call("POST", "/v1/price-lists", {
          who: mgmt,
          body: { effective_on: today(), prices: lines(1) },
        })
      ).status,
    ).toBe(403);
    expect((await approve(randomUUID())).status).toBe(404);
    expect((await approve(contractGrid.id as string, ops)).status).toBe(403);
  });

  it("GES-01: an ended contract gets no grid and no approval (409 contractEnded)", async () => {
    const who = await person("merchant");
    const old = await contractFor(who);
    const made = await draft(1, { contract_id: old });
    await contractFor(who);
    const ended = [409, "STATE_CONFLICT", ["status:contractEnded"]];
    expect(refusal(await approve(made.id as string))).toEqual(ended);
    const res = await call("POST", "/v1/price-lists", {
      who: ops,
      body: { effective_on: today(), prices: lines(1), contract_id: old },
    });
    expect(refusal(res)).toEqual(ended);
  });

  it("R202 R805: a replay gives the same answer and writes once; the audit log holds the grid before and after", async () => {
    const who = await person("merchant");
    const co = await contractFor(who);
    const first = await grid(4000, { contract_id: co });
    const key = randomUUID();
    const body = { effective_on: today(), prices: lines(4500), contract_id: co };
    const a = await call("POST", "/v1/price-lists", { who: ops, body, key });
    const b = await call("POST", "/v1/price-lists", { who: ops, body, key });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.body).toEqual(a.body);
    const approveKey = randomUUID();
    const url = `/v1/price-lists/${a.body.id}/approve`;
    const c = await call("POST", url, { who: mgmt, key: approveKey });
    const d = await call("POST", url, { who: mgmt, key: approveKey });
    expect([c.status, d.status]).toEqual([200, 200]);
    expect(d.body).toEqual(c.body);
    const events = (
      await q(
        "select action, actor_id, actor_role, entity, details from gestion.audit_events where entity_id = $1 order by at",
        [a.body.id],
      )
    ).rows;
    expect(events).toHaveLength(2);
    const content = (standard: number, version: number) => ({ version, prices: lines(standard) });
    expect(events[0]).toMatchObject({
      action: "priceListPrepared",
      actor_id: ops.id,
      actor_role: "operations",
      entity: "priceList",
      details: {
        scope: "contract",
        contract_id: co,
        version: 2,
        before: null,
        after: content(4500, 2),
      },
    });
    expect(events[1]).toMatchObject({
      action: "priceListApproved",
      actor_id: mgmt.id,
      actor_role: "management",
      details: { before: content(4000, first.version), after: content(4500, 2) },
    });
  });

  it("R206: a contract grid is a commercial secret: the app reads none of it as agent or as another merchant (direct SQL)", async () => {
    const actor = (who: Who, role: Actor["role"], account = who.id): Actor => ({
      accountId: account,
      userId: who.id,
      role,
    });
    const counts = sql`select (select count(*) from core.price_lists where contract_id = ${contract}::uuid)::int as lists,
      (select count(*) from core.prices where price_list_id = ${contractGrid.id}::uuid)::int as rows`;
    for (const who of [
      actor(agent, "agent"),
      actor(other, "merchant", other.company),
      actor(merchant, "merchant", merchant.company),
    ])
      expect((await appDb.withActor(who, (tx) => tx.execute(counts))).rows[0]).toEqual({
        lists: 0,
        rows: 0,
      });
    const seen = await appDb.withActor(actor(mgmt, "management"), (tx) => tx.execute(counts));
    expect((seen.rows[0] as Json).rows).toBeGreaterThan(0);
    const grid_ = sql`select * from core.price_grid_at(${merchant.company}::uuid, null, now())`;
    await expectDbError(
      appDb.withActor(actor(other, "merchant", other.company), (tx) => tx.execute(grid_)),
      /forbidden/,
    );
    await expectDbError(
      appDb.withNoActor((tx) => tx.execute(grid_)),
      /forbidden/,
    );
    await expectDbError(
      appDb.withActor(actor(mgmt, "management"), (tx) =>
        tx.execute(sql`update core.price_lists set status = 'approved'`),
      ),
      /permission denied/,
    );
  });

  it("R206: the owner cannot change or delete a grid or its rows either", async () => {
    for (const text of [
      "update core.price_lists set effective_on = '2030-01-01'",
      "delete from core.price_lists",
      "update core.prices set millimes = 1",
      "delete from core.prices",
      "insert into core.prices (price_list_id, service_code, with_packaging, millimes) select id, 'express', false, 1 from core.price_lists where status = 'approved' limit 1",
    ])
      await expectDbError(q(text), /R206/);
    await expectDbError(q("truncate core.prices"), /R206/);
  });
});

describe("GES-01: approvals at the same time", () => {
  it("GES-01: several drafts of one scope approved together leave one grid in force, the one that prices", async () => {
    const drafts = [await draft(13100), await draft(13200), await draft(13300), await draft(13400)];
    const done = await Promise.all(drafts.map((d) => approve(d.id as string)));
    expect(done.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const now = await call("GET", "/v1/price-lists?scope=general&in_force=true", { who: mgmt });
    expect(now.body.items).toHaveLength(1);
    expect(await total()).toBe(now.body.items[0].prices[0].base_millimes);
  });

  it("GES-01: the same grid approved twice at once gives one 200 and one 409", async () => {
    const made = await draft(13500);
    const both = await Promise.all([approve(made.id as string), approve(made.id as string)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  });
});

describe("RV-22: a cursor that no list gave", () => {
  it("RV-22: 36 dashes in place of the id answer 400, on price lists and contracts", async () => {
    const cursor = Buffer.from(`2026-01-01T00:00:00.000000Z|${"-".repeat(36)}`).toString(
      "base64url",
    );
    for (const url of ["/v1/price-lists", "/v1/contracts"])
      expect(refusal(await call("GET", `${url}?cursor=${cursor}`, { who: mgmt }))).toEqual([
        400,
        "VALIDATION_FAILED",
        ["cursor:invalid"],
      ]);
  });
});

describe("T52 R206: an order keeps its price", () => {
  const edit = (id: string, body: unknown) =>
    call("PATCH", `/v1/orders/${id}`, { who: agent, body });

  it("T52: a new grid moves no order, and an edit of a price input after it uses the grid of the creation day (general and contract)", async () => {
    const buyer = await person("merchant");
    const co = await contractFor(buyer);
    await grid(10000);
    await grid(7000, { contract_id: co });
    const mine = await order(buyer, await quote(buyer));
    const theirs = await order(individual, await quote(individual));
    expect([mine.status, theirs.status]).toEqual([201, 201]);
    await grid(8000, { contract_id: co });
    await grid(12000);
    expect(await total(buyer)).toBe(8000);
    expect(await total(individual)).toBe(12000);
    for (const [made, price] of [
      [mine, 7000],
      [theirs, 10000],
    ] as const) {
      const read = await call("GET", `/v1/orders/${made.body.id}`, { who: agent });
      expect(read.body.total_millimes).toBe(price);
      const shown = await edit(made.body.id as string, {
        accepted_total_millimes: null,
        parcel: { fragile: true },
      });
      expect(shown.status, JSON.stringify(shown.body)).toBe(200);
      expect(shown.body.total_millimes).toBe(price + 1500);
    }
  });

  /** A grid that starts just before the order was made, approved after it: the order was not priced on it. */
  const lateGrid = async (orderId: string, price: number, contractId: string | null = null) => {
    const made = (await q("select created_at from core.orders where id = $1", [orderId])).rows[0];
    await addPriceList(q, [{ service: "standard", millimes: price }], {
      contractId,
      validFrom: new Date((made.created_at as Date).getTime() - 1),
    });
  };
  const fragile = async (orderId: string) => {
    const res = await edit(orderId, {
      accepted_total_millimes: null,
      parcel: { fragile: true },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.total_millimes as number;
  };

  it("R206 T52: an order is re-priced on the grid it was priced on, not the one in force at its creation instant", async () => {
    await grid(10000);
    const made = await order(individual, await quote(individual));
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    await lateGrid(made.body.id as string, 19000);
    expect(await fragile(made.body.id as string)).toBe(11500);
  });

  it("R206 T52: the same for a contract grid, its contract replaced since", async () => {
    const buyer = await person("merchant");
    const co = await contractFor(buyer);
    await grid(7000, { contract_id: co });
    const made = await order(buyer, await quote(buyer));
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    await lateGrid(made.body.id as string, 6000, co);
    await grid(5000, { contract_id: await contractFor(buyer) });
    expect(await total(buyer)).toBe(5000);
    expect(await fragile(made.body.id as string)).toBe(8500);
  });

  it("R206: the order's grid is read by the staff who may edit it only (direct SQL)", async () => {
    const made = await order(individual, await quote(individual));
    // and nobody moves an order to another grid, not even the owner
    await expect(
      q("update core.orders set price_list_id = null where id = $1", [made.body.id]),
    ).rejects.toThrow(/never change/);
    const read = sql`select * from core.price_grid_of_order(${made.body.id}::uuid, null)`;
    for (const role of ["agent", "operations", "logistics", "admin"] as const) {
      const rows = await appDb.withActor({ userId: ops.id, accountId: ops.id, role }, (tx) =>
        tx.execute(read),
      );
      expect(rows.rows.length).toBeGreaterThan(0);
    }
    for (const role of ["individual", "merchant", "management", "accountant", "driver"] as const)
      await expectDbError(
        appDb.withActor({ userId: ops.id, accountId: ops.id, role }, (tx) => tx.execute(read)),
        /forbidden/,
      );
  });
});
