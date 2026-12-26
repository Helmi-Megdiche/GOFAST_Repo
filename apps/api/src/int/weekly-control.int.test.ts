/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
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
import type { Actor } from "../http/session.ts";
import type { Role } from "../http/spec.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { reportsOptions } from "../reports/wiring.ts";
import { account, asApp, individual, seedMission, seedOrder } from "./cash-seed.ts";
import { expectDbError, startRedis, startTestDb, type TestDb } from "./harness.ts";

// R706, T46 (slice RB1): the weekly control of management over HTTP, against a real database and Redis (needs Docker). The counts, payments,
// cancellations and credit notes are made by the real definers at fixed times; only the platform's payment (`cashSession`) and its
// cancellation (`cashCorrected`), dated by the database clock in 0067, are replayed as the owner. Week W is Monday 11 to Sunday 17 January 2027 in Africa/Tunis (UTC+1).

const ORIGIN = "https://gofast.example";
const NOW = "2027-01-20T11:00:00.000Z";
const W0 = "2027-01-04";
const W = "2027-01-11";
const W2 = "2027-01-18";
const BEFORE = "2027-01-10T22:59:59.999Z"; // Sunday 10, 23:59:59.999 in Tunis
const FIRST = "2027-01-10T23:00:00.000Z"; // Monday 11, 00:00
const LAST = "2027-01-17T22:59:59.999Z"; // Sunday 17, 23:59:59.999
const NEXT = "2027-01-17T23:00:00.000Z"; // Monday 18, 00:00
const MID = "2027-01-13T09:00:00.000Z";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows[0] as Record<string, any>;

type Json = Record<string, any>;
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const validator = (path: string, method: string) =>
  new Ajv2020({ strict: false, validateSchema: false, validateFormats: false }).compile({
    ...spec.paths[path][method].responses["200"].content["application/json"].schema,
    components: spec.components,
  });
const validWeek = validator("/v1/weekly-controls/{week}", "get");
const validCheck = validator("/v1/weekly-controls/{week}/check", "post");

const call = (method: "GET" | "POST", url: string, cookie?: string) =>
  app.inject({
    method,
    url,
    remoteAddress: "10.46.0.1",
    headers: {
      ...(cookie ? { cookie: `session=${cookie}` } : {}),
      ...(method === "POST" ? { origin: ORIGIN, "idempotency-key": randomUUID() } : {}),
    },
  });
const getWeek = (week: string, cookie?: string) =>
  call("GET", `/v1/weekly-controls/${week}`, cookie);
const checkWeek = (week: string, cookie?: string) =>
  call("POST", `/v1/weekly-controls/${week}/check`, cookie);

type Who = { id: string; cookie: string; name: string };
async function signIn(role: string): Promise<Who> {
  const id = await account(testDb, role);
  const { v, name } = await one(
    "select extract(epoch from sessions_valid_from)::text as v, full_name as name from core.accounts where id = $1",
    [id],
  );
  const driver =
    role === "driver"
      ? {
          deviceId: (
            await one(
              "insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id",
              [id, randomUUID().replace(/-/g, "").padEnd(43, "A")],
            )
          ).id as string,
          bearer: false,
        }
      : undefined;
  if (role === "merchant")
    await q(
      `with c as (insert into core.companies (legal_name) values ('Societe Fictive') returning id)
       insert into core.company_members (company_id, account_id, role) select c.id, $1, 'admin' from c`,
      [id],
    );
  const staff = role !== "individual" && role !== "merchant";
  const cookie = await new SessionStore(redis).create(id, staff, v as string, driver);
  return { id, cookie, name: name as string };
}

const OTHERS = [
  "individual",
  "merchant",
  "driver",
  "agent",
  "operations",
  "logistics",
  "customer_service",
  "accountant",
  "cashier",
  "admin",
];

let boss: Who;
let boss2: Who;
let accountant: Who;
let cashier: Who;
let support: Who;
let ops: Who;
let priv: Awaited<ReturnType<typeof individual>>;

const db = (who: Who, role: string, text: string, values: unknown[]) =>
  asApp(testDb, { user: who.id, role }, text, values);

const orderOf = (total: number) => seedOrder(testDb, {} as never, priv, { segment: "b2c", total });

/** A driver's session of one freight collection of `expected`, declared and counted at `at` with `counted`. */
async function counted(expected: number, amount: number, at: string, reason: string | null) {
  const driver = await signIn("driver");
  const order = await orderOf(expected);
  const mission = await seedMission(testDb, order.id, driver.id);
  const r = (
    await db(
      driver,
      "driver",
      "select gestion.record_cash_collection($1::uuid, $2::timestamptz, null) as r",
      [mission, "2027-01-02T09:00:00Z"],
    )
  )[0]!.r;
  const session = r.session_id as string;
  await db(
    driver,
    "driver",
    "select gestion.declare_cash_handover($1::uuid, 'open', $2::bigint, $3::timestamptz)",
    [session, amount, "2027-01-03T09:00:00Z"],
  );
  await db(
    cashier,
    "cashier",
    "select gestion.count_cash_session($1::uuid, 'declared', $2::bigint, $3, $4::timestamptz)",
    [session, amount, reason, at],
  );
  return { session, driver, order: order.id };
}

/** An invoice of the individual, made by the real trigger of 0063 when its order ends. */
async function invoiceOf(total: number): Promise<{ id: string; number: string }> {
  const order = await orderOf(total);
  await q("update core.orders set status = 'delivered' where id = $1", [order.id]);
  return (await one("select id, number from gestion.invoices where source_order_id = $1", [
    order.id,
  ])) as { id: string; number: string };
}

/** A payment entered and, when `at` is given, canceled by the accountant. */
async function payment(amount: number, reference: string, at: string | null, reason = "erreur") {
  const invoice = await invoiceOf(9000);
  const made = (
    await db(
      accountant,
      "accountant",
      "select gestion.create_payment($1::uuid, $2::bigint, 'transfer', $3, '2027-01-03', '2027-01-03T10:00:00Z') as r",
      [invoice.id, amount, reference],
    )
  )[0]!.r as Json;
  if (at !== null)
    await db(
      accountant,
      "accountant",
      "select gestion.cancel_payment($1::uuid, $2, $3::timestamptz)",
      [made.id, reason, at],
    );
  return { id: made.id as string, invoice };
}

/** A credit note taken as far as `until`, its last step at `at`. */
async function creditNote(total: number, until: "proposed" | "approved" | "issued", at: string) {
  const invoice = await invoiceOf(9000);
  const early = "2027-01-03T10:00:00Z";
  const id = (
    await db(
      support,
      "customer_service",
      "select gestion.propose_credit_note($1::uuid, $2::bigint, 'article abime', $3::timestamptz) as id",
      [invoice.id, total, until === "proposed" ? at : early],
    )
  )[0]!.id as string;
  if (until !== "proposed")
    await db(ops, "operations", "select gestion.approve_credit_note($1::uuid, $2::timestamptz)", [
      id,
      until === "approved" ? at : early,
    ]);
  if (until === "issued")
    await db(
      accountant,
      "accountant",
      "select gestion.issue_credit_note($1::uuid, $2::timestamptz)",
      [id, at],
    );
  const { number } = await one("select number from gestion.credit_notes where id = $1", [id]);
  return { id, invoice, number: number as string };
}

type Seeded = {
  gaps: Record<"before" | "first" | "last" | "next", Awaited<ReturnType<typeof counted>>>;
  zeroGap: string;
  payments: Record<"before" | "first" | "last" | "next", Awaited<ReturnType<typeof payment>>>;
  platform: { id: string; invoice: { id: string; number: string } };
  notes: Record<"before" | "first" | "last" | "next", Awaited<ReturnType<typeof creditNote>>>;
};
let s: Seeded;

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const reports = reportsOptions({ db: appDb, now: () => new Date(NOW) });
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: [...auth.controllers!, ...reports.controllers!],
      providers: [...auth.providers!, ...reports.providers!],
      idempotency: new DbIdempotencyStore(appDb),
    },
  );
  boss = await signIn("management");
  boss2 = await signIn("management");
  accountant = await signIn("accountant");
  cashier = await signIn("cashier");
  support = await signIn("customer_service");
  ops = await signIn("operations");
  priv = await individual(testDb);

  const gaps = {
    next: await counted(5000, 4000, NEXT, "lundi"),
    last: await counted(5000, 5750, LAST, "en trop"),
    first: await counted(5000, 4500, FIRST, "manque"),
    before: await counted(5000, 4000, BEFORE, "avant"),
  };
  const zeroGap = (await counted(5000, 5000, MID, null)).session;

  const payments = {
    before: await payment(1100, "VIR-AVANT", BEFORE),
    next: await payment(1400, "VIR-APRES", NEXT),
    last: await payment(1300, "VIR-DERNIER", LAST, "cheque rejete"),
    first: await payment(1200, "VIR-PREMIER", FIRST, "double saisie"),
  };
  await payment(1500, "VIR-VALIDE", null);

  // The cash of a driver on an order that is then invoiced: the platform enters the payment (0067), then cancels it as it does on a
  // corrected amount.
  const driver = await signIn("driver");
  const order = await orderOf(3000);
  const mission = await seedMission(testDb, order.id, driver.id);
  await db(
    driver,
    "driver",
    "select gestion.record_cash_collection($1::uuid, $2::timestamptz, null)",
    [mission, "2027-01-12T09:00:00Z"],
  );
  await q("update core.orders set status = 'delivered' where id = $1", [order.id]);
  const platform = await one(
    `select p.id, i.id as invoice_id, i.number from gestion.payments p join gestion.invoices i on i.id = p.invoice_id
      where i.source_order_id = $1 and p.source = 'cashSession'`,
    [order.id],
  );
  // The database dated the entry with its own clock: left there, it falls after MID from 13 January 2027 on. R608 freezes a payment, so its
  // day is set with the triggers off.
  await q("begin");
  await q("set local session_replication_role = replica");
  await q("update gestion.payments set entered_at = '2027-01-12T09:00:00Z' where id = $1", [
    platform.id,
  ]);
  await q("commit");
  await q(
    "update gestion.payments set canceled_at = $2, canceled_by = null, cancel_reason = 'cashCorrected' where id = $1",
    [platform.id, MID],
  );

  // Issued in time order, so the numbers follow the dates.
  const before = await creditNote(100, "issued", BEFORE);
  const first = await creditNote(200, "issued", FIRST);
  const last = await creditNote(300, "issued", LAST);
  const next = await creditNote(400, "issued", NEXT);
  await creditNote(500, "proposed", MID);
  await creditNote(600, "approved", MID);

  s = {
    gaps,
    zeroGap,
    payments,
    platform: { id: platform.id, invoice: { id: platform.invoice_id, number: platform.number } },
    notes: { before, first, last, next },
  };
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

type Counted = Awaited<ReturnType<typeof counted>>;
/** The driver's answer to the count (0035). */
const answer = (g: Counted, agree: boolean, reason: string | null, at: string) =>
  db(
    g.driver,
    "driver",
    "select gestion.confirm_cash_count($1::uuid, 'counted', $2::boolean, $3, $4::timestamptz)",
    [g.session, agree, reason, at],
  );
const decide = (who: Who, role: string, g: Counted, from: string, decision: string) =>
  db(who, role, "select gestion.resolve_cash_gap($1::uuid, $2, $3, 'motif', $4::timestamptz)", [
    g.session,
    from,
    decision,
    "2027-01-19T09:00:00Z",
  ]);

const week = async (day: string, cookie = boss.cookie): Promise<Json> => {
  const res = await getWeek(day, cookie);
  expect(res.statusCode, res.body).toBe(200);
  const body = res.json() as Json;
  expect(validWeek(body), JSON.stringify(validWeek.errors)).toBe(true);
  return body;
};
const marks = async () =>
  (await q("select * from gestion.weekly_checks order by week_start")).rows as Json[];
const audits = async () =>
  (
    await q(
      "select actor_id, actor_role, entity_id, details from gestion.audit_events where action = 'weeklyControlChecked' order by at",
    )
  ).rows as Json[];
const party = (w: Who) => ({ id: w.id, name: w.name });

describe("T46 R706: the lists of a week", () => {
  it("T46 R706: the three lists of a week with their amounts, people and dates; an unanswered gap of 0 and a note not issued are not listed", async () => {
    const res = await getWeek(W, boss.cookie);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = await week(W);
    const gap = (
      g: Awaited<ReturnType<typeof counted>>,
      at: string,
      amount: number,
      why: string,
    ) => ({
      session_id: g.session,
      driver: { id: g.driver.id, name: g.driver.name },
      counted_at: at,
      counted_by: party(cashier),
      expected_millimes: 5000,
      counted_millimes: amount,
      gap_millimes: amount - 5000,
      count_reason: why,
      driver_agreed: null,
      driver_confirmed_at: null,
      driver_reason: null,
      settled_without_driver: false,
      status: "counted",
      escalation: null,
      resolution: null,
    });
    const canceled = (
      p: Awaited<ReturnType<typeof payment>>,
      amount: number,
      reference: string,
      at: string,
      reason: string,
    ) => ({
      payment_id: p.id,
      invoice_id: p.invoice.id,
      invoice_number: p.invoice.number,
      amount_millimes: amount,
      method: "transfer",
      reference,
      paid_on: "2027-01-03",
      entered_by: party(accountant),
      canceled_at: at,
      canceled_by: party(accountant),
      cancel_reason: reason,
    });
    const note = (n: Awaited<ReturnType<typeof creditNote>>, total: number, at: string) => ({
      credit_note_id: n.id,
      number: n.number,
      invoice_id: n.invoice.id,
      invoice_number: n.invoice.number,
      total_millimes: total,
      reason: "article abime",
      proposed_by: party(support),
      approved_by: party(ops),
      issued_by: party(accountant),
      issued_at: at,
    });
    expect(body).toMatchObject({
      week_start: W,
      week_end: "2027-01-17",
      generated_at: NOW,
      ended: true,
      check: null,
    });
    expect(body.cash_gaps).toEqual([
      gap(s.gaps.first, FIRST, 4500, "manque"),
      gap(s.gaps.last, LAST, 5750, "en trop"),
    ]);
    expect(body.cash_gaps.map((g: Json) => g.session_id)).not.toContain(s.zeroGap);
    expect(body.canceled_payments).toEqual([
      canceled(s.payments.first, 1200, "VIR-PREMIER", FIRST, "double saisie"),
      {
        payment_id: s.platform.id,
        invoice_id: s.platform.invoice.id,
        invoice_number: s.platform.invoice.number,
        amount_millimes: 3000,
        method: "cash",
        reference: expect.toSatisfy((v: unknown) => v === null || typeof v === "string"),
        paid_on: "2027-01-12",
        entered_by: null,
        canceled_at: MID,
        canceled_by: null,
        cancel_reason: "cashCorrected",
      },
      canceled(s.payments.last, 1300, "VIR-DERNIER", LAST, "cheque rejete"),
    ]);
    expect(body.credit_notes).toEqual([
      note(s.notes.first, 200, FIRST),
      note(s.notes.last, 300, LAST),
    ]);
  });

  it("T46 R706: Sunday 23:59:59.999 and Monday 00:00 in Tunis fall in their own week, for each of the three kinds", async () => {
    for (const [day, key, ended] of [
      [W0, "before", true],
      [W2, "next", false],
    ] as const) {
      const body = await week(day);
      expect(body.ended, day).toBe(ended);
      expect(body.cash_gaps.map((g: Json) => g.session_id)).toEqual([s.gaps[key].session]);
      expect(body.canceled_payments.map((p: Json) => p.payment_id)).toEqual([s.payments[key].id]);
      expect(body.credit_notes.map((n: Json) => n.credit_note_id)).toEqual([s.notes[key].id]);
    }
    const empty = await week("2026-03-02");
    expect([empty.cash_gaps, empty.canceled_payments, empty.credit_notes]).toEqual([[], [], []]);
  });

  it("T46 R706: recent_weeks holds the 26 last ended weeks, newest first, with their items, whatever the week asked", async () => {
    const { recent_weeks: recent } = await week("2026-03-02");
    expect(recent).toHaveLength(26);
    expect(recent[0]).toEqual({ week_start: W, items: 7, check: null });
    expect(recent[1]).toEqual({ week_start: W0, items: 3, check: null });
    expect(recent[25].week_start).toBe("2026-07-20");
    expect(recent.slice(2).every((w: Json) => w.items === 0 && w.check === null)).toBe(true);
    expect((await week(W2)).recent_weeks).toEqual(recent);
  });

  it("T46 R706: the gap follows its resolution and escalation", async () => {
    await db(
      s.gaps.before.driver,
      "driver",
      "select gestion.confirm_cash_count($1::uuid, 'counted', false, 'je conteste', $2::timestamptz)",
      [s.gaps.before.session, "2027-01-11T09:00:00Z"],
    );
    await db(
      accountant,
      "accountant",
      "select gestion.resolve_cash_gap($1::uuid, 'gapPending', 'unjustified', 'ecart injustifie', $2::timestamptz)",
      [s.gaps.before.session, "2027-01-12T09:00:00Z"],
    );
    const [gap] = (await week(W0)).cash_gaps;
    expect(gap).toMatchObject({
      status: "escalated",
      resolution: null,
      escalation: {
        decision: "unjustified",
        reason: "ecart injustifie",
        by: party(accountant),
        at: "2027-01-12T09:00:00.000Z",
      },
    });
  });

  it("T46 R706: a week that is not a Monday, not a day or not started is 400 on both routes", async () => {
    for (const [day, reason] of [
      ["2027-01-12", "notMonday"],
      ["2027-01-25", "future"],
      ["2027-02-30", null],
      ["1999-01-04", null],
    ] as const) {
      for (const res of [await getWeek(day, boss.cookie), await checkWeek(day, boss.cookie)]) {
        expect(res.statusCode, day).toBe(400);
        expect(res.json().error.code).toBe("VALIDATION_FAILED");
        expect(res.json().error.fields[0].name).toBe("week");
        if (reason) expect(res.json().error.fields).toEqual([{ name: "week", reason }]);
      }
    }
    expect(await marks()).toEqual([]);
  });
});

describe("DR02 R706: only management", () => {
  it("DR02 R706: every other role is 403 on both routes, no session 401, nothing written", async () => {
    for (const role of OTHERS) {
      const who = await signIn(role);
      expect([role, (await getWeek(W, who.cookie)).statusCode]).toEqual([role, 403]);
      expect([role, (await checkWeek(W, who.cookie)).statusCode]).toEqual([role, 403]);
    }
    expect((await getWeek(W)).statusCode).toBe(401);
    expect((await checkWeek(W)).statusCode).toBe(401);
    expect((await getWeek(W, boss.cookie)).statusCode).toBe(200);
    expect(await marks()).toEqual([]);
    expect(await audits()).toEqual([]);
  });

  const definers = [
    sql`select gestion.weekly_control(${W}::date, ${NOW}::timestamptz)`,
    sql`select gestion.check_week(${W}::date, ${NOW}::timestamptz)`,
  ];
  it("DR02 R706: the database functions refuse every other role, and a management account that is closed", async () => {
    const callers = [];
    for (const role of OTHERS) callers.push({ id: await account(testDb, role), role });
    callers.push({ id: await account(testDb, "management", "closed"), role: "management" });
    for (const { id, role } of callers)
      for (const statement of definers)
        await expectDbError(
          appDb.withActor({ accountId: id, userId: id, role: role as Role }, (tx) =>
            tx.execute(statement),
          ),
          /forbidden/,
        );
    expect(await marks()).toEqual([]);
  });

  it("R706: the database refuses a day that is not a Monday and the check of a week not over; only the app may execute", async () => {
    const who: Actor = { accountId: boss.id, userId: boss.id, role: "management" };
    for (const statement of [
      sql`select gestion.weekly_control('2027-01-12'::date, ${NOW}::timestamptz)`,
      sql`select gestion.check_week(null::date, ${NOW}::timestamptz)`,
      sql`select gestion.check_week(${W2}::date, ${NOW}::timestamptz)`,
    ])
      await expectDbError(
        appDb.withActor(who, (tx) => tx.execute(statement)),
        /Monday|not over/,
      );
    const rights = await q(
      `select p.proname, has_function_privilege('fastgo_app', p.oid, 'execute') as app,
              has_function_privilege('fastgo_worker', p.oid, 'execute') as worker,
              has_function_privilege('fastgo_readonly', p.oid, 'execute') as ro
         from pg_proc p where p.pronamespace = 'gestion'::regnamespace and p.proname in ('weekly_control', 'check_week', 'weekly_item_ids')
        order by 1`,
    );
    expect(rights.rows).toEqual([
      { proname: "check_week", app: true, worker: false, ro: false },
      { proname: "weekly_control", app: true, worker: false, ro: false },
      { proname: "weekly_item_ids", app: false, worker: false, ro: false },
    ]);
  });
});

describe("T46 R706: the mark of management", () => {
  it("T46 R706: the running week is 422 running, nothing written", async () => {
    const res = await checkWeek(W2, boss.cookie);
    expect(res.statusCode, res.body).toBe(422);
    expect(res.json().error).toMatchObject({
      code: "RULE_REFUSED",
      fields: [{ name: "week", reason: "running" }],
    });
    expect(await marks()).toEqual([]);
  });

  it("T46 R703 R706: a week with a gap still to decide (counted, gapPending, escalated) is 422 openGaps, nothing written", async () => {
    const refused = async (state: string) => {
      expect((await week(W)).cash_gaps.map((g: Json) => g.status)).toContain(state);
      const res = await checkWeek(W, boss.cookie);
      expect([state, res.statusCode, res.json().error]).toMatchObject([
        state,
        422,
        { code: "RULE_REFUSED", fields: [{ name: "week", reason: "openGaps" }] },
      ]);
      expect(await marks()).toEqual([]);
      expect(await audits()).toEqual([]);
    };
    await refused("counted");
    await answer(s.gaps.first, true, null, "2027-01-18T09:00:00Z");
    await answer(s.gaps.last, true, null, "2027-01-18T09:00:00Z");
    await refused("gapPending");
    await decide(accountant, "accountant", s.gaps.first, "gapPending", "justified");
    await decide(accountant, "accountant", s.gaps.last, "gapPending", "unjustified");
    await refused("escalated");
    await decide(boss, "management", s.gaps.last, "escalated", "unjustified");
    expect((await week(W)).cash_gaps.map((g: Json) => g.status)).toEqual(["closed", "closed"]);
  });

  it("T46 R706: the first mark keeps who and when with one audit entry; a second call answers it and writes nothing", async () => {
    const res = await checkWeek(W, boss.cookie);
    expect(res.statusCode, res.body).toBe(200);
    expect(validCheck(res.json()), JSON.stringify(validCheck.errors)).toBe(true);
    const mark = { by: party(boss), at: NOW };
    expect(res.json()).toEqual(mark);
    const again = await checkWeek(W, boss2.cookie);
    expect([again.statusCode, again.json()]).toEqual([200, mark]);
    expect((await week(W, boss2.cookie)).check).toEqual(mark);
    expect((await week(W)).recent_weeks[0]).toEqual({ week_start: W, items: 7, check: mark });
    expect(await marks()).toMatchObject([
      { checked_by: boss.id, cash_gaps: 2, canceled_payments: 3, credit_notes: 2 },
    ]);
    const counts = { week_start: W, cash_gaps: 2, canceled_payments: 3, credit_notes: 2 };
    expect(await audits()).toEqual([
      {
        actor_id: boss.id,
        actor_role: "management",
        entity_id: W,
        details: { ...counts, before: { checked: false }, after: { checked: true } },
      },
    ]);
  });

  it("T46 R706: two calls at once give one mark and one audit entry", async () => {
    // Its gap was escalated above: management closes it first.
    await decide(boss, "management", s.gaps.before, "escalated", "justified");
    const [a, b] = await Promise.all([checkWeek(W0, boss.cookie), checkWeek(W0, boss2.cookie)]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(a.json()).toEqual(b.json());
    const stored = await q(
      "select checked_by from gestion.weekly_checks where week_start = $1::date",
      [W0],
    );
    expect(stored.rows).toEqual([{ checked_by: a.json().by.id }]);
    expect(await marks()).toHaveLength(2);
    expect(await audits()).toHaveLength(2);
  });

  it("R706: a mark is never changed or deleted, by the app or the owner", async () => {
    const who: Actor = { accountId: boss.id, userId: boss.id, role: "management" };
    for (const statement of [
      sql`select * from gestion.weekly_checks`,
      sql`update gestion.weekly_checks set cash_gaps = 0`,
      sql`delete from gestion.weekly_checks`,
    ])
      await expectDbError(
        appDb.withActor(who, (tx) => tx.execute(statement)),
        /permission denied/,
      );
    for (const statement of [
      "update gestion.weekly_checks set cash_gaps = 0",
      "delete from gestion.weekly_checks",
      "truncate gestion.weekly_checks",
    ])
      await expectDbError(q(statement), /never changed/);
    expect(await marks()).toHaveLength(2);
  });
});

describe("T46 R706: one accountant", () => {
  it("T46 R706: one active accountant asks for the control, two do not, a closed one is not counted, none counts as one", async () => {
    const state = async () => {
      const b = await week(W);
      return [b.active_accountants, b.required, b.cash_gaps.length];
    };
    // The role tests above made more accountants: only the seeded one stays active.
    await q(
      "update core.accounts set status = 'closed', closed_at = now() where role = 'accountant' and status = 'active' and id <> $1",
      [accountant.id],
    );
    expect(await state()).toEqual([1, true, 2]);
    await account(testDb, "accountant", "closed");
    expect(await state()).toEqual([1, true, 2]);
    await account(testDb, "accountant");
    expect(await state()).toEqual([2, false, 2]);
    await q(
      "update core.accounts set status = 'closed', closed_at = now() where role = 'accountant' and status = 'active'",
    );
    expect(await state()).toEqual([0, true, 2]);
  });
});

describe("T46 R703 R706: a count the driver disputes", () => {
  it("T46 R703 R706: counted = expected and disputed is listed in the week of the answer only; agreed or unanswered is not", async () => {
    // Counted on Sunday 10 in Tunis, answered on Monday 11.
    const sunday = "2027-01-10T20:00:00.000Z";
    const monday = "2027-01-11T08:00:00.000Z";
    const disputed = await counted(5000, 5000, sunday, null);
    const agreed = await counted(5000, 5000, sunday, null);
    await answer(disputed, false, "j'ai remis 6 dinars", monday);
    await answer(agreed, true, null, monday);
    const ids = async (day: string) => (await week(day)).cash_gaps.map((g: Json) => g.session_id);
    expect(await ids(W0)).toEqual([s.gaps.before.session]);
    // By the date that puts each in the week: the answer for the dispute, the count for the others.
    expect(await ids(W)).toEqual([s.gaps.first.session, disputed.session, s.gaps.last.session]);
    // The lower bound: an old dispute does not come back in the later weeks.
    expect(await ids(W2)).not.toContain(disputed.session);
    const row = (await week(W)).cash_gaps[1];
    expect(row).toMatchObject({
      counted_at: sunday,
      expected_millimes: 5000,
      counted_millimes: 5000,
      gap_millimes: 0,
      count_reason: null,
      driver_agreed: false,
      driver_confirmed_at: monday,
      driver_reason: "j'ai remis 6 dinars",
      status: "gapPending",
      resolution: null,
    });
    expect((await week(W)).recent_weeks[0].items).toBe(8);
  });

  it("T46 R706: a marked week still answers its mark, whatever its gaps", async () => {
    const res = await checkWeek(W, boss2.cookie);
    expect([res.statusCode, res.json()]).toEqual([200, { by: party(boss), at: NOW }]);
    expect(await marks()).toHaveLength(2);
  });
});
