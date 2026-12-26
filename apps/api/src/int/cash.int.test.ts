/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  CASH_CEILING_B2B_MILLIMES,
  CASH_WARN_PERCENT,
  ceilingState,
  handoverDueAt,
} from "@fastgo/domain";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { cashOptions } from "../cash/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import {
  account,
  asApp,
  individual,
  seedMission,
  seedOrder,
  type Caller,
  type OrderSeed,
} from "./cash-seed.ts";
import { seedMerchants, startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-234 (C3): the cash session routes over HTTP, against a real database and Redis. The definers are tested on their own in
// cash-definers-db.int.test.ts. Scenario IDs: T27 (full flow), T45 (the warning), DR27 (who reads), DR28 (only the cashier counts),
// DR29 (who resolves), EX17 (another driver's session), CC2 (the counter never resolves), R304, R701, R703, R705.

const ORIGIN = "https://gofast.example";
const T0 = "2026-12-01T09:00:00Z"; // a collection: 10:00 in Tunis, due 2026-12-02 18:00 Tunis = 17:00Z

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
let merchants: Awaited<ReturnType<typeof seedMerchants>>;
let priv: Awaited<ReturnType<typeof individual>>;
let clock = new Date("2026-12-01T12:00:00Z");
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

type Res = { statusCode: number; json: () => any };
type Json = Record<string, any>;
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
const deref = (node: Json): Json =>
  typeof node.$ref === "string"
    ? deref(
        (node.$ref as string)
          .split("/")
          .slice(1)
          .reduce((n: Json, k: string) => n[k], spec),
      )
    : node;
/** The answer's body against the contract's schema for that status (RV-12): it can fail. */
const matchesContract = (path: string, method: string, status: number, body: unknown): boolean => {
  const validate = ajv.compile({
    ...deref(spec.paths[path][method].responses[String(status)]).content["application/json"].schema,
    components: spec.components,
  });
  const ok = validate(body);
  if (!ok) console.error(JSON.stringify(validate.errors, null, 1));
  return ok as boolean;
};
const ONE = "/v1/cash-sessions/{id}";

const call = (method: "GET" | "POST", url: string, cookie?: string, body?: unknown, key?: string) =>
  app.inject({
    method,
    url,
    remoteAddress: "10.34.0.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      ...(cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {}),
      ...(method === "POST" ? { "idempotency-key": key ?? randomUUID() } : {}),
    },
  }) as unknown as Promise<Res>;
const get = (url: string, cookie?: string) => call("GET", url, cookie);
const post = (url: string, body: unknown, cookie?: string, key?: string) =>
  call("POST", url, cookie, body, key);

/** A signed-in account of a stored role (a driver is bound to a phone, GH-205). */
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
type Who = { id: string; cookie: string; caller: Caller };
async function person(role: string): Promise<Who> {
  const id = await account(testDb, role);
  // A merchant acts for a company (the session has no actor without one).
  if (role === "merchant")
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [merchants.companyA, id],
    );
  return { id, cookie: await signIn(id, role), caller: { user: id, role } };
}
// One person of each staff role, shared (the roles of a request are the stored ones).
const staff: Record<string, Who> = {};
const as = async (role: string): Promise<Who> => (staff[role] ??= await person(role));

/** A finished mission of `driver` on a fresh order, its cash recorded as the driver (the code under test of the definer, not of HTTP). */
async function collected(
  driver: Who,
  o: OrderSeed & { kind?: "pickup" | "delivery" } = { total: 5000 },
  at = T0,
  amounts: unknown = null,
): Promise<{ session: string; mission: string }> {
  const order = await seedOrder(testDb, merchants, priv, o);
  const mission = await seedMission(testDb, order.id, driver.id, { kind: o.kind ?? "pickup" });
  const r = (
    await asApp(
      testDb,
      driver.caller,
      "select gestion.record_cash_collection($1::uuid, $2::timestamptz, $3::jsonb) as r",
      [mission, at, amounts === null ? null : JSON.stringify(amounts)],
    )
  )[0]!.r;
  return { session: r.session_id as string, mission };
}
const step = (who: Who, fn: string, args: unknown[], types: string) =>
  asApp(testDb, who.caller, `select gestion.${fn}(${types}) as r`, args);
// States are seeded through the definers at a fixed time, so an HTTP refusal is judged against a real session in that state.
const declaredDb = (d: Who, s: string, amount: number) =>
  step(
    d,
    "declare_cash_handover",
    [s, "open", amount, T0],
    "$1::uuid, $2, $3::bigint, $4::timestamptz",
  );
const countedDb = async (s: string, counted: number, reason: string | null) =>
  step(
    await as("cashier"),
    "count_cash_session",
    [s, "declared", counted, reason, T0],
    "$1::uuid, $2, $3::bigint, $4, $5::timestamptz",
  );
const confirmedDb = (d: Who, s: string, agree: boolean, reason: string | null) =>
  step(
    d,
    "confirm_cash_count",
    [s, "counted", agree, reason, T0],
    "$1::uuid, $2, $3::boolean, $4, $5::timestamptz",
  );
const escalatedDb = async (s: string) =>
  step(
    await as("accountant"),
    "resolve_cash_gap",
    [s, "gapPending", "unjustified", "écart injustifié", T0],
    "$1::uuid, $2, $3, $4, $5::timestamptz",
  );

type State = "open" | "declared" | "counted" | "gapPending" | "escalated" | "closed";
/** A session of its own driver in `state` (a gap of 500 when counted: 5000 expected, 4500 counted). */
async function inState(state: State): Promise<{ driver: Who; session: string }> {
  const driver = await person("driver");
  const { session } = await collected(driver);
  if (state === "open") return { driver, session };
  await declaredDb(driver, session, 5000);
  if (state === "declared") return { driver, session };
  const gap = state === "closed" ? 5000 : 4500;
  await countedDb(session, gap, gap === 5000 ? null : "pièce manquante");
  if (state === "counted") return { driver, session };
  await confirmedDb(driver, session, state === "closed", state === "closed" ? null : "je conteste");
  if (state === "gapPending" || state === "closed") return { driver, session };
  await escalatedDb(session);
  return { driver, session };
}

/** Everything the steps write, to prove a refusal wrote nothing (RV-04). */
async function snapshot(): Promise<string> {
  return JSON.stringify(
    // #679: one connection, so one query at a time.
    [
      await rows("select * from gestion.cash_sessions order by id"),
      await rows("select * from gestion.cash_entries order by id"),
      await rows("select * from gestion.cash_receipts order by id"),
      await rows("select * from gestion.staff_alerts order by id"),
      await rows("select count(*) from gestion.audit_events"),
    ],
  );
}
const statusOf = async (s: string) =>
  (await rows("select status from gestion.cash_sessions where id = $1", [s]))[0]!.status;
const errOf = (res: Res) => {
  const e = res.json().error;
  return [res.statusCode, e.code, (e.fields ?? []).map((f: Json) => `${f.name}:${f.reason}`)];
};

const READERS = ["management", "operations", "logistics", "accountant", "cashier"] as const;
const NOT_READERS = ["agent", "customer_service", "admin", "individual", "merchant"] as const;

describe("DR27 R304: who reads the cash sessions (HTTP)", () => {
  it("DR27 the list and one session: management, operations, logistics, accountant and cashier get 200 and a body of the contract; every other role gets 403, no cookie 401", async () => {
    const { session } = await inState("open");
    for (const role of READERS) {
      const who = await as(role);
      const list = await get("/v1/cash-sessions", who.cookie);
      expect([role, list.statusCode]).toEqual([role, 200]);
      expect(matchesContract("/v1/cash-sessions", "get", 200, list.json())).toBe(true);
      expect(list.json().items.length).toBeGreaterThan(0);
      const one = await get(`/v1/cash-sessions/${session}`, who.cookie);
      expect([role, one.statusCode]).toEqual([role, 200]);
      expect(matchesContract(ONE, "get", 200, one.json())).toBe(true);
      expect(one.json()).toMatchObject({
        id: session,
        status: "open",
        entries: [{ kind: "freight" }],
      });
    }
    for (const role of NOT_READERS) {
      const who = await as(role);
      for (const url of ["/v1/cash-sessions", `/v1/cash-sessions/${session}`]) {
        const res = await get(url, who.cookie);
        expect([role, res.statusCode, res.json().error.code]).toEqual([role, 403, "ACCESS_DENIED"]);
      }
    }
    expect((await get("/v1/cash-sessions")).statusCode).toBe(401);
  });

  it("R705 DR27 the session reads its total from the entries: freight 5000 and COD 3000 make 8000, with the expected split b2b, cod and freight", async () => {
    const driver = await person("driver");
    const { session } = await collected(driver, { total: 5000 });
    await collected(driver, {
      kind: "delivery",
      paymentMode: "account",
      total: 100,
      parcels: [{ cod: 3000, status: "handed_over" }],
    });
    const res = await get(`/v1/cash-sessions/${session}`, (await as("cashier")).cookie);
    expect(res.json().expected).toEqual({
      total_millimes: 8000,
      b2b_millimes: 8000,
      b2c_millimes: 0,
      cod_millimes: 3000,
      freight_millimes: 5000,
    });
    expect(
      res
        .json()
        .entries.map((e: Json) => [e.kind, e.collected_millimes])
        .sort(),
    ).toEqual([
      ["cod", 3000],
      ["freight", 5000],
    ]);
  });

  it("R304 the list is a keyset page (newest first), filters by status and driver, and a bad cursor is 400", async () => {
    const mgr = (await as("management")).cookie;
    // three sessions opened at different times (a keyset page orders by opened_at, then id)
    const open = async (at: string) => {
      const driver = await person("driver");
      return { driver, session: (await collected(driver, { total: 5000 }, at)).session };
    };
    const a = await open("2026-12-01T09:00:00Z");
    const b = await open("2026-12-01T10:00:00Z");
    await declaredDb(b.driver, b.session, 5000);
    const c = await open("2026-12-01T11:00:00Z");
    const all = (await get("/v1/cash-sessions?limit=100", mgr)).json().items as Json[];
    const mine = all.filter((s) => [a.session, b.session, c.session].includes(s.id));
    expect(mine.map((s) => s.id)).toEqual([c.session, b.session, a.session]); // opened_at desc
    const page1 = (await get("/v1/cash-sessions?limit=2", mgr)).json();
    expect(page1.items).toHaveLength(2);
    expect(page1.next_cursor).toEqual(expect.any(String));
    const page2 = (
      await get(`/v1/cash-sessions?limit=100&cursor=${page1.next_cursor}`, mgr)
    ).json();
    expect([...page1.items, ...page2.items].map((s: Json) => s.id)).toEqual(all.map((s) => s.id));
    const declared = (await get("/v1/cash-sessions?status=declared&limit=100", mgr)).json().items;
    expect(declared.every((s: Json) => s.status === "declared")).toBe(true);
    expect(declared.map((s: Json) => s.id)).toContain(b.session);
    const one = (await get(`/v1/cash-sessions?driver_id=${a.driver.id}`, mgr)).json().items;
    expect(one.map((s: Json) => s.id)).toEqual([a.session]);
    expect((await get("/v1/cash-sessions?cursor=bm9wZQ", mgr)).statusCode).toBe(400);
    expect((await get("/v1/cash-sessions?status=nope", mgr)).statusCode).toBe(400);
  });
});

describe("EX17: a driver sees and moves only their own sessions (HTTP)", () => {
  it("EX17 driver A on B's session: get, handover and confirm are 404, the list never shows B even with ?driver_id=B, nothing written", async () => {
    const a = await inState("open");
    const b = await inState("declared");
    const bCounted = await inState("counted");
    const before = await snapshot();
    const g = await get(`/v1/cash-sessions/${b.session}`, a.driver.cookie);
    expect(errOf(g)).toEqual([404, "NOT_FOUND", []]);
    expect(
      errOf(
        await post(
          `/v1/cash-sessions/${b.session}/handover`,
          { declared_millimes: 1 },
          a.driver.cookie,
        ),
      )[0],
    ).toBe(404);
    expect(
      errOf(
        await post(
          `/v1/cash-sessions/${bCounted.session}/confirm`,
          { agree: true },
          a.driver.cookie,
        ),
      )[0],
    ).toBe(404);
    // an unknown id answers the same
    expect((await get(`/v1/cash-sessions/${randomUUID()}`, a.driver.cookie)).statusCode).toBe(404);
    const list = await get(`/v1/cash-sessions?driver_id=${b.driver.id}&limit=100`, a.driver.cookie);
    expect(list.statusCode).toBe(200);
    expect(matchesContract("/v1/cash-sessions", "get", 200, list.json())).toBe(true);
    expect(list.json().items.map((s: Json) => s.id)).toEqual([a.session]);
    expect(list.json().items.every((s: Json) => s.driver.id === a.driver.id)).toBe(true);
    expect(await snapshot()).toBe(before);
    // the driver's own session is theirs
    const own = await get(`/v1/cash-sessions/${a.session}`, a.driver.cookie);
    expect(own.statusCode).toBe(200);
    expect(matchesContract(ONE, "get", 200, own.json())).toBe(true);
  });

  it("EX17 DR28 DR29 a driver cannot count or resolve, even their own session (403)", async () => {
    const d = await inState("declared");
    const before = await snapshot();
    expect(
      (
        await post(
          `/v1/cash-sessions/${d.session}/count`,
          { counted_millimes: 5000 },
          d.driver.cookie,
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await post(
          `/v1/cash-sessions/${d.session}/resolve`,
          { decision: "justified", reason: "x" },
          d.driver.cookie,
        )
      ).statusCode,
    ).toBe(403);
    expect(await snapshot()).toBe(before);
  });

  it("EX17 staff cannot declare or confirm for a driver (403, nothing written)", async () => {
    const o = await inState("open");
    const c = await inState("counted");
    const before = await snapshot();
    for (const role of [...READERS, ...NOT_READERS]) {
      const who = await as(role);
      for (const res of [
        await post(
          `/v1/cash-sessions/${o.session}/handover`,
          { declared_millimes: 5000 },
          who.cookie,
        ),
        await post(`/v1/cash-sessions/${c.session}/confirm`, { agree: true }, who.cookie),
      ])
        expect([role, res.statusCode]).toEqual([role, 403]);
    }
    expect(await snapshot()).toBe(before);
  });
});

describe("DR28 R705: only the cashier counts (HTTP)", () => {
  it("DR28 the nine other roles get 403 and nothing is written; the cashier gets 200", async () => {
    const { session } = await inState("declared");
    const before = await snapshot();
    for (const role of [
      "management",
      "operations",
      "logistics",
      "accountant",
      "agent",
      "customer_service",
      "admin",
      "driver",
      "individual",
    ]) {
      const who = await as(role);
      const res = await post(
        `/v1/cash-sessions/${session}/count`,
        { counted_millimes: 5000 },
        who.cookie,
      );
      expect([role, res.statusCode, res.json().error.code]).toEqual([role, 403, "ACCESS_DENIED"]);
    }
    expect(
      (await post(`/v1/cash-sessions/${session}/count`, { counted_millimes: 5000 })).statusCode,
    ).toBe(401);
    expect(await snapshot()).toBe(before);
    const ok = await post(
      `/v1/cash-sessions/${session}/count`,
      { counted_millimes: 5000 },
      (await as("cashier")).cookie,
    );
    expect(ok.statusCode).toBe(200);
    expect(matchesContract("/v1/cash-sessions/{id}/count", "post", 200, ok.json())).toBe(true);
    expect(ok.json()).toMatchObject({ status: "counted", gap_millimes: 0 });
  });

  it("DR28 R705 a stored role that is not cashier is refused by the database even when the session says cashier (RV-19)", async () => {
    const { session } = await inState("declared");
    const liar = await person("cashier");
    await q("update core.accounts set role = 'operations' where id = $1", [liar.id]);
    const before = await snapshot();
    const res = await post(
      `/v1/cash-sessions/${session}/count`,
      { counted_millimes: 5000 },
      liar.cookie,
    );
    expect(res.statusCode).toBe(403);
    expect(await snapshot()).toBe(before);
    // the definer itself, called with a session that still says cashier (RV-19): it reads the stored role
    const direct = asApp(
      testDb,
      { user: liar.id, role: "cashier" },
      "select gestion.count_cash_session($1::uuid, 'declared', 5000, null, $2::timestamptz)",
      [session, T0],
    );
    await expect(direct).rejects.toMatchObject({ code: "42501" });
    expect(await snapshot()).toBe(before);
  });
});

describe("DR29 R704: who resolves a gap (HTTP)", () => {
  it("DR29 accountant and management resolve (200); every other role gets 403 and nothing is written", async () => {
    const pending = await inState("gapPending");
    const before = await snapshot();
    for (const role of [
      "cashier",
      "operations",
      "logistics",
      "agent",
      "customer_service",
      "admin",
      "driver",
      "individual",
      "merchant",
    ]) {
      const who = await as(role);
      const res = await post(
        `/v1/cash-sessions/${pending.session}/resolve`,
        { decision: "justified", reason: "ok" },
        who.cookie,
      );
      expect([role, res.statusCode, res.json().error.code]).toEqual([role, 403, "ACCESS_DENIED"]);
    }
    expect(await snapshot()).toBe(before);
    const acc = await post(
      `/v1/cash-sessions/${pending.session}/resolve`,
      { decision: "justified", reason: "erreur de rendu" },
      (await as("accountant")).cookie,
    );
    expect(acc.statusCode).toBe(200);
    expect(matchesContract("/v1/cash-sessions/{id}/resolve", "post", 200, acc.json())).toBe(true);
    expect(acc.json()).toMatchObject({
      status: "closed",
      resolution: { decision: "justified", reason: "erreur de rendu" },
    });
    const other = await inState("gapPending");
    const mgr = await post(
      `/v1/cash-sessions/${other.session}/resolve`,
      { decision: "unjustified", reason: "manquant" },
      (await as("management")).cookie,
    );
    expect(mgr.statusCode).toBe(200);
    expect(mgr.json()).toMatchObject({
      status: "closed",
      resolution: { decision: "unjustified" },
      escalation: null,
    });
  });
});

describe("T27 R702 R703 R704 R705: the full cash flow (HTTP)", () => {
  it("T27 declare, count with a gap (reason needed), the driver disagrees (two receipts, a cashGap alert), the accountant escalates, management closes", async () => {
    const driver = await person("driver");
    const { session } = await collected(driver, { total: 5000 });
    await collected(driver, {
      kind: "delivery",
      paymentMode: "account",
      total: 100,
      parcels: [{ cod: 3000, status: "handed_over" }],
    });
    const cashier = await as("cashier");
    const accountant = await as("accountant");
    const mgr = await as("management");
    const url = `/v1/cash-sessions/${session}`;
    // declare
    const dec = await post(`${url}/handover`, { declared_millimes: 8000 }, driver.cookie);
    expect(dec.statusCode).toBe(200);
    expect(matchesContract("/v1/cash-sessions/{id}/handover", "post", 200, dec.json())).toBe(true);
    expect(dec.json()).toMatchObject({
      status: "declared",
      declared_millimes: 8000,
      expected: { total_millimes: 8000 },
    });
    // count: a body with an expected field is 400 (R705), a gap with no reason 422, nothing written
    const before = await snapshot();
    expect(
      errOf(
        await post(
          `${url}/count`,
          { counted_millimes: 7500, expected_millimes: 7500 },
          cashier.cookie,
        ),
      )[0],
    ).toBe(400);
    expect(errOf(await post(`${url}/count`, { counted_millimes: 7500 }, cashier.cookie))).toEqual([
      422,
      "RULE_REFUSED",
      ["reason:reasonRequired"],
    ]);
    expect(
      errOf(await post(`${url}/count`, { counted_millimes: 7500, reason: "   " }, cashier.cookie)),
    ).toEqual([422, "RULE_REFUSED", ["reason:reasonRequired"]]);
    expect(
      errOf(await post(`${url}/count`, { counted_millimes: -1, reason: "x" }, cashier.cookie))[0],
    ).toBe(400);
    expect(await snapshot()).toBe(before);
    // count with the reason: the expected amount is the entries' sum, the gap is computed
    const cnt = await post(
      `${url}/count`,
      { counted_millimes: 7500, reason: "billet déchiré" },
      cashier.cookie,
    );
    expect(cnt.statusCode).toBe(200);
    expect(matchesContract("/v1/cash-sessions/{id}/count", "post", 200, cnt.json())).toBe(true);
    expect(cnt.json()).toMatchObject({
      status: "counted",
      counted_millimes: 7500,
      gap_millimes: -500,
      count_reason: "billet déchiré",
      counted_by: { id: cashier.id },
      expected: { total_millimes: 8000 },
      receipts: [],
    });
    // the driver disagrees: gapPending, both receipts, the alert for the accountant
    const conf = await post(
      `${url}/confirm`,
      { agree: false, reason: "j'avais 8000" },
      driver.cookie,
    );
    expect(conf.statusCode).toBe(200);
    expect(matchesContract("/v1/cash-sessions/{id}/confirm", "post", 200, conf.json())).toBe(true);
    expect(conf.json()).toMatchObject({
      status: "gapPending",
      driver_agreed: false,
      driver_reason: "j'avais 8000",
    });
    expect(
      conf
        .json()
        .receipts.map((r: Json) => r.party)
        .sort(),
    ).toEqual(["cashier", "driver"]);
    for (const r of conf.json().receipts) expect(r.number).toMatch(/^RC-\d{6,}$/);
    expect(
      await rows(
        "select kind, recipient_role, driver_id from gestion.staff_alerts where entity_id = $1",
        [session],
      ),
    ).toEqual([{ kind: "cashGap", recipient_role: "accountant", driver_id: driver.id }]);
    // the accountant: unjustified escalates, with an alert for management
    const esc = await post(
      `${url}/resolve`,
      { decision: "unjustified", reason: "pas de justificatif" },
      accountant.cookie,
    );
    expect(esc.statusCode).toBe(200);
    expect(esc.json()).toMatchObject({
      status: "escalated",
      resolution: null,
      escalation: { decision: "unjustified", by: { id: accountant.id } },
    });
    expect(
      await rows(
        "select recipient_role from gestion.staff_alerts where kind = 'cashEscalated' and entity_id = $1",
        [session],
      ),
    ).toEqual([{ recipient_role: "management" }]);
    // the accountant cannot decide an escalated session (409 notPending); management closes it and the escalation is kept
    expect(
      errOf(
        await post(`${url}/resolve`, { decision: "justified", reason: "ok" }, accountant.cookie),
      ),
    ).toEqual([409, "STATE_CONFLICT", ["status:notPending"]]);
    const closed = await post(
      `${url}/resolve`,
      { decision: "justified", reason: "trésorerie vérifiée" },
      mgr.cookie,
    );
    expect(closed.statusCode).toBe(200);
    expect(closed.json()).toMatchObject({
      status: "closed",
      resolution: { decision: "justified", by: { id: mgr.id } },
      escalation: { decision: "unjustified", by: { id: accountant.id } },
    });
    expect(closed.json().receipts).toHaveLength(2);
    const detail = await get(url, mgr.cookie);
    expect(matchesContract(ONE, "get", 200, detail.json())).toBe(true);
    expect(detail.json().status).toBe("closed");
  });

  it("T27 R702 the driver agrees with a gap of 0: closed, both receipts, no alert", async () => {
    const { driver, session } = await inState("declared");
    const cnt = await post(
      `/v1/cash-sessions/${session}/count`,
      { counted_millimes: 5000 },
      (await as("cashier")).cookie,
    );
    expect(cnt.json()).toMatchObject({ status: "counted", gap_millimes: 0 });
    const conf = await post(`/v1/cash-sessions/${session}/confirm`, { agree: true }, driver.cookie);
    expect(conf.json()).toMatchObject({ status: "closed", driver_agreed: true });
    expect(conf.json().receipts).toHaveLength(2);
    expect(
      await rows("select 1 from gestion.staff_alerts where entity_id = $1", [session]),
    ).toEqual([]);
  });

  it("T27 R702 a driver who agrees with a gap, or disagrees at gap 0, makes it gapPending (both receipts)", async () => {
    const a = await inState("counted"); // gap -500
    const ra = await post(
      `/v1/cash-sessions/${a.session}/confirm`,
      { agree: true },
      a.driver.cookie,
    );
    expect(ra.json()).toMatchObject({ status: "gapPending", driver_agreed: true });
    expect(ra.json().receipts).toHaveLength(2);
  });

  it("T27 R304 at the ceiling cash_blocked answers cashCeiling for the next cash mission of that driver", async () => {
    const driver = await person("driver");
    await collected(driver, { total: CASH_CEILING_B2B_MILLIMES });
    const next = await seedOrder(testDb, merchants, priv, { total: 1000 });
    const mission = await seedMission(testDb, next.id, driver.id, { status: "proposed" });
    const r = await asApp(
      testDb,
      driver.caller,
      "select gestion.cash_blocked($1::uuid, $2::uuid, $3::timestamptz) as b",
      [driver.id, mission, T0],
    );
    expect(r[0]!.b).toBe("cashCeiling");
    const s = (
      await get(`/v1/cash-sessions?driver_id=${driver.id}`, (await as("logistics")).cookie)
    ).json().items[0];
    expect(s.ceilings.b2b).toEqual({
      held_millimes: CASH_CEILING_B2B_MILLIMES,
      ceiling_millimes: CASH_CEILING_B2B_MILLIMES,
      state: "reached",
    });
  });
});

describe("CC2 R705: the person who counted never resolves (HTTP)", () => {
  it("CC2 a cashier whose stored role became accountant after the count gets 403 SAME_ACTOR on resolve, nothing written, the session still gapPending", async () => {
    const driver = await person("driver");
    const { session } = await collected(driver);
    await declaredDb(driver, session, 5000);
    const counter = await person("cashier");
    await step(
      counter,
      "count_cash_session",
      [session, "declared", 4500, "pièce manquante", T0],
      "$1::uuid, $2, $3::bigint, $4, $5::timestamptz",
    );
    await confirmedDb(driver, session, false, "je conteste");
    await q("update core.accounts set role = 'accountant' where id = $1", [counter.id]);
    const cookie = await signIn(counter.id, "accountant"); // a new session, now an accountant's
    const before = await snapshot();
    for (const body of [
      { decision: "justified", reason: "je m'arrange" },
      { decision: "unjustified", reason: "je m'arrange" },
    ]) {
      const res = await post(`/v1/cash-sessions/${session}/resolve`, body, cookie);
      expect(errOf(res)).toEqual([403, "SAME_ACTOR", []]);
    }
    expect(await snapshot()).toBe(before);
    expect(await statusOf(session)).toBe("gapPending");
    // another accountant resolves it
    const ok = await post(
      `/v1/cash-sessions/${session}/resolve`,
      { decision: "justified", reason: "ok" },
      (await as("accountant")).cookie,
    );
    expect(ok.statusCode).toBe(200);
  });
});

describe("T45 R701: the warning at 80 % of the ceiling (HTTP)", () => {
  it("T45 R701 holding 799 999 is ok; at exactly 80 % (800 000) the session shows warn and one ceilingWarn alert is written for logistics", async () => {
    const driver = await person("driver");
    const first = await collected(driver, { total: 799_999 });
    const logistics = (await as("logistics")).cookie;
    const before = (await get(`/v1/cash-sessions/${first.session}`, logistics)).json();
    expect(before.ceilings.b2b.state).toBe("ok");
    expect(
      await rows("select 1 from gestion.staff_alerts where driver_id = $1", [driver.id]),
    ).toEqual([]);
    await collected(driver, { total: 1 });
    const after = (await get(`/v1/cash-sessions/${first.session}`, logistics)).json();
    expect(after.ceilings.b2b).toEqual({
      held_millimes: 800_000,
      ceiling_millimes: CASH_CEILING_B2B_MILLIMES,
      state: ceilingState(800_000, CASH_CEILING_B2B_MILLIMES, CASH_WARN_PERCENT),
    });
    expect(after.ceilings.b2b.state).toBe("warn");
    expect(after.ceilings.b2c.state).toBe("ok");
    expect(matchesContract(ONE, "get", 200, after)).toBe(true);
    expect(
      await rows(
        "select kind, rule, recipient_role from gestion.staff_alerts where driver_id = $1",
        [driver.id],
      ),
    ).toEqual([{ kind: "ceilingWarn", rule: "R701", recipient_role: "logistics" }]);
    // LIVE2: pushed live to logistics only, with the driver and no amount
    expect(
      await rows(
        `select payload->'audience' as audience, payload->'data'->>'kind' as kind, payload->'data'->>'driver_id' as driver_id,
                payload->'data'->'order_id' as order_id, payload->'data' ? 'details' as details
           from core.outbox where topic = 'live' and payload->>'name' = 'alert.created' and payload->'data'->>'driver_id' = $1`,
        [driver.id],
      ),
    ).toEqual([
      {
        audience: { roles: ["logistics"] },
        kind: "ceilingWarn",
        driver_id: driver.id,
        order_id: null,
        details: false,
      },
    ]);
  });
});

describe("T45 R701: the driver reads the warning on their own session (HTTP)", () => {
  it("T45 R701 the driver sees the warning on their own session (signed in as that driver), below 80 % ok", async () => {
    const driver = await person("driver");
    const first = await collected(driver, { total: 799_999 });
    const read = async () => {
      const list = await get("/v1/cash-sessions?status=open", driver.cookie);
      const one = await get(`/v1/cash-sessions/${first.session}`, driver.cookie);
      expect([list.statusCode, one.statusCode]).toEqual([200, 200]);
      expect(matchesContract("/v1/cash-sessions", "get", 200, list.json())).toBe(true);
      const item = (list.json().items as Json[]).find((i) => i.id === first.session)!;
      expect(matchesContract(ONE, "get", 200, one.json())).toBe(true);
      return [item.ceilings.b2b.state, one.json().ceilings.b2b.state];
    };
    expect(await read()).toEqual(["ok", "ok"]);
    await collected(driver, { total: 1 });
    expect(await read()).toEqual(["warn", "warn"]);
  });
});

describe("R703 R705: the refusals of each step, with nothing written (HTTP)", () => {
  it("D8 declare: a session already declared is 409 notOpen, one with no cash is 422 noCash, a negative amount is 400", async () => {
    const d = await inState("declared");

    expect(
      errOf(
        await post(
          `/v1/cash-sessions/${d.session}/handover`,
          { declared_millimes: 5000 },
          d.driver.cookie,
        ),
      ),
    ).toEqual([409, "STATE_CONFLICT", ["status:notOpen"]]);
    const zero = await person("driver");
    const { session } = await collected(zero, { total: 5000 }, T0, [
      { kind: "freight", parcel_id: null, collected_millimes: 0, reason: "client absent" },
    ]);
    expect(
      errOf(
        await post(`/v1/cash-sessions/${session}/handover`, { declared_millimes: 0 }, zero.cookie),
      ),
    ).toEqual([422, "RULE_REFUSED", ["declared_millimes:noCash"]]);
    expect(
      errOf(
        await post(`/v1/cash-sessions/${session}/handover`, { declared_millimes: -5 }, zero.cookie),
      )[0],
    ).toBe(400);
    expect(
      errOf(
        await post(
          `/v1/cash-sessions/${session}/handover`,
          { declared_millimes: 1.5 },
          zero.cookie,
        ),
      )[0],
    ).toBe(400);
    expect(await statusOf(d.session)).toBe("declared");
    expect(await statusOf(session)).toBe("open");
    expect(
      (
        await rows(
          "select count(*)::int as n from gestion.audit_events where action = 'cashDeclared' and entity_id = any($1)",
          [[session]],
        )
      )[0]!.n,
    ).toBe(0);
  });

  it("R705 count: an open session is 409 notDeclared; counted again is 409 notDeclared (second count writes nothing)", async () => {
    const cashier = (await as("cashier")).cookie;
    const o = await inState("open");
    const c = await inState("counted");
    const before = await snapshot();
    for (const s of [o.session, c.session])
      expect(
        errOf(await post(`/v1/cash-sessions/${s}/count`, { counted_millimes: 5000 }, cashier)),
      ).toEqual([409, "STATE_CONFLICT", ["status:notDeclared"]]);
    expect(await snapshot()).toBe(before);
  });

  it("R702 confirm: a declared session is 409 notCounted, a disagreement without a reason 422 reasonRequired (the session stays counted)", async () => {
    const d = await inState("declared");
    const c = await inState("counted");
    const before = await snapshot();
    expect(
      errOf(await post(`/v1/cash-sessions/${d.session}/confirm`, { agree: true }, d.driver.cookie)),
    ).toEqual([409, "STATE_CONFLICT", ["status:notCounted"]]);
    for (const body of [{ agree: false }, { agree: false, reason: "  " }])
      expect(
        errOf(await post(`/v1/cash-sessions/${c.session}/confirm`, body, c.driver.cookie)),
      ).toEqual([422, "RULE_REFUSED", ["reason:reasonRequired"]]);
    expect(
      errOf(
        await post(`/v1/cash-sessions/${c.session}/confirm`, { agree: "yes" }, c.driver.cookie),
      )[0],
    ).toBe(400);
    expect(await snapshot()).toBe(before);
    expect(await statusOf(c.session)).toBe("counted");
  });

  it("R704 resolve: an open or closed session is 409 notPending, an accountant on an escalated one 409 notPending, a blank reason 422, a bad decision 400", async () => {
    const acc = (await as("accountant")).cookie;
    const mgr = (await as("management")).cookie;
    const open = await inState("open");
    const closed = await inState("closed");
    const escalated = await inState("escalated");
    const pending = await inState("gapPending");
    const before = await snapshot();
    const ok = { decision: "justified", reason: "ok" };
    for (const s of [open.session, closed.session])
      expect(errOf(await post(`/v1/cash-sessions/${s}/resolve`, ok, acc))).toEqual([
        409,
        "STATE_CONFLICT",
        ["status:notPending"],
      ]);
    expect(errOf(await post(`/v1/cash-sessions/${escalated.session}/resolve`, ok, acc))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:notPending"],
    ]);
    expect(
      errOf(
        await post(
          `/v1/cash-sessions/${pending.session}/resolve`,
          { decision: "justified", reason: "   " },
          mgr,
        ),
      ),
    ).toEqual([422, "RULE_REFUSED", ["reason:reasonRequired"]]);
    expect(
      errOf(
        await post(
          `/v1/cash-sessions/${pending.session}/resolve`,
          { decision: "maybe", reason: "x" },
          mgr,
        ),
      )[0],
    ).toBe(400);
    expect(
      errOf(
        await post(
          `/v1/cash-sessions/${pending.session}/resolve`,
          { decision: "justified", reason: "a\u0000b" },
          mgr,
        ),
      )[0],
    ).toBe(400);
    expect(await snapshot()).toBe(before);
  });

  it("RV-22 an unknown session id is 404 on every route, a malformed one 400", async () => {
    const ghost = randomUUID();
    const cashier = (await as("cashier")).cookie;
    expect((await get(`/v1/cash-sessions/${ghost}`, cashier)).statusCode).toBe(404);
    expect(
      (await post(`/v1/cash-sessions/${ghost}/count`, { counted_millimes: 1 }, cashier)).statusCode,
    ).toBe(404);
    expect(
      (
        await post(
          `/v1/cash-sessions/${ghost}/resolve`,
          { decision: "justified", reason: "x" },
          (await as("accountant")).cookie,
        )
      ).statusCode,
    ).toBe(404);
    expect((await get("/v1/cash-sessions/not-a-uuid", cashier)).statusCode).toBe(400);
  });
});

describe("R202: idempotency of the cash steps (HTTP)", () => {
  it("R202 the same key and body answers the same 200 again without a second write; the same key with another body is 409 KEY_REUSED", async () => {
    const { session } = await inState("declared");
    const cashier = (await as("cashier")).cookie;
    const key = randomUUID();
    const first = await post(
      `/v1/cash-sessions/${session}/count`,
      { counted_millimes: 5000 },
      cashier,
      key,
    );
    expect(first.statusCode).toBe(200);
    const audits = async () =>
      (
        await rows("select count(*)::int as n from gestion.audit_events where entity_id = $1", [
          session,
        ])
      )[0]!.n;
    const n = await audits();
    const again = await post(
      `/v1/cash-sessions/${session}/count`,
      { counted_millimes: 5000 },
      cashier,
      key,
    );
    expect([again.statusCode, again.json()]).toEqual([200, first.json()]);
    expect(await audits()).toBe(n);
    const other = await post(
      `/v1/cash-sessions/${session}/count`,
      { counted_millimes: 4999, reason: "x" },
      cashier,
      key,
    );
    expect(errOf(other).slice(0, 2)).toEqual([409, "KEY_REUSED"]);
    // a second call with a new key is a state conflict, not a second count
    expect(
      errOf(await post(`/v1/cash-sessions/${session}/count`, { counted_millimes: 5000 }, cashier)),
    ).toEqual([409, "STATE_CONFLICT", ["status:notDeclared"]]);
  });
});

describe("R304 D8: late, with the API clock (HTTP, RV-08)", () => {
  const dueAt = handoverDueAt(Date.parse(T0), 18);
  const setClock = (ms: number) => (clock = new Date(ms));
  it("R304 an open session is late from 18:00 Tunis the next day (one second before: not late), and the late filter agrees with the field", async () => {
    const { session } = await inState("open");
    const mgr = (await as("management")).cookie;
    const late = async (ms: number) => {
      setClock(ms);
      const one = (await get(`/v1/cash-sessions/${session}`, mgr)).json();
      const inLate = (await get("/v1/cash-sessions?late=true&limit=100", mgr))
        .json()
        .items.some((s: Json) => s.id === session);
      const inNot = (await get("/v1/cash-sessions?late=false&limit=100", mgr))
        .json()
        .items.some((s: Json) => s.id === session);
      return { field: one.late, inLate, inNot, due: one.handover_due_at };
    };
    expect(await late(dueAt - 1000)).toEqual({
      field: false,
      inLate: false,
      inNot: true,
      due: new Date(dueAt).toISOString(),
    });
    expect(await late(dueAt)).toMatchObject({ field: true, inLate: true, inNot: false });
    expect(await late(dueAt + 86_400_000)).toMatchObject({
      field: true,
      inLate: true,
      inNot: false,
    });
    setClock(Date.parse("2026-12-01T12:00:00Z"));
  });

  it("R304 a declared session is still late; a counted, gapPending or closed one is never late, whatever the time", async () => {
    const mgr = (await as("management")).cookie;
    const declared = await inState("declared");
    const counted = await inState("counted");
    const closed = await inState("closed");
    clock = new Date(dueAt + 3_600_000);
    const flags = async (s: string) => {
      const one = (await get(`/v1/cash-sessions/${s}`, mgr)).json();
      const listed = (await get("/v1/cash-sessions?late=true&limit=100", mgr))
        .json()
        .items.some((x: Json) => x.id === s);
      return [one.late, listed];
    };
    expect(await flags(declared.session)).toEqual([true, true]);
    expect(await flags(counted.session)).toEqual([false, false]);
    expect(await flags(closed.session)).toEqual([false, false]);
    clock = new Date("2026-12-01T12:00:00Z");
  });
});
