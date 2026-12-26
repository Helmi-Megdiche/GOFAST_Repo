/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { runCashReconcile } from "../cash/cash-reconcile.ts";
import { cashOptions } from "../cash/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { reportsOptions } from "../reports/wiring.ts";
import {
  account,
  asApp,
  codeOf,
  individual,
  seedMission,
  seedOrder,
  type Caller,
} from "./cash-seed.ts";
import { seedMerchants, startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-466 (migration 0124; Helmi, 23 Dec 2026): a cash count with a gap that the driver never answers is settled without them once
// `cash_answer_hours` (48) have passed, with a reason the audit log keeps. Their late answer is kept and changes no decision. Over HTTP with
// the API clock, plus direct calls of the definers, and the weekly control of management. Scenario IDs: R702 R703 R704 R705 R706, DR29, CC2,
// T27, T46.

const ORIGIN = "https://gofast.example";
const T0 = "2026-12-01T09:00:00.000Z"; // the collection
const COUNTED = "2026-12-01T12:00:00.000Z";
const DUE = "2026-12-03T12:00:00.000Z";
const BEFORE_DUE = "2026-12-03T11:59:59.999Z";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
let merchants: Awaited<ReturnType<typeof seedMerchants>>;
let priv: Awaited<ReturnType<typeof individual>>;
let clock = new Date(DUE);
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[];

beforeAll(async () => {
  testDb = await startTestDb();
  merchants = await seedMerchants(testDb);
  priv = await individual(testDb);
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, cashOptions({ db: appDb, now: () => clock }));
  const reports = reportsOptions({ db: appDb, now: () => clock });
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: [...merged.controllers!, ...reports.controllers!],
      providers: [...merged.providers!, ...reports.providers!],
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
type Res = { statusCode: number; json: () => any };
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const validator = (path: string, method: string) =>
  new Ajv2020({ strict: false, validateSchema: false, validateFormats: false }).compile({
    ...spec.paths[path][method].responses["200"].content["application/json"].schema,
    components: spec.components,
  });
const validResolve = validator("/v1/cash-sessions/{id}/resolve", "post");
const validConfirm = validator("/v1/cash-sessions/{id}/confirm", "post");
const validWeek = validator("/v1/weekly-controls/{week}", "get");

const call = (method: "GET" | "POST", url: string, cookie?: string, body?: unknown, key?: string) =>
  app.inject({
    method,
    url,
    remoteAddress: "10.66.0.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      ...(cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {}),
      ...(method === "POST" ? { "idempotency-key": key ?? randomUUID() } : {}),
    },
  }) as unknown as Promise<Res>;

type Who = { id: string; cookie: string; caller: Caller };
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
async function person(role: string): Promise<Who> {
  const id = await account(testDb, role);
  if (role === "merchant")
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [merchants.companyA, id],
    );
  return { id, cookie: await signIn(id, role), caller: { user: id, role } };
}
const staff: Record<string, Who> = {};
const as = async (role: string): Promise<Who> => (staff[role] ??= await person(role));

const step = (who: Who, fn: string, args: unknown[], types: string) =>
  asApp(testDb, who.caller, `select gestion.${fn}(${types}) as r`, args).then(
    (r) => r[0]!.r as Json,
  );
const resolveDb = (
  who: Who,
  s: string,
  from: string,
  without: boolean | null,
  at = DUE,
  decision = "justified",
  reason: string | null = "injoignable",
) =>
  step(
    who,
    "resolve_cash_gap",
    [s, from, decision, reason, at, without],
    "$1::uuid, $2, $3, $4, $5::timestamptz, $6::boolean",
  );
const confirmDb = (who: Who, s: string, from: string, at: string, agree = true) =>
  step(
    who,
    "confirm_cash_count",
    [s, from, agree, agree ? null : "non", at],
    "$1::uuid, $2, $3::boolean, $4, $5::timestamptz",
  );

/** A driver's session of 5000 expected, counted at `at` by `counter` (4500 unless `amount`); the driver has not answered. */
async function countedSession(amount = 4500, at = COUNTED, counter?: Who) {
  const driver = await person("driver");
  const order = await seedOrder(testDb, merchants, priv, { total: 5000 });
  const mission = await seedMission(testDb, order.id, driver.id);
  const session = (
    await step(driver, "record_cash_collection", [mission, T0], "$1::uuid, $2::timestamptz")
  ).session_id as string;
  await step(
    driver,
    "declare_cash_handover",
    [session, "open", 5000, T0],
    "$1::uuid, $2, $3::bigint, $4::timestamptz",
  );
  await step(
    counter ?? (await as("cashier")),
    "count_cash_session",
    [session, "declared", amount, amount === 5000 ? null : "pièce manquante", at],
    "$1::uuid, $2, $3::bigint, $4, $5::timestamptz",
  );
  return { driver, session };
}

const URL_OF = (s: string) => `/v1/cash-sessions/${s}`;
const settle = (who: Who, s: string, body: Json = {}, key?: string) =>
  call(
    "POST",
    `${URL_OF(s)}/resolve`,
    who.cookie,
    { decision: "justified", reason: "injoignable", without_driver_answer: true, ...body },
    key,
  );
const answer = (driver: Who, s: string, agree: boolean, reason?: string, key?: string) =>
  call(
    "POST",
    `${URL_OF(s)}/confirm`,
    driver.cookie,
    { agree, ...(reason ? { reason } : {}) },
    key,
  );
const session = async (s: string, who?: Who): Promise<Json> =>
  (await call("GET", URL_OF(s), (who ?? (await as("accountant"))).cookie)).json();
const errOf = (res: Res) => {
  const e = res.json().error;
  return [res.statusCode, e?.code, (e?.fields ?? []).map((f: Json) => `${f.name}:${f.reason}`)];
};
async function snapshot(): Promise<string> {
  return JSON.stringify(
    // #679: one connection, so one query at a time.
    [
      await rows("select * from gestion.cash_sessions order by id"),
      await rows("select * from gestion.cash_receipts order by id"),
      await rows("select * from gestion.staff_alerts order by id"),
      await rows("select count(*) from gestion.audit_events"),
    ],
  );
}
const audits = (s: string, action: string) =>
  rows(
    "select actor_id, actor_role, details from gestion.audit_events where entity = 'cash_session' and entity_id = $1 and action = $2",
    [s, action],
  );
const gapAlerts = (s: string) =>
  rows(
    "select kind, rule, recipient_role, dedupe_key, details, handled_at from gestion.staff_alerts where entity_id = $1 and kind = 'cashGap' order by dedupe_key",
    [s],
  );

describe("R704 DR29 GH-466: settling a gap the driver never answers (HTTP)", () => {
  it("R704 T27 the session says until when the driver may answer; one ms before it is 409 awaitingDriver with nothing written", async () => {
    const { session: s } = await countedSession();
    expect(await session(s)).toMatchObject({
      status: "counted",
      driver_answer_due_at: DUE,
      settled_without_driver: false,
    });
    clock = new Date(BEFORE_DUE);
    const before = await snapshot();
    for (const role of ["accountant", "management"])
      expect(errOf(await settle(await as(role), s))).toEqual([
        409,
        "STATE_CONFLICT",
        ["status:awaitingDriver"],
      ]);
    expect(await snapshot()).toBe(before);
    clock = new Date(DUE);
  });

  it.each(["accountant", "management"])(
    "R704 DR29 at the due instant %s settles it: closed, settled without the driver, the reason in the audit log; a replay writes nothing",
    async (role) => {
      clock = new Date(DUE);
      const { session: s } = await countedSession();
      const who = await as(role);
      const key = randomUUID();
      const res = await settle(who, s, {}, key);
      expect(res.statusCode).toBe(200);
      expect(validResolve(res.json()), JSON.stringify(validResolve.errors)).toBe(true);
      expect(res.json()).toMatchObject({
        status: "closed",
        settled_without_driver: true,
        driver_answer_due_at: null,
        driver_confirmed_at: null,
        driver_agreed: null,
        resolution: { decision: "justified", reason: "injoignable", at: DUE },
        receipts: [],
      });
      expect(await audits(s, "cashResolved")).toEqual([
        {
          actor_id: who.id,
          actor_role: role,
          details: {
            decision: "justified",
            from: "counted",
            without_driver: true,
            reason: "injoignable",
            counted_at: COUNTED,
          },
        },
      ]);
      const after = await snapshot();
      const replay = await settle(who, s, {}, key);
      expect([replay.statusCode, replay.json()]).toEqual([200, res.json()]);
      expect(errOf(await settle(who, s))).toEqual([409, "STATE_CONFLICT", ["status:notPending"]]);
      expect(await snapshot()).toBe(after);
    },
  );

  it("R704 R702 the accountant's unjustified decision escalates it; management closes it and it stays settled without the driver", async () => {
    clock = new Date(DUE);
    const { session: s } = await countedSession();
    const acc = await as("accountant");
    const res = await settle(acc, s, { decision: "unjustified", reason: "manque" });
    expect(res.json()).toMatchObject({
      status: "escalated",
      settled_without_driver: true,
      escalation: { reason: "manque" },
      resolution: null,
    });
    expect((await audits(s, "cashEscalated")).map((a) => a.details)).toEqual([
      { decision: "unjustified", without_driver: true, reason: "manque", counted_at: COUNTED },
    ]);
    const mgr = await as("management");
    const closed = await call("POST", `${URL_OF(s)}/resolve`, mgr.cookie, {
      decision: "unjustified",
      reason: "confirmé",
    });
    expect(closed.json()).toMatchObject({ status: "closed", settled_without_driver: true });
    // the second decision is an ordinary one
    expect((await audits(s, "cashResolved")).map((a) => a.details)).toEqual([
      { decision: "unjustified", from: "escalated" },
    ]);
  });

  it("DR29 every other role gets 403, and nothing is written", async () => {
    clock = new Date(DUE);
    const { session: s, driver } = await countedSession();
    const before = await snapshot();
    const others = [driver];
    for (const role of [
      "individual",
      "merchant",
      "agent",
      "operations",
      "logistics",
      "customer_service",
      "cashier",
      "admin",
    ])
      others.push(await as(role));
    for (const who of others) expect((await settle(who, s)).statusCode).toBe(403);
    expect(await snapshot()).toBe(before);
  });

  it("CC2 R705 who counted gets 403 SAME_ACTOR even after the delay, nothing written", async () => {
    clock = new Date(DUE);
    const counter = await person("cashier");
    const { session: s } = await countedSession(4500, COUNTED, counter);
    await q("update core.accounts set role = 'accountant' where id = $1", [counter.id]);
    const who = { ...counter, cookie: await signIn(counter.id, "accountant") };
    const before = await snapshot();
    expect(errOf(await settle(who, s))).toEqual([403, "SAME_ACTOR", []]);
    expect(await snapshot()).toBe(before);
  });

  it("R704 a blank reason is 422 reasonRequired and nothing is written", async () => {
    clock = new Date(DUE);
    const { session: s } = await countedSession();
    const before = await snapshot();
    expect(errOf(await settle(await as("management"), s, { reason: "   " }))).toEqual([
      422,
      "RULE_REFUSED",
      ["reason:reasonRequired"],
    ]);
    expect(await snapshot()).toBe(before);
  });

  it("R703 a count with no gap is notPending and has no due time; without the flag a counted gap is notPending", async () => {
    clock = new Date(DUE);
    const none = await countedSession(5000);
    expect((await session(none.session)).driver_answer_due_at).toBeNull();
    const gap = await countedSession();
    const before = await snapshot();
    const acc = await as("accountant");
    expect(errOf(await settle(acc, none.session))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:notPending"],
    ]);
    for (const without of [false, undefined])
      expect(errOf(await settle(acc, gap.session, { without_driver_answer: without }))).toEqual([
        409,
        "STATE_CONFLICT",
        ["status:notPending"],
      ]);
    expect(await snapshot()).toBe(before);
  });

  it("R702 the flag on a session the driver has just answered is 409 driverAnswered, nothing written", async () => {
    clock = new Date(DUE);
    const { session: s, driver } = await countedSession();
    expect((await answer(driver, s, false, "je conteste")).statusCode).toBe(200);
    const before = await snapshot();
    expect(errOf(await settle(await as("accountant"), s))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:driverAnswered"],
    ]);
    expect(await snapshot()).toBe(before);
  });

  it("R704 the setting in force now is used: at 1 hour the gap of an earlier count can be settled an hour after it", async () => {
    const { session: s } = await countedSession();
    await q("update core.pricing_settings set cash_answer_hours = 1");
    try {
      const due = "2026-12-01T13:00:00.000Z";
      expect((await session(s)).driver_answer_due_at).toBe(due);
      const mgr = await as("management");
      clock = new Date("2026-12-01T12:59:59.999Z");
      expect(errOf(await settle(mgr, s))).toEqual([
        409,
        "STATE_CONFLICT",
        ["status:awaitingDriver"],
      ]);
      clock = new Date(due);
      expect((await settle(mgr, s)).json()).toMatchObject({ status: "closed" });
    } finally {
      await q("update core.pricing_settings set cash_answer_hours = default");
      clock = new Date(DUE);
    }
  });
});

describe("R702 R703 T27 GH-466: the driver answers after the gap was settled", () => {
  it.each([
    ["closed", "justified"],
    ["escalated", "unjustified"],
  ])(
    "R702 on a %s session the answer is kept and both receipts are issued; status and decision do not change; a second answer is 409",
    async (status, decision) => {
      clock = new Date(DUE);
      const { session: s, driver } = await countedSession();
      const settled = (await settle(await as("accountant"), s, { decision })).json();
      expect(settled.status).toBe(status);
      clock = new Date("2026-12-04T08:00:00.000Z");
      expect(errOf(await answer(driver, s, false))).toEqual([
        422,
        "RULE_REFUSED",
        ["reason:reasonRequired"],
      ]);
      const key = randomUUID();
      const res = await answer(driver, s, false, "je conteste", key);
      expect(res.statusCode).toBe(200);
      expect(validConfirm(res.json()), JSON.stringify(validConfirm.errors)).toBe(true);
      const out = res.json();
      expect(out).toMatchObject({
        status,
        settled_without_driver: true,
        driver_confirmed_at: "2026-12-04T08:00:00.000Z",
        driver_agreed: false,
        driver_reason: "je conteste",
      });
      expect([out.resolution, out.escalation]).toEqual([settled.resolution, settled.escalation]);
      expect(out.receipts.map((r: Json) => r.party).sort()).toEqual(["cashier", "driver"]);
      const [row] = await rows("select closed_at from gestion.cash_sessions where id = $1", [s]);
      expect(row!.closed_at?.toISOString() ?? null).toBe(status === "closed" ? DUE : null);
      expect((await audits(s, "cashConfirmed")).map((a) => a.details)).toEqual([
        { agree: false, to: status, gap_millimes: -500, late: true },
      ]);
      // the disagreement is raised on its own, and the worker's pass does not close it with the settled session
      await asApp(
        testDb,
        null,
        "select core.run_staff_alerts($1::timestamptz, 600, 43200)",
        [clock.toISOString()],
        "fastgo_worker",
      );
      const alerts = await gapAlerts(s);
      expect(alerts.map((a) => [a.dedupe_key, a.handled_at === null])).toEqual([
        [`cashGap:${s}`, false],
        [`cashGapLate:${s}`, true],
      ]);
      expect(alerts[1]).toMatchObject({
        rule: "R703",
        recipient_role: "accountant",
        details: { gap_millimes: -500, driver_agreed: false },
      });
      const after = await snapshot();
      expect((await answer(driver, s, false, "je conteste", key)).json()).toEqual(out);
      expect(errOf(await answer(driver, s, true))).toEqual([
        409,
        "STATE_CONFLICT",
        ["status:notCounted"],
      ]);
      expect(await snapshot()).toBe(after);
    },
  );

  it("R702 EX17 settled_unanswered lists the driver's own settled gaps until they answer", async () => {
    clock = new Date(DUE);
    const { session: s, driver } = await countedSession();
    const other = await countedSession();
    const list = async (value: boolean) =>
      (await call("GET", `/v1/cash-sessions?settled_unanswered=${value}`, driver.cookie))
        .json()
        .items.map((x: { id: string }) => x.id);
    expect(await list(true)).toEqual([]);
    expect(await list(false)).toEqual([s]);
    await settle(await as("management"), s);
    await settle(await as("management"), other.session);
    expect(await list(true)).toEqual([s]);
    expect(await list(false)).toEqual([]);
    await answer(driver, s, true);
    expect(await list(true)).toEqual([]);
    expect(await list(false)).toEqual([s]);
  });

  it("R702 a late answer that agrees raises no new alert", async () => {
    clock = new Date(DUE);
    const { session: s, driver } = await countedSession();
    await settle(await as("management"), s);
    expect((await answer(driver, s, true)).json()).toMatchObject({
      status: "closed",
      driver_agreed: true,
    });
    expect((await gapAlerts(s)).map((a) => a.dedupe_key)).toEqual([`cashGap:${s}`]);
  });
});

describe("R704 R705 GH-466: direct calls of the definers cannot pass the delay or the role", () => {
  it("R704 resolve_cash_gap: before the due instant, without the flag, with a NULL flag, with no gap or after an answer it is 40001", async () => {
    const { session: s } = await countedSession();
    const none = await countedSession(5000);
    const answered = await countedSession();
    await confirmDb(answered.driver, answered.session, "counted", COUNTED);
    const acc = await as("accountant");
    const before = await snapshot();
    expect(await codeOf(resolveDb(acc, s, "counted", true, BEFORE_DUE))).toBe("40001");
    expect(await codeOf(resolveDb(acc, s, "counted", false))).toBe("40001");
    expect(await codeOf(resolveDb(acc, s, "counted", null))).toBe("40001");
    expect(await codeOf(resolveDb(acc, none.session, "counted", true))).toBe("40001");
    expect(await codeOf(resolveDb(acc, answered.session, "gapPending", true))).toBe("40001");
    expect(await codeOf(resolveDb(acc, s, "gapPending", true))).toBe("40001");
    expect(await snapshot()).toBe(before);
  });
  it("DR29 CC2 resolve_cash_gap: the cashier and the driver are 42501, the counter is refused by the table", async () => {
    const counter = await person("cashier");
    const { session: s, driver } = await countedSession(4500, COUNTED, counter);
    const before = await snapshot();
    expect(await codeOf(resolveDb(await as("cashier"), s, "counted", true))).toBe("42501");
    expect(await codeOf(resolveDb(driver, s, "counted", true))).toBe("42501");
    await q("update core.accounts set role = 'accountant' where id = $1", [counter.id]);
    const turned = { ...counter, caller: { user: counter.id, role: "accountant" } };
    expect(await codeOf(resolveDb(turned, s, "counted", true))).toBe("23514");
    expect(await snapshot()).toBe(before);
  });
  it("R702 confirm_cash_count: a session closed by an ordinary resolution, or already answered, takes no answer", async () => {
    const { session: s, driver } = await countedSession();
    await confirmDb(driver, s, "counted", COUNTED);
    await resolveDb(await as("accountant"), s, "gapPending", false);
    expect(await codeOf(confirmDb(driver, s, "closed", DUE))).toBe("40001");
    const late = await countedSession();
    await resolveDb(await as("accountant"), late.session, "counted", true);
    await confirmDb(late.driver, late.session, "closed", DUE);
    expect(await codeOf(confirmDb(late.driver, late.session, "closed", DUE))).toBe("40001");
  });
  it("R702 R703 the table refuses the flag without a gap or a decision, and a settled state without the flag", async () => {
    const { session: s } = await countedSession(5000);
    const gap = await countedSession();
    const mgr = (await as("management")).id;
    const close = (id: string, flag: boolean, resolver = true) =>
      q(
        `update gestion.cash_sessions set status = 'closed', settled_without_driver = $2, closed_at = $3::timestamptz
           ${resolver ? ", resolved_decision = 'justified', resolved_by = $4, resolved_at = $3, resolution_reason = 'x'" : ""}
          where id = $1`,
        resolver ? [id, flag, DUE, mgr] : [id, flag, DUE],
      );
    expect(await codeOf(close(s, true))).toBe("23514");
    expect(await codeOf(close(gap.session, false))).toBe("23514");
    expect(
      await codeOf(
        q("update gestion.cash_sessions set settled_without_driver = true where id = $1", [
          gap.session,
        ]),
      ),
    ).toBe("23514");
    expect(await codeOf(close(gap.session, true))).toBe("ok");
  });
});

describe("R706 T46 GH-466: the weekly control of a gap settled without the driver", () => {
  const W = "2027-01-11";
  it("T46 R706 no mark while unanswered; settled it can be marked and says so; a late answer changes neither the mark nor the week's items", async () => {
    const at = "2027-01-13T09:00:00.000Z";
    const { session: s, driver } = await countedSession(4500, at);
    const boss = await as("management");
    const week = async (): Promise<Json> => {
      const res = await call("GET", `/v1/weekly-controls/${W}`, boss.cookie);
      expect(validWeek(res.json()), JSON.stringify(validWeek.errors)).toBe(true);
      return res.json();
    };
    const check = () => call("POST", `/v1/weekly-controls/${W}/check`, boss.cookie);
    clock = new Date("2027-01-20T11:00:00.000Z");
    expect((await week()).cash_gaps).toMatchObject([
      { session_id: s, status: "counted", settled_without_driver: false },
    ]);
    expect(errOf(await check())).toEqual([
      422,
      "RULE_REFUSED",
      [expect.stringContaining("openGaps")],
    ]);
    expect((await settle(boss, s)).statusCode).toBe(200);
    expect((await week()).cash_gaps).toMatchObject([
      { session_id: s, status: "closed", settled_without_driver: true, driver_agreed: null },
    ]);
    const mark = await check();
    expect(mark.statusCode).toBe(200);
    const marked = await rows("select * from gestion.weekly_checks where week_start = $1", [W]);
    expect((await answer(driver, s, false, "je conteste")).statusCode).toBe(200);
    const after = await week();
    expect(after.check).toEqual(mark.json());
    expect(after.cash_gaps.map((g: Json) => g.session_id)).toEqual([s]);
    expect(after.cash_gaps[0]).toMatchObject({
      settled_without_driver: true,
      driver_agreed: false,
      status: "closed",
    });
    expect(await rows("select * from gestion.weekly_checks where week_start = $1", [W])).toEqual(
      marked,
    );
  });
});

// WA8 (migration 0202, PROVISIONAL): a count with NO gap that the driver never confirms is closed by the worker after the same delay.
describe("R702 WA8: a right count the driver never confirms is closed, not confirmed by the driver", () => {
  const pass = async (at: string) => {
    const worker = new Db(testDb.url("fastgo_worker"), 1);
    try {
      await runCashReconcile(worker, () => new Date(at));
    } finally {
      await worker.close();
    }
  };
  const stored = async (s: string) =>
    (
      await rows(
        "select status, settled_without_driver, closed_at, resolved_by, driver_agreed from gestion.cash_sessions where id = $1",
        [s],
      )
    )[0]!;
  const answer = (who: Who, s: string, agree: boolean) =>
    call("POST", `${URL_OF(s)}/confirm`, who.cookie, agree ? { agree } : { agree, reason: "non" });

  it("R702 WA8: at the delay minus 1 ms nothing moves; at the delay it closes once, audited by nobody; a gap is never touched", async () => {
    const right = await countedSession(5000);
    const short = await countedSession(4500);
    await pass(BEFORE_DUE);
    expect(await stored(right.session)).toMatchObject({ status: "counted", closed_at: null });
    await pass(DUE);
    expect(await stored(right.session)).toMatchObject({
      status: "closed",
      settled_without_driver: true,
      closed_at: new Date(DUE),
      resolved_by: null,
      driver_agreed: null,
    });
    expect(await stored(short.session)).toMatchObject({
      status: "counted",
      settled_without_driver: false,
      closed_at: null,
    });
    await pass(DUE);
    expect(
      await rows(
        "select actor_id, actor_role from gestion.audit_events where action = 'cashClosedUnconfirmed' and entity_id = $1",
        [right.session],
      ),
    ).toEqual([{ actor_id: null, actor_role: null }]);
    clock = new Date(DUE);
    const read = await call("GET", URL_OF(right.session), right.driver.cookie);
    expect(read.json()).toMatchObject({
      status: "closed",
      settled_without_driver: true,
      resolution: null,
      driver_confirmed_at: null,
    });
  });

  it("R702 T27 WA8: the late answer is kept and the session stays closed: agreed gives the receipts; disagreed raises the late alert, in the week of the answer", async () => {
    const agreed = await countedSession(5000);
    const disagreed = await countedSession(5000);
    await pass(DUE);
    clock = new Date("2026-12-08T10:00:00.000Z");
    const yes = await answer(agreed.driver, agreed.session, true);
    expect(yes.statusCode, JSON.stringify(yes.json())).toBe(200);
    expect(validConfirm(yes.json()), JSON.stringify(validConfirm.errors)).toBe(true);
    expect(yes.json()).toMatchObject({ status: "closed", driver_agreed: true });
    expect(yes.json().receipts).toHaveLength(2);
    const no = await answer(disagreed.driver, disagreed.session, false);
    expect(no.json()).toMatchObject({
      status: "closed",
      driver_agreed: false,
      settled_without_driver: true,
      resolution: null,
    });
    expect(
      await rows("select dedupe_key from gestion.staff_alerts where entity_id = $1", [
        disagreed.session,
      ]),
    ).toEqual([{ dedupe_key: `cashGapLate:${disagreed.session}` }]);
    const week = await call(
      "GET",
      "/v1/weekly-controls/2026-12-07",
      (await as("management")).cookie,
    );
    expect(validWeek(week.json()), JSON.stringify(validWeek.errors)).toBe(true);
    const listed = (week.json().cash_gaps as Json[]).map((g) => g.session_id);
    expect(listed).toContain(disagreed.session);
    expect(listed).not.toContain(agreed.session);
  });
});
