/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runSmsOutbox } from "../auth/outbox-worker.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { SmsSender } from "../auth/sms.ts";
import { authOptions } from "../auth/wiring.ts";
import { customersOptions } from "../customers/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";
import { identityScan } from "./identity-scan.ts";

// QH2 (R105, PRO-01): a person removed from a company asks GOFAST, and an admin closes the account. Real database and Redis. Fake data.

const ORIGIN = "https://gofast.example";
const SECRET = "s".repeat(40);
const PASSWORD = "correct horse battery";
const NOT_ADMINS = [
  "management",
  "operations",
  "agent",
  "customer_service",
  "accountant",
  "logistics",
  "cashier",
] as const;
const RECORD_READERS = [
  "management",
  "operations",
  "agent",
  "customer_service",
  "accountant",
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
  const deps = { db: appDb, redis, authSecret: SECRET, totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, merchantsOptions({ db: appDb, redis }), customersOptions(deps));
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb),
    },
  );
  for (const role of [...NOT_ADMINS, "admin"]) {
    staff[role] = await account(testDb, role);
    cookies[role] = await signIn(staff[role]!, true);
  }
}, 240_000);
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
  o: { cookie?: string; body?: unknown } = {},
): Promise<Res> =>
  app.inject({
    method,
    url,
    remoteAddress: `10.83.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`,
    ...(o.body === undefined ? {} : { payload: o.body as object }),
    headers: {
      origin: ORIGIN,
      ...(o.cookie ? { cookie: `session=${o.cookie}` } : {}),
      ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}),
    },
  }) as unknown as Promise<Res>;
const problem = (r: Res) => [
  r.statusCode,
  r.json().error?.fields?.map((f: any) => `${f.name}:${f.reason}`),
];

let phoneSeq = 0;
const nextPhone = () => `+216237${String(10000 + ++phoneSeq)}`;
const drain = async () => {
  for (let i = 0; i < 6; i += 1) await runSmsOutbox(workerDb, sms);
};

type Company = { id: string; admin: string; cookie: string };
async function company(): Promise<Company> {
  const id = (
    await one("insert into core.companies (legal_name) values ('Societe Fictive') returning id")
  ).id as string;
  const admin = (
    await one(
      `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at)
       values ('merchant', 'merchant', 'Gerante Fictive', $1, now()) returning id`,
      [nextPhone()],
    )
  ).id as string;
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [id, admin],
  );
  return { id, admin, cookie: await signIn(admin, false) };
}

type Member = { id: string; name: string; phone: string; email: string };
/** An account nobody has signed in to, brought back into the company through the route (0076), so the stored answer of the invite is there. */
async function invited(c: Company): Promise<Member> {
  const phone = nextPhone();
  const name = `Membre Efface${phoneSeq}`;
  const email = `efface${phoneSeq}@example.test`;
  const id = (
    await one(
      "insert into core.accounts (kind, role, full_name, phone_e164, email) values ('merchant', 'merchant', $1, $2, $3) returning id",
      [name, phone, email],
    )
  ).id as string;
  await q(
    "insert into core.company_members (company_id, account_id, role, removed_at) values ($1, $2, 'user', now())",
    [c.id, id],
  );
  const res = await call("POST", "/v1/me/team", {
    cookie: c.cookie,
    body: { name, phone, email, role: "user" },
  });
  expect(res.statusCode, res.body).toBe(201);
  expect(res.json().account_id).toBe(id);
  return { id: res.json().account_id as string, name, phone, email };
}
/** An invited person who then used the account (a password and a proved phone). */
async function activated(c: Company): Promise<Member> {
  const m = await invited(c);
  await q("update core.accounts set password_hash = 'x', phone_verified_at = now() where id = $1", [
    m.id,
  ]);
  return m;
}
/** The phone proved by a code read to staff for a phone order (0171). */
async function provePhone(phone: string): Promise<void> {
  const sent = await call("POST", "/v1/customer-phone-checks", {
    cookie: cookies.agent,
    body: { phone, locale: "fr" },
  });
  expect(sent.statusCode, sent.body).toBeLessThan(300);
  await drain();
  const proved = await call("POST", "/v1/customer-phone-checks/verify", {
    cookie: cookies.agent,
    body: { phone, locale: "fr", code: sms.codeFor(phone) },
  });
  expect(proved.statusCode, proved.body).toBe(200);
}
const remove = async (c: Company, id: string) => {
  const res = await call("DELETE", `/v1/me/team/${id}`, { cookie: c.cookie });
  expect(res.statusCode, res.body).toBe(204);
};
async function former(c: Company): Promise<Member> {
  const m = await activated(c);
  await remove(c, m.id);
  return m;
}

/** An order of the company created by `by`, written as it is kept. */
async function order(companyId: string, by: string, status = "delivered"): Promise<string> {
  const address = async () =>
    (
      await one(
        `insert into core.addresses (owner_company_id, label, line, landmark, archived_at)
         values ($1, 'Depot', 'Rue du Test 1', '', now()) returning id`,
        [companyId],
      )
    ).id as string;
  const recipient = (
    await one(
      `insert into core.recipients (owner_company_id, name, phone_e164, address_id, archived_at)
       values ($1, 'Destinataire Test', '+21620000078', $2, now()) returning id`,
      [companyId, await address()],
    )
  ).id as string;
  return (
    await one(
      `insert into core.orders (tracking_number, owner_company_id, created_by, service, payment_mode, freight_payer, total_millimes,
                                pickup_address_id, recipient_id, status, delivery_instructions)
       values ($1, $2, $3, 'standard', 'cashPickup', 'sender', 5000, $4, $5, $6, 'Sonner') returning id`,
      [
        `FG-Q${String(++phoneSeq).padStart(3, "0")}-0000`,
        companyId,
        by,
        await address(),
        recipient,
        status,
      ],
    )
  ).id as string;
}
/** A monthly invoice; without a company it is the person's own debt. */
async function invoice(customer: string, companyId: string | null): Promise<void> {
  await q(
    `insert into gestion.invoices (number, customer_id, company_id, issued_at, net_millimes, total_millimes, due_millimes, buyer_name,
                                   period, due_on)
     values ($1, $2, $3, '2026-01-02T08:00:00Z', 5000, 5000, 5000, 'Societe Fictive', '2025-12', '2026-01-10')`,
    [`FAC-2026-88${String(10000 + ++phoneSeq)}`, customer, companyId],
  );
}

const close = (companyId: string, accountId: string, cookie: string | undefined = cookies.admin) =>
  call("POST", `/v1/customer-records/${companyId}/former-members/${accountId}/close`, { cookie });
const record = async (id: string, role = "admin") => {
  const res = await call("GET", `/v1/customer-records/${id}`, { cookie: cookies[role] });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const identity = (id: string) =>
  one(
    `select status, full_name, phone_e164, email, password_hash, google_sub, phone_verified_at from core.accounts where id = $1`,
    [id],
  );
const erased = {
  status: "closed",
  full_name: null,
  phone_e164: null,
  email: null,
  password_hash: null,
  google_sub: null,
  phone_verified_at: null,
};
const audits = async (id: string) =>
  (
    await q(
      `select actor_id, actor_role, action, entity, entity_id, details from gestion.audit_events
        where entity_id = $1 and action = 'customer.member_account_closed'`,
      [id],
    )
  ).rows;
const inviteAnswers = async (companyId: string, accountId: string) =>
  Number(
    (
      await one(
        "select count(*) as n from core.idempotency_keys where account_id = $1 and body ->> 'account_id' = $2",
        [companyId, accountId],
      )
    ).n,
  );
/** Everything a refusal must leave as it was. */
const state = async (c: Company, id: string) => ({
  account: await identity(id),
  answers: await inviteAnswers(c.id, id),
  audits: await audits(id),
});
const books = async (companyId: string) => ({
  orders: (
    await q("select o::text as row from core.orders o where owner_company_id = $1 order by id", [
      companyId,
    ])
  ).rows,
  invoices: (
    await q("select i::text as row from gestion.invoices i where company_id = $1 order by id", [
      companyId,
    ])
  ).rows,
});

describe("QH2 R105 closeFormerMember", () => {
  it("QH2 R105 T37: an admin closes a removed person: identity erased, session refused, the phone signs up again, books kept", async () => {
    const c = await company();
    const m = await activated(c);
    const session = await signIn(m.id, false);
    await order(c.id, m.id);
    await invoice(m.id, c.id);
    await remove(c, m.id);
    expect(await inviteAnswers(c.id, m.id)).toBe(1);
    const before = await books(c.id);
    expect(before.orders).toHaveLength(1);
    expect(before.invoices).toHaveLength(1);

    const res = await close(c.id, m.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ id: c.id, former_members: [] });
    expect(await identity(m.id)).toEqual(erased);
    expect((await call("GET", "/v1/me", { cookie: session })).statusCode).toBe(401);
    // the API ended the sessions itself: none is left to destroy
    expect(await new SessionStore(redis).destroyAll(m.id)).toBe(0);
    expect(await books(c.id)).toEqual(before);
    expect(await inviteAnswers(c.id, m.id)).toBe(0);
    const lines = await audits(m.id);
    expect(lines).toEqual([
      {
        actor_id: staff.admin,
        actor_role: "admin",
        action: "customer.member_account_closed",
        entity: "account",
        entity_id: m.id,
        details: { company_id: c.id },
      },
    ]);
    for (const personal of [m.name, m.phone, m.email])
      expect(JSON.stringify(lines)).not.toContain(personal);

    const sent = await call("POST", "/v1/phone-checks", {
      body: { phone: m.phone, purpose: "signUp" },
    });
    expect(sent.statusCode, sent.body).toBe(202);
    await drain();
    const proof = await call("POST", "/v1/phone-checks/verify", {
      body: { phone: m.phone, purpose: "signUp", code: sms.codeFor(m.phone) },
    });
    const signUp = await call("POST", "/v1/accounts", {
      body: {
        kind: "customer",
        name: "Nouvelle Cliente",
        phone: m.phone,
        phone_check_id: proof.json().phone_check_id,
        password: PASSWORD,
        locale: "fr",
        terms_accepted: true,
      },
    });
    expect(signUp.statusCode, signUp.body).toBe(201);
  });

  it("QH2 R105: a person invited, never signed in, whose phone was proved by a phone-order code, is listed then closed", async () => {
    const c = await company();
    const m = await invited(c);
    await provePhone(m.phone);
    await remove(c, m.id);
    // the removal keeps the identity: the phone is proved
    expect(await identity(m.id)).toMatchObject({ status: "active", phone_e164: m.phone });
    expect((await record(c.id)).former_members).toEqual([
      {
        account_id: m.id,
        name: m.name,
        phone: m.phone,
        email: m.email,
        removed_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      },
    ]);
    expect((await close(c.id, m.id)).statusCode).toBe(200);
    expect(await identity(m.id)).toEqual(erased);
  });

  it("QH2 R105 RV-18: invited, phone proved, removed, closed: no text or jsonb column keeps the name, phone or e-mail", async () => {
    const c = await company();
    const m = await invited(c);
    await provePhone(m.phone);
    await remove(c, m.id);
    await drain();
    const hits = await identityScan(async (text, values) => (await q(text, values)).rows);
    const needles = [m.name, m.phone.slice(-8), m.email];
    // CONTROL: each is stored before the close, so the empty scans below are not blind.
    for (const needle of needles) expect(await hits(needle), needle).not.toEqual([]);
    expect((await close(c.id, m.id)).statusCode).toBe(200);
    await drain();
    for (const needle of needles) expect(await hits(needle), needle).toEqual([]);
  });

  it("QH2 R105: the definer itself refuses a non-admin whatever the session settings claim (42501); nothing is written", async () => {
    const c = await company();
    const m = await former(c);
    const before = await state(c, m.id);
    for (const [who, actor] of [
      ["a stored agent", staff.agent!],
      ["a company admin", c.admin],
    ] as const) {
      const client = new pg.Client({ connectionString: testDb.url("fastgo_app") });
      await client.connect();
      try {
        await client.query("begin");
        await client.query(
          "select set_config('app.user_id', $1, true), set_config('app.company_id', $2, true), set_config('app.role', 'admin', true)",
          [actor, c.id],
        );
        await expect(
          client.query("select core.close_former_member($1::uuid, $2::uuid)", [c.id, m.id]),
          who,
        ).rejects.toMatchObject({ code: "42501" });
        // the refusal aborted the transaction: this ends it, and the state below is the stored one
        await client.query("commit");
      } finally {
        await client.end();
      }
      expect(await state(c, m.id), who).toEqual(before);
    }
  });

  it("QH2 R105: former_members lists the removed people, last removed first, to an admin only; a private customer has none", async () => {
    const c = await company();
    const first = await former(c);
    const second = await former(c);
    await activated(c); // still a member
    expect((await record(c.id)).former_members.map((f: any) => f.account_id)).toEqual([
      second.id,
      first.id,
    ]);
    for (const role of RECORD_READERS)
      expect((await record(c.id, role)).former_members, role).toBeNull();
    const person = await account(testDb, "individual");
    expect((await record(person)).former_members).toEqual([]);
  });

  it("QH2 R105: 409 stillMember for a member of a company, this one or another; nothing is written", async () => {
    const c = await company();
    const still = await activated(c);
    const moved = await former(c);
    const other = await company();
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'user')",
      [other.id, moved.id],
    );
    for (const m of [still, moved]) {
      const before = await state(c, m.id);
      expect(problem(await close(c.id, m.id))).toEqual([409, ["account_id:stillMember"]]);
      expect(await state(c, m.id)).toEqual(before);
    }
    expect((await record(c.id)).former_members).toEqual([]);
  });

  it("QH2 R105: 404 for a person never a member of the company and for an unknown company", async () => {
    const c = await company();
    const other = await company();
    const theirs = await former(other);
    for (const [companyId, accountId] of [
      [c.id, theirs.id],
      [c.id, randomUUID()],
      [c.id, staff.agent!],
      [randomUUID(), theirs.id],
    ] as const)
      expect((await close(companyId, accountId)).statusCode).toBe(404);
    expect(await identity(theirs.id)).toMatchObject({ status: "active", phone_e164: theirs.phone });
  });

  it("QH2 R105: a second close is 409 closed, with one audit line", async () => {
    const c = await company();
    const m = await former(c);
    expect((await close(c.id, m.id)).statusCode).toBe(200);
    expect(problem(await close(c.id, m.id))).toEqual([409, ["account_id:closed"]]);
    expect(await audits(m.id)).toHaveLength(1);
  });

  it.each([
    [
      "orders:activeOrder",
      async (c: Company, id: string) => void (await order(c.id, id, "received")),
    ],
    ["amount_due:amountDue", async (_: Company, id: string) => invoice(id, null)],
    [
      "claims:openClaim",
      async (c: Company, id: string) =>
        void (await q(
          "insert into core.tickets (order_id, opened_by, category, status) values ($1, $2, 'delay', 'open')",
          [await order(c.id, id), id],
        )),
    ],
  ])("QH2 R105: refused with %s, nothing is written", async (field, hold) => {
    const c = await company();
    const m = await former(c);
    await hold(c, m.id);
    const before = await state(c, m.id);
    expect(before.answers).toBe(1);
    expect(problem(await close(c.id, m.id))).toEqual([409, [field]]);
    expect(await state(c, m.id)).toEqual(before);
  });

  it("QH2 R105: admin only: every other role and a customer get 403, no session 401; nothing is written", async () => {
    const c = await company();
    const m = await former(c);
    const before = await state(c, m.id);
    for (const role of NOT_ADMINS)
      expect((await close(c.id, m.id, cookies[role])).statusCode, role).toBe(403);
    expect((await close(c.id, m.id, c.cookie)).statusCode).toBe(403);
    expect((await close(c.id, m.id, "")).statusCode).toBe(401);
    expect(await state(c, m.id)).toEqual(before);
  });
});
