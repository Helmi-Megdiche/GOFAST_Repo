/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { customersOptions } from "../customers/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { account } from "./cash-seed.ts";
import { codMerchant, monthlyInvoice, type CodMerchant } from "./cod-seed.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// BOR7 (BO-10, DR12, DR13): the customers as the back-office reads and writes them, against a real database and Redis. Fake data.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const PASSWORD = "correct horse battery";
const READERS = [
  "management",
  "operations",
  "agent",
  "customer_service",
  "accountant",
  "admin",
] as const;
const FINANCE = ["management", "operations", "accountant", "admin"] as const;
const WRITERS = ["agent", "operations", "admin"] as const;

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const cookies: Record<string, string> = {};
const ids: Record<string, string> = {};
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows[0] as Record<string, any>;

const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;

async function signIn(id: string, staff: boolean): Promise<string> {
  const v = await one(
    "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
    [id],
  );
  return new SessionStore(redis).create(id, staff, v.v as string);
}

/** A signed-in private customer or member of a company. */
const customerCookie = async (role: string) =>
  signIn(
    role === "merchant" ? (await codMerchant(testDb)).member : await account(testDb, role),
    false,
  );

/** A driver signed in on an enrolled phone. */
async function driverCookie(): Promise<string> {
  const id = await account(testDb, "driver");
  const device = await one(
    "insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id",
    [id, randomUUID().replace(/-/g, "").padEnd(43, "A")],
  );
  const v = await one(
    "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
    [id],
  );
  return new SessionStore(redis).create(id, true, v.v as string, {
    deviceId: device.id as string,
    bearer: false,
  });
}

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
    [randomUUID(), randomUUID()],
  );
  const deps = { db: appDb, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions(deps),
    customersOptions(deps),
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
  for (const role of [...READERS, "logistics", "cashier"]) {
    ids[role] = await account(testDb, role);
    cookies[role] = await signIn(ids[role]!, true);
  }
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
const call = (method: "GET" | "POST" | "PATCH", url: string, cookie?: string, body?: unknown) =>
  app.inject({
    method,
    url,
    remoteAddress: `10.71.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`,
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      origin: ORIGIN,
      ...(cookie ? { cookie: `session=${cookie}` } : {}),
      ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}),
    },
  });
const get = (url: string, role = "operations") => call("GET", url, cookies[role]);
const post = (body: unknown, role = "operations") =>
  call("POST", "/v1/customer-records", cookies[role], body);
const patch = (id: string, body: unknown, role = "operations") =>
  call("PATCH", `/v1/customer-records/${id}`, cookies[role], body);
const problem = (r: { statusCode: number; json: () => any }) => [
  r.statusCode,
  r.json().error?.fields?.map((f: Json) => `${f.name}:${f.reason}`),
];

let phoneSeq = 0;
const nextPhone = () => `+216235${String(10000 + ++phoneSeq)}`;
const privateBody = (over: Json = {}) => ({
  kind: "individual",
  name: "Cliente Fictive",
  phone: nextPhone(),
  ...over,
});
const merchantBody = (over: Json = {}) => ({
  kind: "merchant",
  name: "Societe Fictive",
  contact_name: "Gerant Fictif",
  phone: nextPhone(),
  ...over,
});
const created = async (body: Json) => {
  const r = await post(body);
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as Json;
};
const record = async (id: string, role = "operations") => {
  const r = await get(`/v1/customer-records/${id}`, role);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as Json;
};
const page = async (query: string, role = "operations") => {
  const r = await get(`/v1/customer-records?${query}`, role);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as Json;
};
const find = async (query: string, role = "operations") =>
  ((await page(`${query}&limit=100`, role)).items as Json[]).map((i) => i.id);
const counted = async () =>
  one(
    `select (select count(*) from core.accounts)::int as a, (select count(*) from core.companies)::int as c,
            (select count(*) from core.company_members)::int as m, (select count(*) from gestion.audit_events)::int as e`,
  );
const audits = async (id: string) =>
  (
    await q(
      "select actor_id, actor_role, action, entity, entity_id, details from gestion.audit_events where entity_id = $1 order by at, ctid",
      [id],
    )
  ).rows as Json[];

let orderSeq = 0;
/** An order of a record, as the database holds it. */
async function order(
  owner: { company?: string; account?: string },
  o: { status?: string; total?: number; mode?: string; daysAgo?: number } = {},
): Promise<string> {
  orderSeq += 1;
  const column = owner.company ? "owner_company_id" : "owner_account_id";
  const id = owner.company ?? owner.account!;
  const address = (
    await one(
      `insert into core.addresses (${column}, line, archived_at) values ($1, 'Rue Commande', now()) returning id`,
      [id],
    )
  ).id;
  const recipient = (
    await one(
      `insert into core.recipients (${column}, name, phone_e164, address_id, archived_at) values ($1, 'Destinataire', '+21620000066', $2, now()) returning id`,
      [id, address],
    )
  ).id;
  return (
    await one(
      `insert into core.orders (tracking_number, ${column}, service, payment_mode, freight_payer, total_millimes, pickup_address_id,
                                recipient_id, status, created_at, sender_name, sender_phone, pickup_slot_start, pickup_slot_end)
       values ($1, $2, 'standard', $3, 'sender', $4, $5, $6, $7, now() - make_interval(days => $8), 'Expediteur', '+21620000067', now(), now() + interval '2 hours') returning id`,
      [
        `FG-R${String(orderSeq).padStart(3, "0")}-0000`,
        id,
        o.mode ?? (owner.company ? "account" : "cashPickup"),
        o.total ?? 1000,
        address,
        recipient,
        o.status ?? "received",
        o.daysAgo ?? 0,
      ],
    )
  ).id as string;
}
/** A company with an approved contract of this limit and one open order on account of `spent`. */
async function debtor(name: string, limit: number, spent: number): Promise<CodMerchant> {
  const m = await codMerchant(testDb, { name });
  await q("update core.contracts set status = 'ended', ended_at = now() where company_id = $1", [
    m.company,
  ]);
  const id = (
    await one(
      "insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, created_by) values ($1, $2, 30, 'weekly', $3) returning id",
      [m.company, limit, m.member],
    )
  ).id;
  await q(
    "update core.contracts set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
    [id, m.member],
  );
  if (spent > 0) await order({ company: m.company }, { total: spent });
  return m;
}
/** A private customer who owes a return fee (R605). */
async function returnDebtor(name: string, amount: number): Promise<string> {
  const id = (await created(privateBody({ name }))).id as string;
  const o = await order({ account: id }, { status: "returned", total: 500 });
  const parcel = (
    await one(
      `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position) values ($1, 'small', 800, 'codeOrPhotoWithPosition', 1) returning id`,
      [o],
    )
  ).id;
  await q(
    "insert into core.return_charges (parcel_id, order_id, account_id, amount_millimes) values ($1, $2, $3, $4)",
    [parcel, o, id, amount],
  );
  return id;
}

describe("BOR7 createCustomerRecord", () => {
  it("BO-10 DR13 PRO-01: a private customer is an account with no password and an unverified phone", async () => {
    const body = privateBody({ name: "  Amal Fictive ", email: "amal@example.test", locale: "ar" });
    const r = await created(body);
    expect(r).toMatchObject({
      kind: "individual",
      name: "Amal Fictive",
      status: "active",
      phone: body.phone,
      phone_verified: false,
      email: "amal@example.test",
      contact_locked: false,
      email_locked: false,
      tax_number: null,
      orders_30d: 0,
      returned_30d: 0,
      revenue_30d_millimes: 0,
      contacts: [],
      addresses: [],
      finance: {
        has_contract: false,
        contract_to_approve: false,
        outstanding_millimes: 0,
        credit_limit_millimes: null,
        credit_state: "ok",
      },
    });
    expect(
      await one(
        "select kind, role, status, password_hash, google_sub, phone_verified_at, locale from core.accounts where id = $1",
        [r.id],
      ),
    ).toEqual({
      kind: "customer",
      role: "individual",
      status: "active",
      password_hash: null,
      google_sub: null,
      phone_verified_at: null,
      locale: "ar",
    });
    // nothing is sent to the person
    expect(
      (
        await one("select count(*)::int as n from core.outbox where payload ->> 'phone' = $1", [
          body.phone,
        ])
      ).n,
    ).toBe(0);
  });

  it("BO-10 DR13: a merchant is the company and its first person, who is admin; French when no language", async () => {
    const body = merchantBody({ tax_number: " 1234567A " });
    const r = await created(body);
    expect(r).toMatchObject({
      kind: "merchant",
      name: "Societe Fictive",
      tax_number: "1234567A",
      phone: body.phone,
      phone_verified: false,
      email: null,
      finance: {
        has_contract: false,
        outstanding_millimes: 0,
        credit_limit_millimes: null,
        credit_state: "ok",
      },
    });
    expect(r.contacts).toEqual([
      {
        account_id: expect.any(String),
        name: "Gerant Fictif",
        phone: body.phone,
        email: null,
        role: "admin",
        offers: { agreed: false, changed_at: null, source: null },
      },
    ]);
    expect(
      await one("select kind, role, locale, password_hash from core.accounts where id = $1", [
        r.contacts[0].account_id,
      ]),
    ).toEqual({
      kind: "merchant",
      role: "merchant",
      locale: "fr",
      password_hash: null,
    });
  });

  it("BO-10 DR13: contact_name is required for a merchant; it and tax_number are refused for a private customer; blanks are refused", async () => {
    const before = await counted();
    const noContact: Json = merchantBody();
    delete noContact.contact_name;
    expect(problem(await post(noContact))).toEqual([400, ["contact_name:required"]]);
    expect(problem(await post(privateBody({ contact_name: "X" })))).toEqual([
      400,
      ["contact_name:invalid"],
    ]);
    expect(problem(await post(privateBody({ tax_number: "1" })))).toEqual([
      400,
      ["tax_number:invalid"],
    ]);
    expect(problem(await post(privateBody({ name: "   " })))).toEqual([400, ["name:minLength"]]);
    expect(problem(await post(merchantBody({ tax_number: "  " })))).toEqual([
      400,
      ["tax_number:pattern"],
    ]);
    expect(problem(await post(merchantBody({ contact_name: "a\u0000" })))).toEqual([
      400,
      ["contact_name:invalid"],
    ]);
    expect((await post(privateBody({ phone: "20123456" }))).statusCode).toBe(400);
    expect(await counted()).toEqual(before);
  });

  it.each(["individual", "merchant"])(
    "BO-10 R101: a taken phone or e-mail is 422 and nothing is written (%s)",
    async (kind) => {
      const make = kind === "merchant" ? merchantBody : privateBody;
      const taken = make({ email: `pris-${kind}@example.test` }) as Json;
      await created(taken);
      const before = await counted();
      expect(problem(await post(make({ phone: taken.phone })))).toEqual([
        422,
        ["phone:phoneTaken"],
      ]);
      expect(problem(await post(make({ email: `PRIS-${kind}@example.test` })))).toEqual([
        422,
        ["email:emailTaken"],
      ]);
      expect(problem(await post(taken))).toEqual([422, [expect.stringMatching(/Taken$/)]]);
      expect(await counted()).toEqual(before);
    },
  );
});

describe("BOR7 rights", () => {
  it("BO-10 DR12: management, operations, agent, customer_service, accountant and admin read; logistics, cashier, individual, merchant, driver and no session do not", async () => {
    const id = (await created(merchantBody())).id;
    const urls = ["/v1/customer-records", `/v1/customer-records/${id}`];
    for (const url of urls) {
      for (const role of READERS)
        expect((await get(url, role)).statusCode, `${role} ${url}`).toBe(200);
      for (const role of ["logistics", "cashier"])
        expect((await get(url, role)).statusCode, `${role} ${url}`).toBe(403);
      for (const role of ["individual", "merchant"])
        expect(
          (await call("GET", url, await customerCookie(role))).statusCode,
          `${role} ${url}`,
        ).toBe(403);
      expect((await call("GET", url, await driverCookie())).statusCode, `driver ${url}`).toBe(403);
      expect((await call("GET", url)).statusCode, url).toBe(401);
    }
  });

  it("BO-10 DR13: agent, operations and admin create and change; management, accountant, customer_service, logistics, cashier, individual, merchant and no session do not", async () => {
    for (const role of WRITERS) {
      const r = await post(privateBody(), role);
      expect(r.statusCode, role).toBe(201);
      expect((await patch(r.json().id, { name: `Par ${role}` }, role)).statusCode, role).toBe(200);
    }
    const id = (await created(privateBody())).id;
    const customers = [await customerCookie("individual"), await customerCookie("merchant")];
    const before = await counted();
    for (const role of ["management", "accountant", "customer_service", "logistics", "cashier"]) {
      expect((await post(privateBody(), role)).statusCode, role).toBe(403);
      expect((await patch(id, { name: "Non" }, role)).statusCode, role).toBe(403);
    }
    for (const cookie of customers) {
      expect((await call("POST", "/v1/customer-records", cookie, privateBody())).statusCode).toBe(
        403,
      );
      expect(
        (await call("PATCH", `/v1/customer-records/${id}`, cookie, { name: "Non" })).statusCode,
      ).toBe(403);
    }
    expect((await call("POST", "/v1/customer-records", undefined, privateBody())).statusCode).toBe(
      401,
    );
    expect((await record(id)).name).toBe("Cliente Fictive");
    expect((await counted()).c).toBe(before.c);
  });

  it("BO-10 DR12 RV-19 RV-23: direct SQL as fastgo_app by a merchant reads nothing; a staff role the database does not store writes nothing", async () => {
    const m = await codMerchant(testDb);
    const asMerchant = { userId: m.member, accountId: m.company, role: "merchant" as const };
    await appDb.withActor(asMerchant, async (tx) => {
      const rows = await tx.execute(
        sql`select * from core.customer_records(null, null, null, null, null, null, null, 100, now(), 80)`,
      );
      expect(rows.rows).toEqual([]);
      expect(
        (await tx.execute(sql`select * from core.customer_record_counts(now())`)).rows,
      ).toEqual([]);
      expect(
        (await tx.execute(sql`select * from core.customer_person(${m.company}::uuid)`)).rows,
      ).toEqual([]);
    });
    const spoofed = { userId: m.member, accountId: m.member, role: "agent" as const };
    const before = await counted();
    await expectDbError(
      appDb.withActor(spoofed, (tx) =>
        tx.execute(
          sql`select core.create_customer('individual', 'X', null, '+21623999999', null, null, 'fr', now())`,
        ),
      ),
      /forbidden/,
    );
    await expectDbError(
      appDb.withActor(spoofed, (tx) =>
        tx.execute(
          sql`select core.update_customer(${m.company}::uuid, true, 'X', false, null, false, null, false, null, false, null, now())`,
        ),
      ),
      /forbidden/,
    );
    const staff = { userId: ids.agent!, accountId: ids.agent!, role: "agent" as const };
    for (const text of [
      sql`select core.create_customer('individual', null, null, '+21623999998', null, null, 'fr', now())`,
      sql`select core.create_customer('merchant', 'X', null, '+21623999998', null, null, 'fr', now())`,
      sql`select core.create_customer(null, 'X', null, '+21623999998', null, null, 'fr', now())`,
      sql`select core.update_customer(${m.company}::uuid, null, 'X', false, null, false, null, false, null, false, null, now())`,
      sql`select core.update_customer(${m.company}::uuid, true, null, false, null, false, null, false, null, false, null, now())`,
      sql`select * from core.customer_records(null, null, null, null, null, null, null, null, now(), 80)`,
    ])
      await expectDbError(
        appDb.withActor(staff, (tx) => tx.execute(text)),
        /required/,
      );
    expect(await counted()).toEqual(before);
  });
});

describe("BOR7 finance and the figures", () => {
  it("BO-10 DR02 DR14: finance, revenue and counts are null for agent and customer_service, in the database too", async () => {
    const m = await debtor("Finance Cachee", 10_000, 4_000);
    for (const role of ["agent", "customer_service"]) {
      const r = await record(m.company, role);
      expect([r.finance, r.revenue_30d_millimes, r.orders_30d], role).toEqual([null, null, 1]);
      const list = await page("q=Finance%20Cachee", role);
      expect([list.items[0].finance, list.counts], role).toEqual([null, null]);
      for (const view of ["overdue", "to_approve"])
        expect(
          problem(await get(`/v1/customer-records?view=${view}`, role))[0],
          `${role} ${view}`,
        ).toBe(403);
      const actor = { userId: ids[role]!, accountId: ids[role]!, role: role as "agent" };
      await appDb.withActor(actor, async (tx) => {
        const row = (
          await tx.execute(
            sql`select revenue_30d_millimes, has_contract, contract_to_approve, outstanding_millimes, credit_limit_millimes, credit_state
                  from core.customer_records(${m.company}::uuid, null, null, null, null, null, null, 1, now(), 80)`,
          )
        ).rows[0];
        expect(Object.values(row!), role).toEqual([null, null, null, null, null, null]);
        expect(
          (await tx.execute(sql`select * from core.customer_record_counts(now())`)).rows,
          role,
        ).toEqual([]);
      });
    }
    for (const role of FINANCE) {
      const r = await record(m.company, role);
      expect([r.finance.outstanding_millimes, r.revenue_30d_millimes], role).toEqual([4000, 4000]);
      expect((await page("q=Finance%20Cachee", role)).counts, role).toEqual({
        overdue: expect.any(Number),
        to_approve: expect.any(Number),
      });
    }
  });

  it("BO-10 R211: credit_state is ok under 80 %, near_limit from 80 %, limit_reached at the limit, overdue first", async () => {
    const cases = [
      ["Plafond 79", 7_999, "ok"],
      ["Plafond 80", 8_000, "near_limit"],
      ["Plafond 99", 9_999, "near_limit"],
      ["Plafond 100", 10_000, "limit_reached"],
      ["Plafond 120", 12_000, "limit_reached"],
    ] as const;
    for (const [name, spent, state] of cases) {
      const m = await debtor(name, 10_000, spent);
      expect((await record(m.company)).finance, name).toEqual({
        has_contract: true,
        contract_to_approve: false,
        outstanding_millimes: spent,
        credit_limit_millimes: 10_000,
        credit_state: state,
      });
    }
    const late = await debtor("Plafond Retard", 10_000, 12_000);
    await monthlyInvoice(testDb, late, { total: 500, dueOn: "2026-01-01" });
    const r = await record(late.company);
    expect([r.finance.credit_state, r.finance.outstanding_millimes]).toEqual(["overdue", 12_500]);
  });

  it("BO-10 R605: a private customer owes the unpaid return fees, and is overdue", async () => {
    const id = await returnDebtor("Retour Du", 2_500);
    const r = await record(id);
    expect(r.finance).toEqual({
      has_contract: false,
      contract_to_approve: false,
      outstanding_millimes: 2_500,
      credit_limit_millimes: null,
      credit_state: "overdue",
    });
  });

  it("BO-10: the last 30 days: canceled orders count, but not in the revenue; returned are counted apart; older ones are out", async () => {
    const r = await created(merchantBody({ name: "Trente Jours" }));
    const owner = { company: r.id as string };
    await order(owner, { total: 1_000 });
    await order(owner, { total: 2_000, status: "canceled" });
    await order(owner, { total: 4_000, status: "returned", daysAgo: 29 });
    await order(owner, { total: 8_000, daysAgo: 31 });
    const read = await record(r.id);
    expect([read.orders_30d, read.returned_30d, read.revenue_30d_millimes]).toEqual([3, 1, 5_000]);
    const item = (await page("q=Trente%20Jours")).items[0];
    expect([item.orders_30d, item.returned_30d]).toEqual([3, 1]);
  });
});

describe("BOR7 listCustomerRecords", () => {
  it("BO-10 A10: one kind, the unpaid ones, the contracts to approve; counts over all records, on the first page only", async () => {
    const before = (await page("limit=1")).counts;
    const late = await debtor("Vue Impaye", 10_000, 0);
    await monthlyInvoice(testDb, late, { total: 500, dueOn: "2026-01-01" });
    const notDue = await debtor("Vue Pas Echue", 10_000, 0);
    await monthlyInvoice(testDb, notDue, { total: 500, dueOn: "2030-01-01" });
    const owing = await returnDebtor("Vue Retour", 900);
    const draft = await created(merchantBody({ name: "Vue Brouillon" }));
    const closedDraft = await created(merchantBody({ name: "Vue Fermee" }));
    for (const c of [draft, closedDraft])
      await q(
        "insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, created_by) values ($1, 1, 0, 'weekly', $2)",
        [c.id, ids.operations],
      );
    await q("update core.companies set status = 'closed' where id = $1", [closedDraft.id]);

    const overdue = await find("view=overdue");
    expect(overdue).toContain(late.company);
    expect(overdue).toContain(owing);
    expect(overdue).not.toContain(notDue.company);
    const toApprove = await find("view=to_approve");
    expect(toApprove).toContain(draft.id);
    expect(toApprove).not.toContain(closedDraft.id);
    expect(toApprove).not.toContain(late.company);
    expect((await record(draft.id)).finance.contract_to_approve).toBe(true);
    expect((await record(closedDraft.id)).finance.contract_to_approve).toBe(false);

    const merchants = await find("view=merchant&q=Vue");
    expect(merchants).toContain(late.company);
    expect(merchants).not.toContain(owing);
    expect(await find("view=individual&q=Vue")).toEqual([owing]);

    const first = await page("limit=1&view=individual&q=nobody-has-this");
    expect([first.items, first.counts]).toEqual([
      [],
      { overdue: before.overdue + 2, to_approve: before.to_approve + 1 },
    ]);
    const paged = await page("limit=1");
    expect((await page(`limit=1&cursor=${paged.next_cursor}`)).counts).toBeNull();
  });

  it("BO-10: by name then id, equal names included, across both kinds; a bad cursor is 400 invalid", async () => {
    const twins = [
      (await created(merchantBody({ name: "Paire Jumelle" }))).id,
      (await created(privateBody({ name: "Paire Jumelle" }))).id,
      (await created(merchantBody({ name: "Paire Jumelle" }))).id,
      (await created(privateBody({ name: "Paire Jumelle" }))).id,
      (await created(privateBody({ name: "Paire Jumelle" }))).id,
    ].sort();
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const r: Json = await page(`q=Paire%20Jumelle&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...r.items.map((i: Json) => i.id));
      cursor = r.next_cursor;
    } while (cursor);
    expect(seen).toEqual(twins);
    // a customer who gave no name comes first, and the cursor passes over one
    const unnamed = (
      await one(
        "insert into core.accounts (kind, role, phone_e164) values ('customer', 'individual', $1) returning id",
        [nextPhone()],
      )
    ).id;
    const head = await page("limit=1&view=individual");
    expect(head.items[0]).toMatchObject({ id: unnamed, name: null });
    expect((await page(`limit=1&view=individual&cursor=${head.next_cursor}`)).items[0].id).not.toBe(
      unnamed,
    );
    expect(problem(await get("/v1/customer-records?cursor=nope"))).toEqual([
      400,
      ["cursor:invalid"],
    ]);
  });

  it("BO-10 DR12: q finds a part of the name, the start of the tax number or the exact phone (any member's for a company); LIKE characters are themselves", async () => {
    const shop = await created(
      merchantBody({ name: "Cherche 100% Frais", tax_number: "9998887Z" }),
    );
    await created(merchantBody({ name: "Cherche 1000 Frais" }));
    const person = await created(privateBody({ name: "Cherche a_b" }));
    await created(privateBody({ name: "Cherche axb" }));
    const search = (text: string) => find(`q=${encodeURIComponent(text)}`);
    expect(await search("  cherCHE 100% ")).toEqual([shop.id]);
    expect(await search("a_b")).toEqual([person.id]);
    expect(await search("9998887z")).toEqual([shop.id]);
    expect(await search("98887")).toEqual([]);
    expect(await search(shop.phone)).toEqual([shop.id]);
    expect(await search(person.phone)).toEqual([person.id]);
    expect(await search((person.phone as string).slice(0, -1))).toEqual([]);
    const member = nextPhone();
    const id = (
      await one(
        "insert into core.accounts (kind, role, full_name, phone_e164) values ('merchant', 'merchant', 'Second', $1) returning id",
        [member],
      )
    ).id;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'user')",
      [shop.id, id],
    );
    expect(await search(member)).toEqual([shop.id]);
    await q("update core.company_members set removed_at = now() where account_id = $1", [id]);
    expect(await search(member)).toEqual([]);
    expect(await search("   ")).toContain(shop.id);
    expect((await get("/v1/customer-records?q=a%00b")).statusCode).toBe(400);
  });
});

describe("BOR7 getCustomerRecord", () => {
  it("BO-10 DR12: an unknown id, a staff account, a driver and a merchant's member are 404", async () => {
    const m = await codMerchant(testDb);
    for (const id of [randomUUID(), ids.agent!, await account(testDb, "driver"), m.member]) {
      expect((await get(`/v1/customer-records/${id}`)).statusCode, id).toBe(404);
      expect((await patch(id, { name: "X" })).statusCode, id).toBe(404);
    }
  });

  it("BO-10 R105: a closed company is listed and read; a closed private customer is read with no identity and not listed", async () => {
    const shop = await created(merchantBody({ name: "Ferme Definitive" }));
    await q("update core.companies set status = 'closed' where id = $1", [shop.id]);
    expect(await find("q=Ferme%20Definitive")).toEqual([shop.id]);
    const closedShop = await record(shop.id);
    expect(closedShop.status).toBe("closed");
    expect(closedShop.finance).toMatchObject({ outstanding_millimes: null, credit_state: "ok" });

    const person = await created(
      privateBody({ name: "Partie Fictive", email: "partie@example.test" }),
    );
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null where id = $1",
      [person.id],
    );
    expect(await find("view=individual")).not.toContain(person.id);
    expect(await record(person.id)).toMatchObject({
      status: "closed",
      name: null,
      phone: null,
      phone_verified: false,
      email: null,
      contact_locked: true,
      email_locked: true,
    });
    for (const id of [shop.id, person.id])
      expect(problem(await patch(id, { name: "Retour" })), id).toEqual([409, ["id:closed"]]);
  });

  it("BO-10 PRO-03: the people of the company, oldest first, and its saved addresses; no recipient's, archived or billing address", async () => {
    const shop = await created(merchantBody({ name: "Adresses Societe" }));
    const second = (
      await one(
        "insert into core.accounts (kind, role, full_name, phone_e164) values ('merchant', 'merchant', 'Adjoint', $1) returning id",
        [nextPhone()],
      )
    ).id;
    await q(
      "insert into core.company_members (company_id, account_id, role, created_at) values ($1, $2, 'user', now() + interval '1 hour')",
      [shop.id, second],
    );
    const address = async (column: string, owner: string, label: string | null, extra = "") =>
      (
        await one(
          `insert into core.addresses (${column}, label, line, landmark${extra ? ", " + extra.split("=")[0] : ""}) values ($1, $2, 'Rue Test', 'Repere'${extra ? ", " + extra.split("=")[1] : ""}) returning id`,
          [owner, label],
        )
      ).id as string;
    const depot = await address("owner_company_id", shop.id, "Depot", "is_pickup_point=true");
    const office = await address("owner_company_id", shop.id, "Bureau");
    await address("owner_company_id", shop.id, "Archivee", "archived_at=now()");
    const billing = await address("owner_company_id", shop.id, "Facturation");
    await q("update core.companies set billing_address_id = $2 where id = $1", [shop.id, billing]);
    const theirs = await address("owner_company_id", shop.id, "Destinataire");
    await q(
      "insert into core.recipients (owner_company_id, name, phone_e164, address_id) values ($1, 'D', '+21620000065', $2)",
      [shop.id, theirs],
    );
    const r = await record(shop.id);
    expect(r.contacts.map((c: Json) => [c.name, c.role])).toEqual([
      ["Gerant Fictif", "admin"],
      ["Adjoint", "user"],
    ]);
    expect(r.addresses).toEqual([
      { id: office, label: "Bureau", text: "Rue Test", landmark: "Repere", is_pickup_point: false },
      { id: depot, label: "Depot", text: "Rue Test", landmark: "Repere", is_pickup_point: true },
    ]);
    const person = await created(privateBody());
    const home = await address("owner_account_id", person.id, null);
    expect((await record(person.id, "accountant")).addresses).toEqual([
      { id: home, label: "", text: "Rue Test", landmark: "Repere", is_pickup_point: false },
    ]);
  });
});

describe("BOR7 the orders of a record", () => {
  it("BO-10 DR03: listOrders with customer_record_id keeps the orders of that company or private customer", async () => {
    const shop = await created(merchantBody());
    const person = await created(privateBody());
    const theirs = await order({ company: shop.id });
    const mine = await order({ account: person.id });
    for (const [record_, id] of [
      [shop.id, theirs],
      [person.id, mine],
    ]) {
      const r = await get(`/v1/orders?customer_record_id=${record_}`, "agent");
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().items.map((o: Json) => o.id)).toEqual([id]);
    }
    expect((await get("/v1/orders?customer_record_id=nope", "agent")).statusCode).toBe(400);
  });
});

describe("BOR7 updateCustomerRecord", () => {
  it("BO-10 DR13: only the fields sent change; tax_number and e-mail can be emptied", async () => {
    const shop = await created(
      merchantBody({ name: "Avant", tax_number: "111", email: "avant@example.test" }),
    );
    const phone = nextPhone();
    const r = await patch(shop.id, {
      name: " Apres ",
      contact_name: "Autre Gerant",
      phone,
      email: "apres@example.test",
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({
      name: "Apres",
      tax_number: "111",
      phone,
      email: "apres@example.test",
    });
    expect(r.json().contacts[0]).toMatchObject({ name: "Autre Gerant", phone });
    const cleared = await patch(shop.id, { tax_number: null, email: null });
    expect(cleared.json()).toMatchObject({ name: "Apres", tax_number: null, email: null, phone });
    const person = await created(privateBody());
    const moved = nextPhone();
    expect((await patch(person.id, { name: "Nouveau Nom", phone: moved })).json()).toMatchObject({
      name: "Nouveau Nom",
      phone: moved,
    });
    expect(problem(await patch(person.id, { contact_name: "X" }))).toEqual([
      400,
      ["contact_name:invalid"],
    ]);
    expect(problem(await patch(person.id, { tax_number: null }))).toEqual([
      400,
      ["tax_number:invalid"],
    ]);
    expect(problem(await patch(person.id, { name: "  " }))).toEqual([400, ["name:minLength"]]);
    expect((await patch(person.id, {})).statusCode).toBe(400);
  });

  it("WA2 BO-10 DR13 FIN-01: staff set, change and remove the billing address of a company, at its creation too", async () => {
    const shop = await created(
      merchantBody({ tax_number: "1234567A", billing_address: " Rue A " }),
    );
    expect(shop).toMatchObject({ tax_number: "1234567A", billing_address: "Rue A", addresses: [] });
    for (const role of WRITERS) {
      const r = await patch(shop.id, { billing_address: `Rue ${role}` }, role);
      expect(r.json(), role).toMatchObject({
        tax_number: "1234567A",
        billing_address: `Rue ${role}`,
        addresses: [],
      });
    }
    const both = await patch(shop.id, { name: "Autre Raison", billing_address: null });
    expect(both.json()).toMatchObject({ name: "Autre Raison", billing_address: null });
    for (const role of READERS.filter((r) => !(WRITERS as readonly string[]).includes(r)))
      expect((await patch(shop.id, { billing_address: "Non" }, role)).statusCode, role).toBe(403);
    expect((await record(shop.id)).billing_address).toBeNull();
    const person = await created(privateBody());
    expect(person.billing_address).toBeNull();
    expect(problem(await patch(person.id, { billing_address: "Rue B" }))).toEqual([
      400,
      ["billing_address:invalid"],
    ]);
    expect(problem(await post(privateBody({ billing_address: "Rue B" })))).toEqual([
      400,
      ["billing_address:invalid"],
    ]);
    expect(problem(await patch(shop.id, { tax_number: "SANS CHIFFRE" }))[0]).toBe(400);
    await q("update core.companies set status = 'closed' where id = $1", [shop.id]);
    expect(problem(await patch(shop.id, { billing_address: "Rue C" }))).toEqual([
      409,
      ["id:closed"],
    ]);
  });

  it.each([
    ["a verified phone", "phone_verified_at = now()", false],
    ["a password", "password_hash = 'x'", true],
    ["a Google identity", "google_sub = id::text", true],
  ])("BO-10 R102 EX12: with %s the contact is the person's", async (_, set, emailLocked) => {
    for (const body of [merchantBody, privateBody]) {
      const r = await created(body({ email: `${randomUUID()}@example.test` }));
      const person = r.kind === "merchant" ? r.contacts[0].account_id : r.id;
      await q(`update core.accounts set ${set} where id = $1`, [person]);
      const read = await record(r.id);
      expect([read.contact_locked, read.email_locked]).toEqual([true, emailLocked]);
      const before = await counted();
      expect(problem(await patch(r.id, { phone: nextPhone() }))).toEqual([
        409,
        ["phone:accountActive"],
      ]);
      if (r.kind === "merchant")
        expect(problem(await patch(r.id, { name: "Non", contact_name: "Non" }))).toEqual([
          409,
          ["contact_name:accountActive"],
        ]);
      const email = await patch(r.id, { email: `${randomUUID()}@example.test` });
      if (emailLocked) expect(problem(email)).toEqual([409, ["email:accountActive"]]);
      else expect(email.statusCode).toBe(200);
      expect((await record(r.id)).name).toBe(r.name);
      expect((await counted()).e).toBe(before.e + (emailLocked ? 0 : 1));
      // the name of a company, or of a private customer, is not the person's sign-in
      expect((await patch(r.id, { name: "Corrige", phone: r.phone })).statusCode).toBe(200);
    }
  });

  it("BO-10 R805: the values already held are no change and write no audit line", async () => {
    const shop = await created(merchantBody({ tax_number: "222", email: "meme@example.test" }));
    const before = await counted();
    const same = {
      name: shop.name,
      contact_name: "Gerant Fictif",
      tax_number: "222",
      phone: shop.phone,
      email: "meme@example.test",
    };
    expect((await patch(shop.id, same)).statusCode).toBe(200);
    expect(await counted()).toEqual(before);
  });

  it("BO-10: a company with no active admin answers 409 noContact on the person's fields only", async () => {
    const shop = await created(merchantBody());
    await q("update core.company_members set role = 'user' where company_id = $1", [shop.id]);
    for (const [field, value] of [
      ["phone", nextPhone()],
      ["email", "x@example.test"],
      ["contact_name", "X"],
    ] as const)
      expect(problem(await patch(shop.id, { [field]: value })), field).toEqual([
        409,
        [`${field}:noContact`],
      ]);
    expect((await patch(shop.id, { name: "Sans Admin" })).statusCode).toBe(200);
    expect(await record(shop.id)).toMatchObject({
      phone: null,
      phone_verified: false,
      email: null,
      contact_locked: true,
    });
  });

  it("BO-10 R101: a taken phone or e-mail is 422 and writes nothing, the company's name included", async () => {
    const other = await created(privateBody({ email: "autre@example.test" }));
    const shop = await created(merchantBody({ name: "Intacte" }));
    const before = await counted();
    expect(problem(await patch(shop.id, { name: "Change", phone: other.phone }))).toEqual([
      422,
      ["phone:phoneTaken"],
    ]);
    expect(problem(await patch(shop.id, { name: "Change", email: "AUTRE@example.test" }))).toEqual([
      422,
      ["email:emailTaken"],
    ]);
    expect((await record(shop.id)).name).toBe("Intacte");
    expect(await counted()).toEqual(before);
  });

  it("BO-10 R102: the unsent codes of the old phone are removed when the phone changes, and no other", async () => {
    for (const body of [merchantBody, privateBody]) {
      const r = await created(body());
      const code = (phone: string) =>
        q(
          "insert into core.outbox (topic, payload) values ('sms.code', jsonb_build_object('phone', $1::text, 'code', '000000'))",
          [phone],
        );
      const other = (await created(privateBody())).phone;
      await code(r.phone);
      await code(other);
      expect((await patch(r.id, { phone: nextPhone() })).statusCode).toBe(200);
      const left = async (phone: string) =>
        (
          await one(
            "select count(*)::int as n from core.outbox where topic = 'sms.code' and payload ->> 'phone' = $1",
            [phone],
          )
        ).n;
      expect([await left(r.phone), await left(other)]).toEqual([0, 1]);
    }
  });

  it("BO-10 R805 R105: the audit log has the company's values and only the names of a person's fields", async () => {
    const body = merchantBody({
      name: "Journal Societe",
      tax_number: "333",
      email: "journal@example.test",
      contact_name: "Secret Personne",
    });
    const shop = await created(body);
    const phone = nextPhone();
    await patch(shop.id, {
      name: "Journal Apres",
      tax_number: null,
      contact_name: "Secret Deux",
      phone,
      email: "journal2@example.test",
    });
    const person = await created(privateBody({ name: "Nom Secret", email: "secret@example.test" }));
    const moved = nextPhone();
    await patch(person.id, { name: "Nom Secret Deux", phone: moved });
    const company = await audits(shop.id);
    expect(company.map((a) => [a.actor_id, a.actor_role, a.action, a.entity])).toEqual([
      [ids.operations, "operations", "customer.created", "company"],
      [ids.operations, "operations", "customer.updated", "company"],
    ]);
    expect(company[0]!.details).toEqual({
      after: { name: "Journal Societe", tax_number: "333" },
      fields: ["contact_name", "phone", "email"],
    });
    expect(company[1]!.details).toEqual({
      before: { name: "Journal Societe", tax_number: "333" },
      after: { name: "Journal Apres", tax_number: null },
      fields: ["contact_name", "phone", "email"],
    });
    const account_ = await audits(person.id);
    expect(account_.map((a) => [a.action, a.entity, a.details])).toEqual([
      ["customer.created", "account", { fields: ["name", "phone", "email"] }],
      ["customer.updated", "account", { fields: ["name", "phone"] }],
    ]);
    const text = JSON.stringify([...company, ...account_]);
    for (const secret of [
      "Secret",
      "secret@",
      "journal@",
      "journal2@",
      body.phone,
      phone,
      person.phone,
      moved,
    ])
      expect(text, secret).not.toContain(secret);
  });
});

describe("BOR7: the person takes the account staff made", () => {
  const code = async (phone: string, purpose: "signUp" | "reset") => {
    expect((await call("POST", "/v1/phone-checks", undefined, { phone, purpose })).statusCode).toBe(
      202,
    );
    const sent = await one(
      "select payload ->> 'code' as c from core.outbox where topic = 'sms.code' and payload ->> 'phone' = $1 order by created_at desc limit 1",
      [phone],
    );
    const ok = await call("POST", "/v1/phone-checks/verify", undefined, {
      phone,
      purpose,
      code: sent.c,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    return ok.json().phone_check_id as string;
  };
  const verified = async (id: string) =>
    (await one("select phone_verified_at is not null as v from core.accounts where id = $1", [id]))
      .v;

  it("BO-10 R101 R102: a private customer signs up with a real code: the same account, the phone verified, and a phone order passes", async () => {
    const r = await created(privateBody({ name: "Reprise Fictive" }));
    const quote = (
      await call("POST", "/v1/quotes", undefined, {
        service: "standard",
        parcel_type: "small",
        parcels: [{ weight_g: 1000 }],
        departure: { text: "12 Rue Test", pin: { x: 10.05, y: 36.05 } },
        arrival: { text: "34 Avenue Test", pin: { x: 10.15, y: 36.05 } },
      })
    ).json();
    const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const body = {
      quote_id: quote.id,
      accepted_total_millimes: quote.total_millimes,
      customer_id: r.id,
      sender: {
        name: "Reprise Fictive",
        phone: r.phone,
        address: { text: "12 Rue Test", pin: { x: 10.05, y: 36.05 } },
        slot: { start_at: at(24), end_at: at(26) },
      },
      recipient: {
        name: "Destinataire Test",
        phone: "+21620999001",
        address: { text: "34 Avenue Test", pin: { x: 10.15, y: 36.05 } },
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
    };
    // no staff bypass of R102
    expect(problem(await call("POST", "/v1/orders", cookies.agent, body))[0]).toBe(422);
    const check = await code(r.phone, "signUp");
    const up = await call("POST", "/v1/accounts", undefined, {
      kind: "customer",
      name: "Reprise Fictive",
      phone: r.phone,
      password: PASSWORD,
      locale: "fr",
      terms_accepted: true,
      phone_check_id: check,
    });
    expect(up.statusCode, up.body).toBe(201);
    expect((await one("select id from core.accounts where phone_e164 = $1", [r.phone])).id).toBe(
      r.id,
    );
    expect(await verified(r.id)).toBe(true);
    const placed = await call("POST", "/v1/orders", cookies.agent, body);
    expect(placed.statusCode, placed.body).toBe(201);
  });

  it("BO-10 R101 R102: a Google sign-up and a guest order on that account verify the phone too", async () => {
    const google = await created(privateBody());
    await q("select core.claim_light_account_google($1, 'G', $2, $3, 'fr', now())", [
      google.phone,
      `${randomUUID()}@example.test`,
      randomUUID(),
    ]);
    expect(await verified(google.id)).toBe(true);
    const guest = await created(privateBody());
    await q("select * from core.light_account_for_order($1, 'G', 'fr', now())", [guest.phone]);
    expect(await verified(guest.id)).toBe(true);
    expect((await record(guest.id)).contact_locked).toBe(true);
  });

  it("BO-10 R101 R102: a merchant made by staff chooses a password with createPasswordReset: the phone is verified", async () => {
    const shop = await created(merchantBody());
    const person = shop.contacts[0].account_id as string;
    const check = await code(shop.phone, "reset");
    const done = await call("POST", "/v1/password-resets", undefined, {
      phone: shop.phone,
      phone_check_id: check,
      new_password: PASSWORD,
    });
    expect(done.statusCode, done.body).toBe(204);
    expect(await verified(person)).toBe(true);
    expect(await record(shop.id)).toMatchObject({
      phone_verified: true,
      contact_locked: true,
      email_locked: true,
    });
  });
});
