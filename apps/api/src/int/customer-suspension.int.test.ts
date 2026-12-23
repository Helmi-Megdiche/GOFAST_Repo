/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { runSmsOutbox } from "../auth/outbox-worker.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { SmsSender } from "../auth/sms.ts";
import { authOptions } from "../auth/wiring.ts";
import { multipartForm } from "../contact/multipart-form.ts";
import { customersOptions } from "../customers/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { OrdersRepo } from "../orders/orders.repo.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { account } from "./cash-seed.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// BOR8 (BO-10, DR13, R805): staff suspend and reopen a customer; a suspended customer cannot order. Real database and Redis. Fake data.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const PASSWORD = "correct horse battery";
const REASON = "Impayes repetes XQZ-motif";
const BACK = "Situation reglee XQZ-retour";
const WRITERS = ["agent", "operations", "admin"] as const;
const NOT_WRITERS = [
  "management",
  "accountant",
  "customer_service",
  "logistics",
  "cashier",
] as const;

class CaptureSms extends SmsSender {
  sent: { phone: string; text: string }[] = [];
  override async send(phone: string, text: string): Promise<void> {
    this.sent.push({ phone, text });
  }
  codeFor(phone: string): string {
    const m = [...this.sent]
      .reverse()
      .find((s) => s.phone === phone)
      ?.text.match(/\d{6}/);
    if (!m) throw new Error("no code sent");
    return m[0];
  }
}

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let workerDb: Db;
let app: NestFastifyApplication;
const sms = new CaptureSms();
const cookies: Record<string, string> = {};
const staff: Record<string, string> = {};
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows[0] as Record<string, any>;
const square = (lon: number, lat: number) =>
  `ST_Multi(ST_GeomFromText('POLYGON((${lon} ${lat}, ${lon + 0.1} ${lat}, ${lon + 0.1} ${lat + 0.1}, ${lon} ${lat + 0.1}, ${lon} ${lat}))', 4326))::geography`;
const ZONES = { alpha: randomUUID(), bravo: randomUUID() };

async function signIn(id: string, isStaff: boolean): Promise<string> {
  const v = await one(
    "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
    [id],
  );
  return new SessionStore(redis).create(id, isStaff, v.v as string);
}

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  await q(
    `insert into core.zones (id, name, name_ar, name_en, governorate, area, active) values
       ($1, 'Alpha', 'ألفا', 'Alpha town', 'Tunis', ${square(10, 36)}, true),
       ($2, 'Bravo', 'برافو', 'Bravo town', 'Ariana', ${square(10.1, 36)}, true)`,
    [ZONES.alpha, ZONES.bravo],
  );
  const deps = { db: appDb, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions({ ...deps, webUrl: "https://app.gofast.example", guest: auth.csrf }),
    merchantsOptions({ db: appDb, redis, imports: { redis, authSecret: SECRET } }),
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
  for (const role of [...WRITERS, ...NOT_WRITERS]) {
    staff[role] = await account(testDb, role);
    cookies[role] = await signIn(staff[role]!, true);
  }
}, 240_000);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  await workerDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

type Res = { statusCode: number; json: () => any; body: string };
let ipSeq = 0;
const call = (
  method: "GET" | "POST" | "DELETE",
  url: string,
  o: { cookie?: string; body?: unknown; key?: string } = {},
): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: `10.81.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`,
    ...(o.body === undefined ? {} : { payload: o.body as object }),
    headers: {
      origin: ORIGIN,
      ...(o.cookie ? { cookie: `session=${o.cookie}` } : {}),
      ...(method === "POST" ? { "idempotency-key": o.key ?? randomUUID() } : {}),
    },
  }) as unknown as Promise<Res>;
const problem = (r: Res) => [
  r.statusCode,
  r.json().error?.fields?.map((f: any) => `${f.name}:${f.reason}`),
];

const suspend = (id: string, reason: unknown = REASON, role = "operations") =>
  call("POST", `/v1/customer-records/${id}/suspend`, {
    cookie: cookies[role],
    body: { reason },
  });
const reopen = (id: string, reason: unknown = BACK, role = "operations") =>
  call("POST", `/v1/customer-records/${id}/reopen`, { cookie: cookies[role], body: { reason } });
const ok = async (r: Promise<Res>) => {
  const res = await r;
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const record = (id: string) =>
  ok(call("GET", `/v1/customer-records/${id}`, { cookie: cookies.operations }));
const listed = async (id: string) =>
  (
    await ok(call("GET", "/v1/customer-records?limit=100", { cookie: cookies.operations }))
  ).items.find((i: any) => i.id === id);
const audits = async (id: string) =>
  (
    await q(
      `select actor_id, actor_role, action, entity, entity_id, details from gestion.audit_events
        where entity_id = $1 and action in ('customer.suspended', 'customer.reopened') order by at, ctid`,
      [id],
    )
  ).rows;
const columns = async (table: "accounts" | "companies", id: string) =>
  one(`select status, suspended_at, suspension_reason from core.${table} where id = $1`, [id]);

let phoneSeq = 0;
const nextPhone = () => `+216236${String(10000 + ++phoneSeq)}`;

async function proof(phone: string, purpose: "signUp" | "order"): Promise<string> {
  const sent = await call("POST", "/v1/phone-checks", { body: { phone, purpose } });
  expect(sent.statusCode, sent.body).toBe(202);
  for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
  const done = await call("POST", "/v1/phone-checks/verify", {
    body: { phone, purpose, code: sms.codeFor(phone) },
  });
  expect(done.statusCode, done.body).toBe(200);
  return done.json().phone_check_id as string;
}

type Customer = { id: string; phone: string; cookie: string };
/** A private customer with a password, made by sign-up. */
async function signedUp(): Promise<Customer> {
  const phone = nextPhone();
  const res = (await call("POST", "/v1/accounts", {
    body: {
      kind: "customer",
      name: "Cliente Fictive",
      phone,
      phone_check_id: await proof(phone, "signUp"),
      password: PASSWORD,
      locale: "fr",
      terms_accepted: true,
    },
  })) as Res & { headers: Record<string, unknown> };
  expect(res.statusCode, res.body).toBe(201);
  const cookie = [(res as any).headers["set-cookie"]]
    .flat()
    .join(";")
    .match(/session=([^;]+)/)![1]!;
  const id = (await one("select id from core.accounts where phone_e164 = $1", [phone])).id;
  return { id, phone, cookie };
}
/** A private customer as staff make one: no password; `verified` proves the phone (a phone order needs it). */
async function staffMade(verified = false): Promise<{ id: string; phone: string }> {
  const phone = nextPhone();
  const res = await call("POST", "/v1/customer-records", {
    cookie: cookies.operations,
    body: { kind: "individual", name: "Cliente Saisie", phone },
  });
  expect(res.statusCode, res.body).toBe(201);
  const id = res.json().id as string;
  if (verified) await q("update core.accounts set phone_verified_at = now() where id = $1", [id]);
  return { id, phone };
}
type Company = { id: string; admin: Customer; member: Customer };
/** A company with its admin and a second member, both signed in. */
async function company(): Promise<Company> {
  const id = (
    await one("insert into core.companies (legal_name) values ($1) returning id", [
      "Societe Fictive",
    ])
  ).id as string;
  const person = async (role: string): Promise<Customer> => {
    const phone = nextPhone();
    const a = (
      await one(
        `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at)
         values ('merchant', 'merchant', 'Membre Fictif', $1, now()) returning id`,
        [phone],
      )
    ).id as string;
    await q("insert into core.company_members (company_id, account_id, role) values ($1, $2, $3)", [
      id,
      a,
      role,
    ]);
    return { id: a, phone, cookie: await signIn(a, false) };
  };
  return { id, admin: await person("admin"), member: await person("user") };
}

const window = (fromH: number, toH: number) => ({
  start_at: new Date(Date.now() + fromH * 3_600_000).toISOString(),
  end_at: new Date(Date.now() + toH * 3_600_000).toISOString(),
});
async function orderBody(phone: string, over: Record<string, unknown> = {}) {
  const quoted = await call("POST", "/v1/quotes", {
    body: {
      service: "standard",
      parcel_type: "small",
      parcels: [{ weight_g: 1000 }],
      departure: { text: "12 Rue Test", pin: { x: 10.05, y: 36.05 } },
      arrival: { text: "34 Avenue Test", pin: { x: 10.15, y: 36.05 } },
    },
  });
  expect(quoted.statusCode, quoted.body).toBe(201);
  const quote = quoted.json();
  return {
    quote_id: quote.id,
    accepted_total_millimes: quote.total_millimes,
    sender: {
      name: "Expediteur Test",
      phone,
      address: { text: "12 Rue Test", pin: { x: 10.05, y: 36.05 } },
      slot: window(24, 26),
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
    ...over,
  };
}
const place = (cookie: string | undefined, body: unknown, key?: string) =>
  call("POST", "/v1/orders", { cookie, body, key });
const orders = async (column: "owner_account_id" | "owner_company_id", id: string) =>
  Number((await one(`select count(*) as n from core.orders where ${column} = $1`, [id])).n);
const refusedAs = (field: string) => [422, [`${field}:accountSuspended`]];

describe("BO-10 DR13 suspendCustomerRecord and reopenCustomerRecord", () => {
  it.each(WRITERS)("BO-10 DR13: %s suspends and reopens", async (role) => {
    const { id } = await staffMade();
    expect((await ok(suspend(id, REASON, role))).suspension.reason).toBe(REASON);
    expect((await ok(reopen(id, BACK, role))).suspension).toBeNull();
  });

  it("BO-10 DR12: every role that reads the record reads the suspension and its reason", async () => {
    const { id } = await staffMade();
    await ok(suspend(id));
    for (const role of ["management", "accountant", "customer_service", "agent", "admin"]) {
      const read = await ok(call("GET", `/v1/customer-records/${id}`, { cookie: cookies[role] }));
      expect(read.suspension.reason, role).toBe(REASON);
    }
  });

  it("BO-10 DR13: no other role and no session suspends or reopens; nothing is written", async () => {
    const { id } = await staffMade();
    const others = [await signedUp(), (await company()).admin];
    for (const run of [suspend, reopen]) {
      for (const role of NOT_WRITERS) expect((await run(id, REASON, role)).statusCode).toBe(403);
      const path = `/v1/customer-records/${id}/${run === suspend ? "suspend" : "reopen"}`;
      for (const who of others)
        expect(
          (await call("POST", path, { cookie: who.cookie, body: { reason: REASON } })).statusCode,
        ).toBe(403);
      expect((await call("POST", path, { body: { reason: REASON } })).statusCode).toBe(401);
    }
    expect(await columns("accounts", id)).toMatchObject({ suspended_at: null });
    expect(await audits(id)).toEqual([]);
  });

  it("R805 BO-10: a private customer, staff-made or with a password, is suspended and reopened, each with an audit line", async () => {
    for (const { id } of [await staffMade(), await signedUp()]) {
      expect(await record(id)).toMatchObject({ suspension: null, status: "active" });
      expect(await listed(id)).toMatchObject({ suspended: false });
      const done = await ok(suspend(id, `  ${REASON}  `));
      expect(done).toMatchObject({ id, status: "active", suspension: { reason: REASON } });
      expect(Date.parse(done.suspension.suspended_at)).toBeGreaterThan(Date.now() - 60_000);
      expect((await record(id)).suspension).toEqual(done.suspension);
      expect(await listed(id)).toMatchObject({ suspended: true, status: "active" });
      expect((await ok(reopen(id))).suspension).toBeNull();
      expect(await listed(id)).toMatchObject({ suspended: false });
      expect(await columns("accounts", id)).toEqual({
        status: "active",
        suspended_at: null,
        suspension_reason: null,
      });
      const line = { actor_id: staff.operations, actor_role: "operations", entity: "account" };
      expect(await audits(id)).toEqual([
        {
          ...line,
          action: "customer.suspended",
          entity_id: id,
          details: { before: { suspended: false }, after: { suspended: true }, reason: REASON },
        },
        {
          ...line,
          action: "customer.reopened",
          entity_id: id,
          details: { before: { suspended: true }, after: { suspended: false }, reason: BACK },
        },
      ]);
    }
  });

  it("R805 BO-10: a company is suspended as a whole, not its people's accounts", async () => {
    const c = await company();
    expect((await ok(suspend(c.id))).suspension.reason).toBe(REASON);
    expect(await listed(c.id)).toMatchObject({ suspended: true });
    expect(await columns("accounts", c.admin.id)).toMatchObject({ suspended_at: null });
    await ok(reopen(c.id));
    expect((await audits(c.id)).map((a) => [a.action, a.entity])).toEqual([
      ["customer.suspended", "company"],
      ["customer.reopened", "company"],
    ]);
  });

  it("BO-10 DR13: 409 alreadySuspended and notSuspended, one audit line each", async () => {
    for (const id of [(await staffMade()).id, (await company()).id]) {
      expect(problem(await reopen(id))).toEqual([409, ["id:notSuspended"]]);
      await ok(suspend(id));
      expect(problem(await suspend(id, "Autre"))).toEqual([409, ["id:alreadySuspended"]]);
      expect((await record(id)).suspension.reason).toBe(REASON);
      await ok(reopen(id));
      expect(problem(await reopen(id))).toEqual([409, ["id:notSuspended"]]);
      expect(await audits(id)).toHaveLength(2);
    }
  });

  it("BO-10 DR13: an unknown id, a staff account and a merchant's person are 404; a closed record is 409 closed", async () => {
    const c = await company();
    for (const id of [randomUUID(), staff.agent!, c.admin.id])
      for (const run of [suspend, reopen]) expect((await run(id)).statusCode).toBe(404);
    const { id } = await staffMade();
    await q(
      `update core.accounts set full_name = null, phone_e164 = null, phone_verified_at = null, status = 'closed', closed_at = now()
        where id = $1`,
      [id],
    );
    expect(problem(await suspend(id))).toEqual([409, ["id:closed"]]);
    expect(problem(await reopen(id))).toEqual([409, ["id:closed"]]);
  });

  it("BO-10 DR13: a blank, missing or NUL reason is 400 and nothing changes", async () => {
    const { id } = await staffMade();
    expect(problem(await suspend(id, "   "))).toEqual([400, ["reason:minLength"]]);
    expect(problem(await suspend(id, "a\u0000b"))).toEqual([400, ["reason:invalid"]]);
    expect((await suspend(id, "")).statusCode).toBe(400);
    expect((await suspend(id, "x".repeat(501))).statusCode).toBe(400);
    expect(
      (
        await call("POST", `/v1/customer-records/${id}/suspend`, {
          cookie: cookies.operations,
          body: {},
        })
      ).statusCode,
    ).toBe(400);
    await ok(suspend(id));
    expect(problem(await reopen(id, "  "))).toEqual([400, ["reason:minLength"]]);
    expect((await record(id)).suspension.reason).toBe(REASON);
  });

  it("R805 DR13: the database refuses the change to a role that may not, and the app role cannot read the reason or write the columns", async () => {
    const c = await company();
    const { id } = await staffMade();
    await ok(suspend(c.id));
    const actor = (userId: string, role: string, accountId = userId) =>
      ({ userId, accountId, role }) as any;
    await expectDbError(
      appDb.withActor(actor(staff.accountant!, "accountant"), (tx) =>
        tx.execute(sql`select core.set_customer_suspension(${id}::uuid, true, 'x', now())`),
      ),
      /forbidden/,
    );
    const merchant = actor(c.admin.id, "merchant", c.id);
    for (const statement of [
      sql`select suspension_reason from core.companies`,
      sql`select suspension_reason from core.accounts`,
      sql`update core.companies set suspended_at = null, suspension_reason = null where id = ${c.id}::uuid`,
      sql`update core.accounts set suspended_at = null where id = ${c.admin.id}::uuid`,
    ])
      await expectDbError(
        appDb.withActor(merchant, (tx) => tx.execute(statement)),
        /permission denied/,
      );
    const seen = await appDb.withActor(merchant, (tx) =>
      tx.execute(sql`select * from core.customer_suspension(${c.id}::uuid)`),
    );
    expect(seen.rows).toEqual([]);
  });

  it("R105 BO-10: closing the account clears the suspension and its reason", async () => {
    const who = await signedUp();
    await ok(suspend(who.id));
    await appDb.withActor({ userId: who.id, accountId: who.id, role: "individual" } as any, (tx) =>
      tx.execute(sql`select core.close_account()`),
    );
    expect(await columns("accounts", who.id)).toEqual({
      status: "closed",
      suspended_at: null,
      suspension_reason: null,
    });
  });
});

describe("DR12 the view `suspended` of the customer list", () => {
  const list = (query: string, role: string) =>
    ok(call("GET", `/v1/customer-records?view=suspended&${query}`, { cookie: cookies[role] }));
  const idsOf = (page: any): string[] => page.items.map((i: any) => i.id);

  it.each(["agent", "accountant", "customer_service"] as const)(
    "DR12: %s lists the suspended companies and private customers, not the active or closed ones",
    async (role) => {
      const [person, active, closed] = [await staffMade(), await staffMade(), await staffMade()];
      const [firm, activeFirm, closedFirm] = [await company(), await company(), await company()];
      for (const { id } of [person, closed, firm, closedFirm]) await ok(suspend(id));
      await appDb.withActor(
        { userId: closed.id, accountId: closed.id, role: "individual" } as any,
        (tx) => tx.execute(sql`select core.close_account()`),
      );
      await q("update core.companies set status = 'closed' where id = $1", [closedFirm.id]);

      const found = await list("limit=100", role);
      expect(idsOf(found)).toEqual(expect.arrayContaining([person.id, firm.id]));
      for (const { id } of [active, closed, activeFirm, closedFirm])
        expect(idsOf(found)).not.toContain(id);
      expect(found.items.every((i: any) => i.suspended && i.status === "active")).toBe(true);

      await ok(reopen(person.id));
      await ok(reopen(firm.id));
      const after = idsOf(await list("limit=100", role));
      expect(after).not.toContain(person.id);
      expect(after).not.toContain(firm.id);
    },
  );

  it("DR12: it combines with `q` and pages with a cursor", async () => {
    const made: string[] = [];
    for (const name of ["Vue Susp B", "Vue Susp A"]) {
      const { id } = await staffMade();
      await q("update core.accounts set full_name = $2 where id = $1", [id, name]);
      await ok(suspend(id));
      made.unshift(id);
    }
    const other = await staffMade();
    await q("update core.accounts set full_name = 'Vue Susp C' where id = $1", [other.id]);

    const first = await list("q=vue%20susp&limit=1", "agent");
    expect(idsOf(first)).toEqual([made[0]]);
    const second = await list(
      `q=vue%20susp&limit=1&cursor=${encodeURIComponent(first.next_cursor)}`,
      "agent",
    );
    expect(idsOf(second)).toEqual([made[1]]);
    expect(second.next_cursor).toBeNull();
  });
});

// BO-10, BOR8: the web app tells the person before they fill in the order form.
describe("BO-10 BOR8 GET /v1/me says whether the customer is suspended", () => {
  const me = async (cookie: string) => {
    const res = await call("GET", "/v1/me", { cookie });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toMatch(/XQZ|suspension_reason|suspended_at/);
    return res.json().suspended as unknown;
  };

  it("BO-10 BOR8: a private customer is false, true once suspended, false once reopened; another customer and staff are not affected", async () => {
    const who = await signedUp();
    const other = await signedUp();
    expect(await me(who.cookie)).toBe(false);
    await ok(suspend(who.id));
    expect(await me(who.cookie)).toBe(true);
    expect(await me(other.cookie)).toBe(false);
    expect(await me(cookies.operations!)).toBe(false);
    await ok(reopen(who.id));
    expect(await me(who.cookie)).toBe(false);
  });

  it("BO-10 BOR8: the admin and the plain user of a suspended company are both true, and false once reopened", async () => {
    const c = await company();
    const other = await company();
    for (const m of [c.admin, c.member]) expect(await me(m.cookie)).toBe(false);
    await ok(suspend(c.id));
    for (const m of [c.admin, c.member]) expect(await me(m.cookie)).toBe(true);
    expect(await me(other.admin.cookie)).toBe(false);
    await ok(reopen(c.id));
    for (const m of [c.admin, c.member]) expect(await me(m.cookie)).toBe(false);
  });

  it("BO-10 BOR8: the sign-in answer carries it too, without the reason", async () => {
    const who = await signedUp();
    const signInAgain = async () => {
      const res = await call("POST", "/v1/sessions", {
        body: { identifier: who.phone, password: PASSWORD },
      });
      expect(res.statusCode, res.body).toBeLessThan(300);
      expect(res.body).not.toMatch(/XQZ|suspension_reason|suspended_at/);
      return res.json().suspended as unknown;
    };
    expect(await signInAgain()).toBe(false);
    await ok(suspend(who.id));
    expect(await signInAgain()).toBe(true);
  });
});

describe("R805 a suspended customer cannot order", () => {
  it("R805 BO-10: a signed-in individual is refused on `account`, orders again once reopened; a replay, sign-in and reading still work and never show the reason", async () => {
    const who = await signedUp();
    const key = randomUUID();
    const first = await orderBody(who.phone);
    const made = await place(who.cookie, first, key);
    expect(made.statusCode, made.body).toBe(201);
    await ok(suspend(who.id));
    const refused = await place(who.cookie, await orderBody(who.phone));
    expect(problem(refused)).toEqual(refusedAs("account"));
    expect(await orders("owner_account_id", who.id)).toBe(1);
    const replay = await place(who.cookie, first, key);
    expect(replay.statusCode, replay.body).toBe(201);
    expect(replay.json().id).toBe(made.json().id);

    const session = await call("POST", "/v1/sessions", {
      body: { identifier: who.phone, password: PASSWORD },
    });
    expect(session.statusCode, session.body).toBeLessThan(300);
    const answers = [refused, session];
    for (const url of ["/v1/me", "/v1/orders", `/v1/orders/${made.json().id}`]) {
      const read = await call("GET", url, { cookie: who.cookie });
      expect(read.statusCode, `${url} ${read.body}`).toBe(200);
      answers.push(read);
    }
    for (const a of answers) expect(a.body).not.toMatch(/XQZ|suspension_reason|suspended_at/);

    await ok(reopen(who.id));
    expect((await place(who.cookie, await orderBody(who.phone))).statusCode).toBe(201);
  });

  it("R805 BO-10: every member of a suspended company is refused, and orders again once reopened", async () => {
    const c = await company();
    await ok(suspend(c.id));
    for (const m of [c.admin, c.member]) {
      const refused = await place(m.cookie, await orderBody(m.phone));
      expect(problem(refused)).toEqual(refusedAs("account"));
      expect(refused.body).not.toContain("XQZ");
    }
    expect(await orders("owner_company_id", c.id)).toBe(0);
    await ok(reopen(c.id));
    for (const m of [c.admin, c.member])
      expect((await place(m.cookie, await orderBody(m.phone))).statusCode).toBe(201);
  });

  it("R805 R101: a guest with a phone code is refused BEFORE the proof is spent: the same proof orders once reopened", async () => {
    const { id, phone } = await staffMade();
    await ok(suspend(id));
    const body = await orderBody(phone, { phone_check_id: await proof(phone, "order") });
    const refused = await place(undefined, body);
    expect(problem(refused)).toEqual(refusedAs("account"));
    expect(refused.body).not.toContain("XQZ");
    expect(await orders("owner_account_id", id)).toBe(0);
    await ok(reopen(id));
    const made = await place(undefined, body);
    expect(made.statusCode, made.body).toBe(201);
    expect(await orders("owner_account_id", id)).toBe(1);
  });

  it.each(WRITERS)(
    "R805 BO-04: a phone order by %s is refused on `customer_id`, private and merchant, then accepted once reopened",
    async (role) => {
      const private_ = await staffMade(true);
      const c = await company();
      for (const [record_, customer, phone, column] of [
        [private_.id, private_.id, private_.phone, "owner_account_id"],
        [c.id, c.member.id, c.member.phone, "owner_company_id"],
      ] as const) {
        await ok(suspend(record_));
        const body = async () => orderBody(phone, { customer_id: customer });
        expect(problem(await place(cookies[role], await body()))).toEqual(refusedAs("customer_id"));
        expect(await orders(column, record_)).toBe(0);
        await ok(reopen(record_));
        const made = await place(cookies[role], await body());
        expect(made.statusCode, made.body).toBe(201);
        expect(await orders(column, record_)).toBe(1);
      }
    },
  );

  it("R805 PRO-02: the import of a suspended company is refused on `account`, dry run too, and passes once reopened", async () => {
    const c = await company();
    const file = Buffer.from(
      "Nom;Téléphone;Adresse;Ville;Contenu;Poids_kg;Cod_tnd;Repère;Instructions\r\nSami Test;20999101;1 Rue Test;alpha;Livres;1,5;;;",
      "utf8",
    );
    const slot = window(24, 26);
    const send = async (dryRun: boolean): Promise<Res> => {
      const form = multipartForm(
        {
          service: "standard",
          parcel_type: "small",
          payment_mode: "cashPickup",
          pickup_address: "12 Rue de la Boutique Fictive",
          pickup_zone_id: ZONES.alpha,
          pickup_start_at: slot.start_at,
          pickup_end_at: slot.end_at,
          ...(dryRun ? { dry_run: "true" } : {}),
        },
        [{ filename: "commandes.csv", type: "text/csv", bytes: file }],
      );
      return app.inject({
        method: "POST",
        url: "/v1/order-imports",
        remoteAddress: "10.82.0.1",
        payload: form.payload,
        headers: {
          ...form.headers,
          origin: ORIGIN,
          cookie: `session=${c.admin.cookie}`,
          "idempotency-key": randomUUID(),
        },
      }) as unknown as Promise<Res>;
    };
    await ok(suspend(c.id));
    for (const dryRun of [true, false])
      expect(problem(await send(dryRun))).toEqual(refusedAs("account"));
    expect(await orders("owner_company_id", c.id)).toBe(0);
    await ok(reopen(c.id));
    const done = await send(false);
    expect(done.statusCode, done.body).toBe(201);
    expect(await orders("owner_company_id", c.id)).toBe(1);
  });

  // The service's read is made to miss the suspension, as if it committed between that read and the write.
  it("R805: the write itself refuses a customer suspended after the check, for every way in", async () => {
    vi.spyOn(OrdersRepo.prototype, "suspended").mockResolvedValue(false);
    const who = await signedUp();
    const c = await company();
    const byPhone = await staffMade(true);
    const guest = await staffMade();
    for (const id of [who.id, c.id, byPhone.id, guest.id]) await ok(suspend(id));

    expect(problem(await place(who.cookie, await orderBody(who.phone)))).toEqual(
      refusedAs("account"),
    );
    expect(problem(await place(c.member.cookie, await orderBody(c.member.phone)))).toEqual(
      refusedAs("account"),
    );
    for (const [customer, phone] of [
      [byPhone.id, byPhone.phone],
      [c.member.id, c.member.phone],
    ])
      expect(
        problem(await place(cookies.agent, await orderBody(phone!, { customer_id: customer }))),
      ).toEqual(refusedAs("customer_id"));

    const real = OrdersRepo.prototype.phoneAccount;
    vi.spyOn(OrdersRepo.prototype, "phoneAccount").mockImplementation(async function (
      this: OrdersRepo,
      phone: string,
    ) {
      return { ...(await real.call(this, phone)), suspended: false };
    });
    const body = await orderBody(guest.phone, {
      phone_check_id: await proof(guest.phone, "order"),
    });
    expect(problem(await place(undefined, body))).toEqual(refusedAs("account"));

    for (const id of [who.id, byPhone.id, guest.id])
      expect(await orders("owner_account_id", id)).toBe(0);
    expect(await orders("owner_company_id", c.id)).toBe(0);
  });
});
