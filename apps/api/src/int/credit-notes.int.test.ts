/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { claimsOptions } from "../claims/wiring.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { FakeScanner } from "../files/scan.ts";
import { Db } from "../db/index.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { seedFreightCash, account } from "./cash-seed.ts";
import { FlakyStore } from "./flaky-store.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// INV2 (FIN-04, R602 R603 R803, DR22 DR23 DR24, CC1): the credit notes over HTTP, against a real database and Redis. Customer service proposes,
// operations approves, the accountant issues. Scenario IDs: T24, CC1, R602, R603; the rights of the three routes are DR22-DR24 (rights-matrix.int.test.ts).

const ORIGIN = "https://gofast.example";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
/** R202: the store that can lose an answer, and how far the API and the store run ahead of the real clock. */
let store: FlakyStore;
const ahead = { api: 0, store: 0 };

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const now = () => new Date(Date.now() + ahead.api);
  store = new FlakyStore(appDb, () => Date.now() + ahead.api + ahead.store);
  const merged = mergeOptions(
    auth,
    invoicesOptions({ db: appDb, now }),
    claimsOptions({
      db: appDb,
      redis,
      attachments: { files: new MemoryFileStore(), scanner: new FakeScanner() },
    }),
  );
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: store,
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
const post = (url: string, body: unknown, cookie?: string, key: string = randomUUID()) =>
  app.inject({
    method: "POST",
    url,
    remoteAddress: "10.34.0.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      ...(cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {}),
      "idempotency-key": key,
    },
  });

const getReq = (url: string, cookie?: string) =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.34.0.1",
    headers: cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {},
  });

type Who = { id: string; cookie: string; company?: string; address?: string; recipient?: string };
async function signIn(id: string, role: string): Promise<string> {
  const customer = role === "individual" || role === "merchant";
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  const driver =
    role === "driver"
      ? {
          deviceId: (
            await q(
              `insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id`,
              [id, randomUUID().replace(/-/g, "").padEnd(43, "A")],
            )
          ).rows[0].id as string,
          bearer: false,
        }
      : undefined;
  return new SessionStore(redis).create(id, !customer, validFrom, driver);
}
async function person(role: string, company?: string): Promise<Who> {
  const id = await account(testDb, role);
  let companyId = company;
  if (role === "merchant") {
    companyId ??= (
      await q(
        `insert into core.companies (legal_name, tax_number) values ('Societe Fictive', 'TN-FAKE-77') returning id`,
      )
    ).rows[0].id as string;
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [companyId, id],
    );
  }
  return { id, cookie: await signIn(id, role), company: companyId };
}

/** An invoice of a delivered order of `who`, issued at `at` (the trigger does not run here: replica role; the real trigger is in invoices-db.int.test.ts). */
let seq = 0;
async function invoice(
  who: Who,
  at: string,
  over: { base?: number; vat?: number | null } = {},
): Promise<string> {
  const base = over.base ?? 10000;
  const company = who.company !== undefined;
  seq += 1;
  const id = (
    await q(
      `insert into core.orders (tracking_number, owner_account_id, owner_company_id, created_by, service, payment_mode, freight_payer,
                                total_millimes, lines, null_lines, pickup_address_id, recipient_id)
       values ($1, $2, $3, $4, 'standard', 'cashPickup', 'sender', $5, $6::jsonb, $7, $8, $9) returning id`,
      [
        `FG-V${String(seq).padStart(3, "0")}-0000`,
        company ? null : who.id,
        company ? who.company : null,
        who.id,
        base + (over.vat ?? 0),
        JSON.stringify([
          { kind: "base", millimes: base },
          { kind: "vat", millimes: over.vat ?? null },
          { kind: "stamp", millimes: null },
        ]),
        over.vat == null ? ["vat", "stamp"] : ["stamp"],
        who.address,
        who.recipient,
      ],
    )
  ).rows[0].id as string;
  await q("begin");
  await q("set local session_replication_role = replica");
  await q("update core.orders set status = 'delivered' where id = $1", [id]);
  await q("commit");
  return (await q("select gestion.issue_invoice($1, $2::timestamptz) as id", [id, at])).rows[0]
    .id as string;
}
/** A private customer with their own address and recipient (an order needs them, owned by the same account). */
async function customer(): Promise<Who> {
  const w = await person("individual");
  w.address = (
    await q(
      `insert into core.addresses (owner_account_id, line) values ($1, 'Rue Test') returning id`,
      [w.id],
    )
  ).rows[0].id;
  w.recipient = (
    await q(
      `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, 'Destinataire', '+21620000077', $2) returning id`,
      [w.id, w.address],
    )
  ).rows[0].id;
  return w;
}

const tunisYear = async (at = "now()") =>
  String(
    (await q(`select extract(year from ${at} at time zone 'Africa/Tunis')::int as y`)).rows[0].y,
  );
const noteOf = async (id: string) =>
  (await q("select * from gestion.credit_notes where id = $1", [id])).rows[0] as Json;
const invoiceRow = async (id: string) =>
  JSON.stringify((await q("select * from gestion.invoices where id = $1", [id])).rows[0]);
const codes = (r: { statusCode: number; json: () => any }) => [
  r.statusCode,
  r.json().error?.code,
  r.json().error?.fields?.[0]?.reason,
];

let sc: Who; // customer service
let ops: Who;
let cpt: Who;
let cust: Who;
beforeAll(async () => {
  sc = await person("customer_service");
  ops = await person("operations");
  cpt = await person("accountant");
  cust = await customer();
});
const propose = (invoice: string, total: number, reason = "erreur de tarif", who = sc) =>
  post("/v1/credit-notes", { invoice_id: invoice, total_millimes: total, reason }, who.cookie);
const approve = (id: string, who = ops) =>
  post(`/v1/credit-notes/${id}/approve`, undefined, who.cookie);
const issue = (id: string, who = cpt) =>
  post(`/v1/credit-notes/${id}/issue`, undefined, who.cookie);
/** A credit note inserted by the owner in any state, by given people (for the cases the roles make impossible over HTTP). */
async function seedNote(
  invoice: string,
  s: { status: string; proposed: string; approved?: string; issued?: string; total?: number },
): Promise<string> {
  // The table is born proposed (the guard refuses anything else, the owner included): go through the same updates as the definers.
  const id = (
    await q(
      `insert into gestion.credit_notes (invoice_id, total_millimes, reason, proposed_by, proposed_at) values ($1, $2, 'motif', $3, now()) returning id`,
      [invoice, s.total ?? 100, s.proposed],
    )
  ).rows[0].id as string;
  if (s.status === "proposed") return id;
  await q(
    "update gestion.credit_notes set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
    [id, s.approved ?? null],
  );
  if (s.status === "approved") return id;
  const number = `AV-2020-${String(++seq).padStart(7, "0")}`;
  await q(
    "update gestion.credit_notes set status = 'issued', issued_by = $2, issued_at = now(), number = $3 where id = $1",
    [id, s.issued ?? null, number],
  );
  return id;
}

describe("T24: the three steps of a credit note", () => {
  it("T24: the invoice stays unchanged and the linked credit note is approved by another person", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    const before = await invoiceRow(inv);
    const p = await propose(inv, 4000, "  article abîmé  ");
    expect(p.statusCode, p.body).toBe(201);
    expect(p.json()).toMatchObject({
      status: "proposed",
      number: null,
      invoice_id: inv,
      total_millimes: 4000,
      reason: "article abîmé",
      proposed_by: sc.id,
      approved_by: null,
      issued_by: null,
    });
    expect(p.json().invoice_number).toMatch(/^FAC-\d{4}-\d{7}$/);
    const a = await approve(p.json().id);
    expect(a.statusCode, a.body).toBe(200);
    expect(a.json()).toMatchObject({ status: "approved", number: null, approved_by: ops.id });
    expect(a.json().approved_by).not.toBe(a.json().proposed_by);
    const i = await issue(p.json().id);
    expect(i.statusCode, i.body).toBe(200);
    expect(i.json()).toMatchObject({ status: "issued", issued_by: cpt.id });
    expect(i.json().number).toBe(
      `AV-${await tunisYear(`'${i.json().issued_at}'::timestamptz`)}-${i.json().number.slice(-7)}`,
    );
    // R602: the invoice keeps its amounts and its number; only the settlement (INV3, migration 0067) moves: 4000 credited, 6000 due, partial.
    const after = JSON.parse(await invoiceRow(inv));
    const was = JSON.parse(before);
    expect({ ...after, due_millimes: was.due_millimes, status: was.status }).toEqual(was);
    expect(after).toMatchObject({ due_millimes: "6000", status: "partial" });
  });

  it("DR22 DR23 DR24: each route refuses the other roles (403) and an anonymous call (401)", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    const n = await seedNote(inv, { status: "proposed", proposed: sc.id });
    expect((await propose(inv, 10, "x", ops)).statusCode).toBe(403);
    expect((await approve(n, sc)).statusCode).toBe(403);
    expect((await approve(n, cust)).statusCode).toBe(403);
    expect((await issue(n, ops)).statusCode).toBe(403);
    expect((await post(`/v1/credit-notes/${n}/approve`, undefined)).statusCode).toBe(401);
  });
});

describe("CC1: three different people", () => {
  it("CC1: the proposer cannot approve (403 SAME_ACTOR proposedBySelf), the approver cannot issue (approvedBySelf)", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    // Over HTTP the roles differ, so the same person is seeded: operations proposed it (proposed, then already approved by another).
    const proposed = await seedNote(inv, { status: "proposed", proposed: ops.id });
    expect(codes(await approve(proposed))).toEqual([403, "SAME_ACTOR", "proposedBySelf"]);
    const approvedAlready = await seedNote(inv, {
      status: "approved",
      proposed: ops.id,
      approved: sc.id,
    });
    // checked BEFORE the state: the proposer is refused as a person, not told the state.
    expect(codes(await approve(approvedAlready))).toEqual([403, "SAME_ACTOR", "proposedBySelf"]);
    const byAccountant = await seedNote(inv, {
      status: "approved",
      proposed: sc.id,
      approved: cpt.id,
    });
    expect(codes(await issue(byAccountant))).toEqual([403, "SAME_ACTOR", "approvedBySelf"]);
    const proposedByAccountant = await seedNote(inv, {
      status: "approved",
      proposed: cpt.id,
      approved: ops.id,
    });
    expect(codes(await issue(proposedByAccountant))).toEqual([403, "SAME_ACTOR", "proposedBySelf"]);
    // before the state too: a note that is only proposed, by the accountant
    const stillProposed = await seedNote(inv, { status: "proposed", proposed: cpt.id });
    expect(codes(await issue(stillProposed))).toEqual([403, "SAME_ACTOR", "proposedBySelf"]);
    for (const id of [proposed, approvedAlready, byAccountant, proposedByAccountant, stillProposed])
      expect((await noteOf(id)).status).not.toBe("issued");
  });

  it("CC1: the table itself refuses an approver who proposed and an issuer who proposed or approved", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    const bad = (s: Parameters<typeof seedNote>[1]) =>
      seedNote(inv, s).then(
        () => "ok",
        (e: { constraint?: string }) => e.constraint,
      );
    expect(await bad({ status: "approved", proposed: sc.id, approved: sc.id })).toBe(
      "credit_notes_other_approver",
    );
    expect(await bad({ status: "issued", proposed: sc.id, approved: ops.id, issued: ops.id })).toBe(
      "credit_notes_other_issuer",
    );
    expect(await bad({ status: "issued", proposed: sc.id, approved: ops.id, issued: sc.id })).toBe(
      "credit_notes_other_issuer",
    );
  });
});

describe("the refusals of the contract", () => {
  it("exceedsInvoice: more than the invoice's total less every other credit note (any status) is 422 on total_millimes, nothing written", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z"); // total 10000
    const first = await propose(inv, 6000);
    expect(first.statusCode).toBe(201);
    const over = await propose(inv, 4001);
    expect(codes(over)).toEqual([422, "RULE_REFUSED", "exceedsInvoice"]);
    expect(over.json().error.fields[0].name).toBe("total_millimes");
    expect(codes(await propose(inv, 10001))).toEqual([422, "RULE_REFUSED", "exceedsInvoice"]);
    // a proposed one counts as much as an issued one
    expect((await propose(inv, 4000)).statusCode).toBe(201);
    expect(codes(await propose(inv, 1))).toEqual([422, "RULE_REFUSED", "exceedsInvoice"]);
    expect(
      (await q("select count(*)::int as n from gestion.credit_notes where invoice_id = $1", [inv]))
        .rows[0].n,
    ).toBe(2);
  });

  it("exceedsInvoice: two proposals at once never go over the total", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    const both = await Promise.all([propose(inv, 6000), propose(inv, 6000)]);
    const ok = both.filter((r) => r.statusCode === 201).length;
    expect(ok).toBe(1);
    const losers = both.filter((r) => r.statusCode !== 201);
    expect(losers).toHaveLength(1);
    expect(codes(losers[0]!)).toEqual([422, "RULE_REFUSED", "exceedsInvoice"]);
    expect(
      Number(
        (
          await q(
            "select coalesce(sum(total_millimes), 0)::text as t from gestion.credit_notes where invoice_id = $1",
            [inv],
          )
        ).rows[0].t,
      ),
    ).toBeLessThanOrEqual(10000);
  });

  it("reasonRequired: a reason blank after trimming is 422 on reason; the service answers it before the database (so before a 404 for an unknown invoice); 0 millimes is 400", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    expect(codes(await propose(inv, 100, "   "))).toEqual([422, "RULE_REFUSED", "reasonRequired"]);
    expect(codes(await propose(inv, 100, " \t\n "))).toEqual([
      422,
      "RULE_REFUSED",
      "reasonRequired",
    ]);
    expect(codes(await propose(randomUUID(), 100, "   "))).toEqual([
      422,
      "RULE_REFUSED",
      "reasonRequired",
    ]);
    expect((await propose(randomUUID(), 100, "ok")).statusCode).toBe(404);
    expect((await propose(inv, 0)).statusCode).toBe(400);
    expect((await propose(inv, 100, "a\u0000b")).statusCode).toBe(400);
  });

  it("404: an unknown invoice and an unknown credit note", async () => {
    expect((await propose(randomUUID(), 100)).statusCode).toBe(404);
    expect((await approve(randomUUID())).statusCode).toBe(404);
    expect((await issue(randomUUID())).statusCode).toBe(404);
  });

  it("notProposed: approving a credit note that is already approved or issued is 409 STATE_CONFLICT", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    const id = (await propose(inv, 100)).json().id as string;
    expect((await approve(id)).statusCode).toBe(200);
    expect(codes(await approve(id))).toEqual([409, "STATE_CONFLICT", "notProposed"]);
    expect((await issue(id)).statusCode).toBe(200);
    expect(codes(await approve(id))).toEqual([409, "STATE_CONFLICT", "notProposed"]);
  });

  it("notApproved: issuing a proposed or an issued credit note is 409 STATE_CONFLICT", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    const id = (await propose(inv, 100)).json().id as string;
    expect(codes(await issue(id))).toEqual([409, "STATE_CONFLICT", "notApproved"]);
    await approve(id);
    expect((await issue(id)).statusCode).toBe(200);
    expect(codes(await issue(id))).toEqual([409, "STATE_CONFLICT", "notApproved"]);
  });

  it("R202 KEY_REUSED/replay: the same key and body answers the same 201 with no second row; the same key with another body is 409 KEY_REUSED", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    const key = randomUUID();
    const body = { invoice_id: inv, total_millimes: 500, reason: "doublon" };
    const one = await post("/v1/credit-notes", body, sc.cookie, key);
    const two = await post("/v1/credit-notes", body, sc.cookie, key);
    expect([one.statusCode, two.statusCode]).toEqual([201, 201]);
    expect(two.json()).toEqual(one.json());
    expect(
      (await q("select count(*)::int as n from gestion.credit_notes where invoice_id = $1", [inv]))
        .rows[0].n,
    ).toBe(1);
    const other = await post("/v1/credit-notes", { ...body, total_millimes: 501 }, sc.cookie, key);
    expect(codes(other).slice(0, 2)).toEqual([409, "KEY_REUSED"]);
    const k2 = randomUUID();
    const id = one.json().id as string;
    const a1 = await post(`/v1/credit-notes/${id}/approve`, undefined, ops.cookie, k2);
    const a2 = await post(`/v1/credit-notes/${id}/approve`, undefined, ops.cookie, k2);
    expect([a1.statusCode, a2.statusCode]).toEqual([200, 200]);
    expect(a2.json()).toEqual(a1.json());
  });
});

/** The definers as one request of `who`, in a transaction the caller ends (to roll it back). */
async function asRole<T>(
  who: Who,
  role: string,
  work: (c: pg.Client) => Promise<T>,
  commit = true,
): Promise<T> {
  const c = new pg.Client({ connectionString: testDb.url("fastgo_app") });
  await c.connect();
  try {
    await c.query("begin");
    await c.query("select set_config('app.user_id', $1, true), set_config('app.role', $2, true)", [
      who.id,
      role,
    ]);
    const r = await work(c);
    await c.query(commit ? "commit" : "rollback");
    return r;
  } finally {
    await c.end();
  }
}

describe("R603: the numbers", () => {
  it("R603: AV numbers follow with no gap per Tunis year, a rolled-back issue gives its number back", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    // The year is the Tunis year of issued_at: 23:30 UTC on 31 Dec is already 1 Jan in Tunis (UTC+1).
    const at2031 = "2031-12-31T23:30:00Z";
    const at2032 = "2032-03-01T10:00:00Z";
    const ready = async () => {
      const id = await seedNote(inv, {
        status: "approved",
        proposed: sc.id,
        approved: ops.id,
        total: 1,
      });
      return id;
    };
    const issueAt = (id: string, at: string, commit = true) =>
      asRole(
        cpt,
        "accountant",
        async (c) => {
          await c.query("select gestion.issue_credit_note($1, $2::timestamptz)", [id, at]);
          return (await c.query("select number from gestion.credit_notes where id = $1", [id]))
            .rows[0].number as string;
        },
        commit,
      );
    const a = await ready();
    const b = await ready();
    const c = await ready();
    expect(await issueAt(a, at2031)).toBe("AV-2032-0000001");
    // a rolled-back issue gives its number back
    expect(await issueAt(b, at2031, false)).toBe("AV-2032-0000002");
    expect((await noteOf(b)).status).toBe("approved");
    expect(await issueAt(b, at2031)).toBe("AV-2032-0000002");
    expect(await issueAt(c, at2032)).toBe("AV-2032-0000003");
    // the counter of another year starts again at 1, and the invoices' counter is apart
    const d = await ready();
    expect(await issueAt(d, "2033-06-01T10:00:00Z")).toBe("AV-2033-0000001");
    const counters = (
      await q(
        "select kind, year, last_number from gestion.invoice_counters where year in (2032, 2033) order by kind, year",
      )
    ).rows;
    expect(counters).toEqual([
      { kind: "creditNote", year: 2032, last_number: 3 },
      { kind: "creditNote", year: 2033, last_number: 1 },
    ]);
  });
});

describe("R603: concurrency", () => {
  it("R603: concurrent issues get distinct, consecutive AV numbers", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    const ids: string[] = [];
    // #679: one connection, so one query at a time.
    for (let i = 0; i < 8; i += 1)
      ids.push(
        await seedNote(inv, { status: "approved", proposed: sc.id, approved: ops.id, total: 1 }),
      );
    const res = await Promise.all(ids.map((id) => issue(id)));
    expect(res.map((r) => r.statusCode)).toEqual(ids.map(() => 200));
    const nums = res.map((r) => Number(String(r.json().number).slice(-7))).sort((a, b) => a - b);
    expect(new Set(nums).size).toBe(ids.length);
    expect(nums.at(-1)! - nums[0]!).toBe(ids.length - 1);
    const year = await tunisYear();
    expect(res.every((r) => String(r.json().number).startsWith(`AV-${year}-`))).toBe(true);
  });
});

describe("R602: the guard on insert", () => {
  it("R602: the owner cannot insert a row that is not proposed", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    const ins = (cols: string, vals: string) =>
      q(
        `insert into gestion.credit_notes (invoice_id, total_millimes, reason, proposed_by, proposed_at, ${cols})
         values ($1, 1, 'm', $2, now(), ${vals})`,
        [inv, sc.id, ops.id, cpt.id].slice(
          0,
          vals.includes("$4") ? 4 : vals.includes("$3") ? 3 : 2,
        ),
      ).then(
        () => "ok",
        (e: { code?: string }) => e.code,
      );
    expect(await ins("status, approved_by, approved_at", "'approved', $3, now()")).toBe("23001");
    expect(
      await ins(
        "status, approved_by, approved_at, issued_by, issued_at, number",
        "'issued', $3, now(), $4, now(), 'AV-2020-0000001'",
      ),
    ).toBe("23001");
    expect(await ins("approved_by, approved_at", "$3, now()")).toBe("23001");
    expect(await ins("number", "'AV-2020-0000002'")).toBe("23001");
  });

  it("RV-23: an issued row with approved_by NULL is refused by the CHECKs (guard switched off in a rolled-back transaction)", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    await q("begin");
    try {
      await q("alter table gestion.credit_notes disable trigger credit_notes_guard");
      const r = await q(
        `insert into gestion.credit_notes (invoice_id, total_millimes, reason, status, proposed_by, proposed_at, issued_by, issued_at, number)
         values ($1, 1, 'm', 'issued', $2, now(), $3, now(), 'AV-2020-0000003')`,
        [inv, sc.id, cpt.id],
      ).then(
        () => "ok",
        (e: { code?: string }) => e.code,
      );
      expect(r).toBe("23514");
    } finally {
      await q("rollback");
    }
  });
});

describe("R602: an issued credit note never changes", () => {
  it("R602: an issued credit note never changes, never deleted (DB guard, also for the owner)", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    const id = (await propose(inv, 100)).json().id as string;
    await approve(id);
    await issue(id);
    const fails = (text: string, values: unknown[] = [id]) =>
      q(text, values).then(
        () => "ok",
        (e: { code?: string }) => e.code,
      );
    // the owner (the migrator) is refused too: 23001 restrict_violation
    expect(await fails("update gestion.credit_notes set total_millimes = 1 where id = $1")).toBe(
      "23001",
    );
    expect(await fails("update gestion.credit_notes set reason = 'autre' where id = $1")).toBe(
      "23001",
    );
    expect(await fails("update gestion.credit_notes set status = 'approved' where id = $1")).toBe(
      "23001",
    );
    expect(
      await fails("update gestion.credit_notes set number = 'AV-2026-9999999' where id = $1"),
    ).toBe("23001");
    expect(await fails("delete from gestion.credit_notes where id = $1")).toBe("23001");
    // 0069: a refund references the credit notes, so a lone TRUNCATE is refused by the foreign key (0A000); with the refunds in the list the guard answers
    // (and with entry_keys, 0098, which references the refunds)
    expect(
      await fails(
        "truncate gestion.credit_notes, gestion.refunds, gestion.entry_keys, gestion.ttn_submissions, gestion.ttn_resends",
        [],
      ),
    ).toBe("23001");
    // a step cannot be skipped, an approved one cannot change its amount
    const p = (await propose(inv, 100)).json().id as string;
    expect(
      await fails("update gestion.credit_notes set status = 'issued' where id = $1", [p]),
    ).toBe("23001");
    await approve(p);
    expect(
      await fails("update gestion.credit_notes set total_millimes = 5 where id = $1", [p]),
    ).toBe("23001");
    // the app login has no right to write at all
    const app = new pg.Client({ connectionString: testDb.url("fastgo_app") });
    await app.connect();
    try {
      await expect(app.query("update gestion.credit_notes set reason = 'x'")).rejects.toMatchObject(
        { code: "42501" },
      );
      await expect(app.query("delete from gestion.credit_notes")).rejects.toMatchObject({
        code: "42501",
      });
    } finally {
      await app.end();
    }
    expect((await noteOf(id)).status).toBe("issued");
  });
});

describe("INV5 DR25: listCreditNotes", () => {
  it("DR25 listCreditNotes: the five staff roles read, customers and other staff get 403", async () => {
    for (const role of ["management", "operations", "customer_service", "accountant", "admin"]) {
      const who = await person(role);
      const res = await getReq("/v1/credit-notes", who.cookie);
      expect([role, res.statusCode]).toEqual([role, 200]);
    }
    for (const role of ["agent", "logistics", "cashier", "driver", "individual", "merchant"]) {
      const who = await person(role);
      expect([role, (await getReq("/v1/credit-notes", who.cookie)).statusCode]).toEqual([
        role,
        403,
      ]);
    }
    expect((await getReq("/v1/credit-notes")).statusCode).toBe(401);
  });

  it("DR25 INV5: filters by invoice and status, newest proposal first, another invoice's proposal is not returned, pages by cursor", async () => {
    const a = await invoice(cust, "2026-12-02T09:00:00Z");
    const b = await invoice(cust, "2026-12-02T10:00:00Z");
    const first = (await propose(a, 100, "premier")).json();
    const second = (await propose(a, 200, "second")).json();
    const other = (await propose(b, 300, "autre facture")).json();
    await approve(second.id);
    const list = async (query: string) => {
      const r = await getReq(`/v1/credit-notes?${query}`, cpt.cookie);
      expect(r.statusCode, r.body).toBe(200);
      return r.json() as { items: Json[]; next_cursor: string | null };
    };
    const byInvoice = await list(`invoice_id=${a}`);
    expect(byInvoice.items.map((n) => n.id)).toEqual([second.id, first.id]);
    expect(byInvoice.items.map((n) => n.id)).not.toContain(other.id);
    expect(byInvoice.items[0]).toMatchObject({
      status: "approved",
      invoice_number: second.invoice_number,
    });
    expect(byInvoice.next_cursor).toBeNull();
    expect((await list(`invoice_id=${a}&status=proposed`)).items.map((n) => n.id)).toEqual([
      first.id,
    ]);
    expect(
      (await list(`invoice_id=${a}&status=proposed&status=approved`)).items.map((n) => n.id),
    ).toEqual([second.id, first.id]);
    expect((await list(`invoice_id=${a}&status=issued`)).items).toEqual([]);
    // pages: limit 1 follows the cursor to the next, then ends
    const p1 = await list(`invoice_id=${a}&limit=1`);
    expect(p1.items.map((n) => n.id)).toEqual([second.id]);
    expect(p1.next_cursor).not.toBeNull();
    const p2 = await list(`invoice_id=${a}&limit=1&cursor=${p1.next_cursor}`);
    expect(p2.items.map((n) => n.id)).toEqual([first.id]);
    expect(p2.next_cursor).toBeNull();
  });

  it("DR25 INV5: a bad status, a bad invoice id and a bad cursor answer 400", async () => {
    for (const query of ["status=nope", "invoice_id=not-a-uuid", "cursor=AAAA", "limit=0"]) {
      const r = await getReq(`/v1/credit-notes?${query}`, cpt.cookie);
      expect([query, r.statusCode, r.json().error?.code]).toEqual([
        query,
        400,
        "VALIDATION_FAILED",
      ]);
    }
  });
});

describe("BOR3 R802 R803: a credit note proposed from a claim", () => {
  const T = "2026-11-20T10:00:00Z";
  /** An invoiced order of `who` (total 10 000 unless `base`), its declared value, and a claim on it. */
  async function claimed(value: number | null, base = 10_000) {
    const inv = await invoice(cust, T, { base });
    const { order_id: order } = (
      await q("select order_id from gestion.invoice_lines where invoice_id = $1", [inv])
    ).rows[0] as Json;
    await q("update core.orders set declared_value_millimes = $2 where id = $1", [order, value]);
    return { inv, order: order as string, ref: await claimOn(order as string) };
  }
  const claimOn = async (order: string | null, category = "damage") =>
    (
      await q(
        "insert into core.tickets (order_id, opened_by, category) values ($1, $2, $3) returning ref",
        [order, order ? cust.id : null, category],
      )
    ).rows[0].ref as string;
  const from = (ref: string, inv: string, total: number) =>
    post(
      "/v1/credit-notes",
      { invoice_id: inv, total_millimes: total, reason: "colis abime", ticket_ref: ref },
      sc.cookie,
    );
  const creditOf = async (ref: string, who = sc) =>
    (await getReq(`/v1/tickets/${ref}/staff-view`, who.cookie)).json().credit as Json | null;
  const refusal = (r: Json) => [
    r.statusCode,
    r.json().error?.code,
    r.json().error?.fields?.[0]?.name,
    r.json().error?.fields?.[0]?.reason,
  ];
  const count = async (inv: string) =>
    Number(
      (await q("select count(*) as n from gestion.credit_notes where invoice_id = $1", [inv]))
        .rows[0].n,
    );

  it("DR22 T24: the claim shows the cap, the invoice and the note through its three steps", async () => {
    const { inv, ref } = await claimed(6_000);
    const number = (await q("select number from gestion.invoices where id = $1", [inv])).rows[0]
      .number as string;
    expect(await creditOf(ref)).toEqual({
      cap_millimes: 6_000,
      left_millimes: 6_000,
      invoices: [{ id: inv, number, creditable_millimes: 10_000 }],
      credit_notes: [],
    });
    // BO-12: each step of the note tells the open claim screens (`claim.changed`).
    const told = async () =>
      Number(
        (
          await q(
            `select count(*) as n from core.outbox
              where topic = 'live' and payload->>'name' = 'claim.changed' and payload->'data'->>'ticket_ref' = $1`,
            [ref],
          )
        ).rows[0].n,
      );
    const opened = await told();
    const sent = await from(ref, inv, 2_500);
    expect([sent.statusCode, sent.json().ticket_ref]).toEqual([201, ref]);
    expect(await told()).toBe(opened + 1);
    const id = sent.json().id as string;
    const seen = async () => {
      const c = (await creditOf(ref))!;
      return [c.left_millimes, c.invoices[0].creditable_millimes, c.credit_notes[0].status];
    };
    expect(await seen()).toEqual([3_500, 7_500, "proposed"]);
    expect((await approve(id)).json().ticket_ref).toBe(ref);
    expect(await seen()).toEqual([3_500, 7_500, "approved"]);
    const issued = await issue(id);
    expect(await seen()).toEqual([3_500, 7_500, "issued"]);
    expect(await told()).toBe(opened + 3);
    expect((await creditOf(ref))!.credit_notes).toEqual([
      {
        id,
        status: "issued",
        number: issued.json().number,
        invoice_id: inv,
        invoice_number: number,
        total_millimes: 2_500,
        proposed_at: sent.json().proposed_at,
      },
    ]);
    const listed = await getReq(`/v1/credit-notes?invoice_id=${inv}`, ops.cookie);
    expect(listed.json().items[0].ticket_ref).toBe(ref);
  });

  it("T48 R802: never more than the declared value over every claim of the order; 100 DT when none is declared; 0 is a cap of 0", async () => {
    const { inv, order, ref } = await claimed(6_000);
    const second = await claimOn(order);
    const cap = [422, "RULE_REFUSED", "total_millimes", "exceedsClaimCap"];
    expect(refusal(await from(ref, inv, 6_001))).toEqual(cap);
    expect((await from(ref, inv, 4_000)).statusCode).toBe(201);
    expect(refusal(await from(second, inv, 2_001))).toEqual(cap);
    expect(await creditOf(second)).toMatchObject({ left_millimes: 2_000, credit_notes: [] });
    expect((await from(second, inv, 2_000)).statusCode).toBe(201);
    expect(await count(inv)).toBe(2);
    // The invoice's own cap goes first, and a note with no claim does not use the claims' cap.
    const none = await claimed(null, 200_000);
    expect(await creditOf(none.ref)).toMatchObject({ cap_millimes: 100_000 });
    expect(refusal(await from(none.ref, none.inv, 200_001))[3]).toBe("exceedsInvoice");
    expect(refusal(await from(none.ref, none.inv, 100_001))).toEqual(cap);
    expect((await propose(none.inv, 50_000)).json().ticket_ref).toBeNull();
    expect(await creditOf(none.ref)).toMatchObject({ left_millimes: 100_000 });
    const zero = await claimed(0);
    expect(await creditOf(zero.ref)).toMatchObject({ cap_millimes: 0, left_millimes: 0 });
    expect(refusal(await from(zero.ref, zero.inv, 1))).toEqual(cap);
  });

  it("T48 R802: two proposals at once from two claims of one order never go over the cap", async () => {
    const { inv, order, ref } = await claimed(6_000);
    const second = await claimOn(order);
    const got = await Promise.all([from(ref, inv, 4_000), from(second, inv, 4_000)]);
    expect(got.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    expect(await count(inv)).toBe(1);
  });

  it("T48 R802: the cap also holds when the two proposals are on two invoices of the order", async () => {
    const { inv, order, ref } = await claimed(6_000);
    const second = await claimOn(order);
    const { inv: inv2 } = await claimed(6_000);
    // A second invoice that bills this order too (a return fee billed later, for example).
    await q("begin");
    await q("set local session_replication_role = replica");
    await q("update gestion.invoice_lines set order_id = $2 where invoice_id = $1", [inv2, order]);
    await q("commit");
    expect((await creditOf(ref))!.invoices).toHaveLength(2);
    const got = await Promise.all([from(ref, inv, 4_000), from(second, inv2, 4_000)]);
    expect(got.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    expect((await count(inv)) + (await count(inv2))).toBe(1);
  });

  it("R804 BO-12: an unknown claim, a contact request, another order's invoice and an archived claim are refused, nothing written", async () => {
    const { inv, order, ref } = await claimed(6_000);
    const elsewhere = await claimed(6_000);
    const invalid = [422, "RULE_REFUSED", "ticket_ref", "ticketInvalid"];
    expect(refusal(await from("T-999999", inv, 1))).toEqual(invalid);
    expect(refusal(await from(await claimOn(null, "contact"), inv, 1))).toEqual(invalid);
    expect(refusal(await from(elsewhere.ref, inv, 1))).toEqual([
      422,
      "RULE_REFUSED",
      "invoice_id",
      "invoiceNotOfOrder",
    ]);
    const close = (days: number) =>
      q(
        `update core.tickets set created_at = now() - interval '90 days', status = 'resolved',
                closed_at = now() - make_interval(days => $2), first_closed_at = now() - make_interval(days => $2) where ref = $1`,
        [ref, days],
      );
    const old = await claimOn(order);
    await q(
      `update core.tickets set created_at = now() - interval '90 days', status = 'resolved', closed_at = now() - interval '31 days' where ref = $1`,
      [old],
    );
    expect(refusal(await from(old, inv, 1))).toEqual([
      409,
      "STATE_CONFLICT",
      "ticket_ref",
      "archived",
    ]);
    expect(await count(inv)).toBe(0);
    await close(2);
    expect((await from(ref, inv, 1)).statusCode).toBe(201);
  });

  it("R601 R802 a loss claim on a paid lost order shows its invoice, and a credit note is proposed within the cap (PROVISIONAL)", async () => {
    const order = (
      await q(
        `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
                                  declared_value_millimes, pickup_address_id, recipient_id)
         values ('FG-W002-0000', $1, $1, 'standard', 'cashPickup', 'sender', 10000, 6000, $2, $3) returning id`,
        [cust.id, cust.address, cust.recipient],
      )
    ).rows[0].id as string;
    await seedFreightCash(testDb, order, 10_000);
    await q("update core.orders set status = 'lost' where id = $1", [order]);
    const ref = await claimOn(order, "loss");
    const credit = (await creditOf(ref))!;
    expect(credit).toMatchObject({
      cap_millimes: 6_000,
      left_millimes: 6_000,
      invoices: [{ creditable_millimes: 10_000 }],
    });
    const inv = credit.invoices[0].id as string;
    expect(refusal(await from(ref, inv, 6_001))[3]).toBe("exceedsClaimCap");
    const sent = await from(ref, inv, 6_000);
    expect([sent.statusCode, sent.json().ticket_ref]).toEqual([201, ref]);
  });

  it("DR25: agent and logistics see no credit, the five readers do; a contact request and an order with no invoice", async () => {
    const { order, ref } = await claimed(6_000);
    for (const role of ["agent", "logistics"])
      expect(await creditOf(ref, await person(role)), role).toBeNull();
    for (const role of ["management", "operations", "accountant", "admin"])
      expect(await creditOf(ref, await person(role)), role).toMatchObject({ cap_millimes: 6_000 });
    expect(await creditOf(await claimOn(null, "contact"))).toBeNull();
    const bare = (
      await q(
        `insert into core.orders (tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id)
         select 'FG-W001-0000', owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id
           from core.orders where id = $1 returning id`,
        [order],
      )
    ).rows[0].id as string;
    expect(await creditOf(await claimOn(bare))).toMatchObject({ invoices: [], credit_notes: [] });
  });

  it("R602: the claim of a credit note never changes (DB guard)", async () => {
    const { inv, order, ref } = await claimed(6_000);
    const id = (await from(ref, inv, 1)).json().id as string;
    const other = await claimOn(order);
    await expect(
      q(
        "update gestion.credit_notes set ticket_id = (select id from core.tickets where ref = $2) where id = $1",
        [id, other],
      ),
    ).rejects.toThrow(/never changes/);
  });
});

describe("R202: a keyed proposal gives one draft", () => {
  const send = (body: Json, key: string, who = sc) =>
    post("/v1/credit-notes", body, who.cookie, key);
  const body = (inv: string, over: Json = {}) => ({
    invoice_id: inv,
    total_millimes: 500,
    reason: "doublon",
    ...over,
  });
  const fresh = () => invoice(cust, "2026-12-01T09:00:00Z");
  const notes = async (inv: string) =>
    (await q("select count(*)::int as n from gestion.credit_notes where invoice_id = $1", [inv]))
      .rows[0].n as number;
  /** The answer kept for the key is gone (a lost COMMIT answer, a purge): only `gestion.entry_keys` can tell. */
  const loseKey = async (key: string) =>
    expect(
      (await q("delete from core.idempotency_keys where scope like '%|' || $1", [key])).rowCount,
    ).toBe(1);

  it("R202 complete() failing after the commit: the same key never makes a second draft, also after the 5 minute lock", async () => {
    const inv = await fresh();
    const key = randomUUID();
    store.failComplete = true;
    try {
      const one = await send(body(inv), key);
      expect(one.statusCode, one.body).toBe(201);
      ahead.store = 300_001;
      const two = await send(body(inv), key);
      expect([two.statusCode, two.json().id]).toEqual([201, one.json().id]);
      expect(await notes(inv)).toBe(1);
    } finally {
      store.failComplete = false;
      ahead.store = 0;
    }
  }, 90_000);

  it("R202 the key row lost, the same call again: 201 with the same draft, also once it was approved", async () => {
    const inv = await fresh();
    const key = randomUUID();
    const one = await send(body(inv, { total_millimes: 10000 }), key);
    expect(one.statusCode, one.body).toBe(201);
    await loseKey(key);
    // the whole invoice is already credited, and the reason is compared trimmed
    const two = await send(body(inv, { total_millimes: 10000, reason: "  doublon " }), key);
    expect([two.statusCode, two.json()]).toEqual([201, one.json()]);
    expect((await approve(one.json().id)).statusCode).toBe(200);
    await loseKey(key);
    const three = await send(body(inv, { total_millimes: 10000 }), key);
    expect([three.statusCode, three.json().id, three.json().status]).toEqual([
      201,
      one.json().id,
      "approved",
    ]);
    expect(await notes(inv)).toBe(1);
  });

  it("R202 the key row lost, the same key with other content: 409 KEY_REUSED, nothing written", async () => {
    const inv = await fresh();
    const other = await fresh();
    for (const over of [
      { total_millimes: 501 },
      { reason: "autre motif" },
      { ticket_ref: "T-999999" },
      { invoice_id: other },
    ]) {
      const key = randomUUID();
      expect((await send(body(inv, { total_millimes: 100 }), key)).statusCode).toBe(201);
      await loseKey(key);
      const res = await send(body(inv, { total_millimes: 100, ...over }), key);
      expect([over, res.statusCode, res.json().error?.code]).toEqual([over, 409, "KEY_REUSED"]);
    }
    expect([await notes(inv), await notes(other)]).toEqual([4, 0]);
  });

  it("R202 another key with the same body is a second draft", async () => {
    const inv = await fresh();
    const one = await send(body(inv), randomUUID());
    const two = await send(body(inv), randomUUID());
    expect([one.statusCode, two.statusCode]).toEqual([201, 201]);
    expect(two.json().id).not.toBe(one.json().id);
    expect(await notes(inv)).toBe(2);
  });

  it("R202 24 h later the key may be used again, before any purge", async () => {
    const inv = await fresh();
    const key = randomUUID();
    const one = await send(body(inv), key);
    ahead.api = 24 * 3_600_000 + 1000;
    try {
      const two = await send(body(inv), key);
      expect(two.statusCode, two.body).toBe(201);
      expect(two.json().id).not.toBe(one.json().id);
      expect(await notes(inv)).toBe(2);
    } finally {
      ahead.api = 0;
    }
  });

  it("R202 RV-21 the definer refuses a scope with no expiry, and another actor's use of a live scope", async () => {
    const inv = await fresh();
    const call = (who: Who, expires: string | null) =>
      asRole(who, "customer_service", (c) =>
        c.query(
          "select gestion.propose_credit_note($1, 100, 'motif', '2026-12-10T09:00:00Z', null, $2, $3::timestamptz)",
          [inv, `test|${inv}`, expires],
        ),
      );
    await expect(call(sc, null)).rejects.toMatchObject({ code: "22023" });
    expect(await notes(inv)).toBe(0);
    await call(sc, "2026-12-11T09:00:00Z");
    const second = await person("customer_service");
    await expect(call(second, "2026-12-11T09:00:00Z")).rejects.toMatchObject({ hint: "keyReused" });
    expect(await notes(inv)).toBe(1);
  });
});

// ---- ZA5 (FIN-03, R604, DR25): a refused credit note is sent again, and the tries are readable ----------------------------------------

/** An issued credit note of a fresh invoice. */
async function issuedNote(): Promise<{ inv: string; id: string }> {
  const inv = await invoice(cust, "2026-12-01T09:00:00Z");
  const id = (await propose(inv, 100)).json().id as string;
  await approve(id);
  expect((await issue(id)).statusCode).toBe(200);
  return { inv, id };
}
/** What the worker does: claimed, then answered. */
async function answered(id: string, to: "rejected" | "accepted" | "queued") {
  const set = (text: string) =>
    q(`update gestion.ttn_submissions set ${text} where credit_note_id = $1`, [id]);
  await set("status = 'sending', attempts = attempts + 1, teif = coalesce(teif, '<x/>')");
  if (to === "rejected") await set("status = 'rejected', reject_code = 'bad-credit'");
  else if (to === "accepted")
    await set(
      "status = 'accepted', ttn_reference = 'R', qr_payload = 'Q', accepted_at = '2026-12-02T08:00:00Z'",
    );
  else await set("status = 'queued', next_attempt_at = '2026-12-03T08:00:00Z'");
}
const resend = (id: string, who = cpt, key?: string) =>
  post(`/v1/credit-notes/${id}/resend`, undefined, who.cookie, key);
const resendsOf = async (id: string) =>
  (await q("select * from gestion.ttn_resends where credit_note_id = $1", [id])).rows;

describe("FIN-03 R604 DR25: the accountant sends a refused credit note again", () => {
  it("R604 200 queued with no refusal left; a replay with the same key answers the same, one resend kept", async () => {
    const { id } = await issuedNote();
    await answered(id, "rejected");
    const key = randomUUID();
    const r = await resend(id, cpt, key);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({
      id,
      status: "issued",
      el_fatoora: { status: "queued" },
      el_fatoora_sending: { attempts: 1, reject_code: null },
    });
    expect(r.json().el_fatoora_sending.next_attempt_at).toEqual(expect.any(String));
    const again = await resend(id, cpt, key);
    expect([again.statusCode, again.json()]).toEqual([200, r.json()]);
    expect(await resendsOf(id)).toEqual([
      expect.objectContaining({ number: 1, reject_code: "bad-credit", requested_by: cpt.id }),
    ]);
  });

  it("DR25 only the accountant", async () => {
    const { id } = await issuedNote();
    await answered(id, "rejected");
    for (const who of [sc, ops, cust]) expect((await resend(id, who)).statusCode).toBe(403);
    expect(await resendsOf(id)).toEqual([]);
  });

  it("R602 409 notRejected when not issued, waiting, accepted or already sent again; 404 unknown", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    const proposed = await seedNote(inv, { status: "proposed", proposed: sc.id });
    const waiting = (await issuedNote()).id;
    const accepted = (await issuedNote()).id;
    await answered(accepted, "accepted");
    const sent = (await issuedNote()).id;
    await answered(sent, "rejected");
    expect((await resend(sent)).statusCode).toBe(200);
    for (const id of [proposed, waiting, accepted, sent])
      expect(codes(await resend(id))).toEqual([409, "STATE_CONFLICT", "notRejected"]);
    expect(codes(await resend(randomUUID()))).toEqual([404, "NOT_FOUND", undefined]);
    expect(await resendsOf(sent)).toHaveLength(1);
  });

  it("R602 two resends at once: one 200 and one 409, one resend kept", async () => {
    const { id } = await issuedNote();
    await answered(id, "rejected");
    const [a, b] = await Promise.all([resend(id), resend(id)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect(await resendsOf(id)).toHaveLength(1);
  });
});

describe("FIN-03 R604: the tries are readable by staff", () => {
  it("R604 a credit note: null until issued, then attempts, the next try while queued, TTN's code while rejected", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    const p = await propose(inv, 100);
    expect(p.json().el_fatoora_sending).toBeNull();
    const id = p.json().id as string;
    await approve(id);
    const none = { attempts: 0, next_attempt_at: null, reject_code: null };
    expect((await issue(id)).json().el_fatoora_sending).toEqual(none);
    const read = async () =>
      (await getReq(`/v1/credit-notes?invoice_id=${inv}`, cpt.cookie)).json().items[0]
        .el_fatoora_sending;
    await answered(id, "queued");
    expect(await read()).toEqual({
      ...none,
      attempts: 1,
      next_attempt_at: "2026-12-03T08:00:00.000Z",
    });
    await answered(id, "rejected");
    expect(await read()).toEqual({ ...none, attempts: 2, reject_code: "bad-credit" });
  });

  it("R604 an invoice: staff read it (no row is no try), the customer's answer never has it", async () => {
    const inv = await invoice(cust, "2026-12-01T09:00:00Z");
    const detail = async (who: Who) => (await getReq(`/v1/invoices/${inv}`, who.cookie)).json();
    const none = { attempts: 0, next_attempt_at: null, reject_code: null };
    expect((await detail(cpt)).el_fatoora_sending).toEqual(none);
    await q(
      "update gestion.ttn_submissions set status = 'sending', attempts = 3, teif = '<x/>' where invoice_id = $1",
      [inv],
    );
    expect((await detail(cpt)).el_fatoora_sending).toEqual({ ...none, attempts: 3 });
    await q(
      "update gestion.ttn_submissions set status = 'rejected', reject_code = 'X1' where invoice_id = $1",
      [inv],
    );
    expect((await detail(cpt)).el_fatoora_sending).toEqual({
      ...none,
      attempts: 3,
      reject_code: "X1",
    });
    const theirs = await detail(cust);
    expect(theirs.id).toBe(inv);
    expect(theirs).not.toHaveProperty("el_fatoora_sending");
  });
});
