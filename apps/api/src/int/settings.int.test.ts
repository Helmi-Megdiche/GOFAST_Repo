/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { claimsOptions } from "../claims/wiring.ts";
import { dashboardOptions } from "../dashboard/wiring.ts";
import { Db } from "../db/index.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { FakeScanner } from "../files/scan.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { account, asApp, individual, seedMission, seedOrder } from "./cash-seed.ts";
import { expectDbError, seedMerchants, startRedis, startTestDb, type TestDb } from "./harness.ts";

// ADM3 (DR34, CC3, T54): the ceilings, rates and thresholds over HTTP, against a real database and Redis: asked by admin, approved by
// management and never by the author, what the approved value really changes, the delivery promise, and the audit log. All data is fake.

const ORIGIN = "https://gofast.example";
const MAX = Number.MAX_SAFE_INTEGER;

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
let merchants: Awaited<ReturnType<typeof seedMerchants>>;
/** The API clock: null is the real one. */
let clock: number | null = null;
const now = () => new Date(clock ?? Date.now());
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];

beforeAll(async () => {
  testDb = await startTestDb();
  merchants = await seedMerchants(testDb);
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6), now };
  const auth = authOptions(
    { nodeEnv: "test", allowedOrigins: [ORIGIN] },
    { ...deps, now: undefined },
  );
  const merged = mergeOptions(
    auth,
    pricingOptions(deps),
    ordersOptions(deps),
    merchantsOptions(deps),
    dashboardOptions(deps),
    claimsOptions({
      ...deps,
      attachments: { files: new MemoryFileStore(), scanner: new FakeScanner() },
    }),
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
type Who = { id: string; cookie: string; role: string };
let ipSeq = 0;
const call = async (
  method: "GET" | "POST",
  url: string,
  opts: { body?: unknown; who?: Who; key?: string } = {},
): Promise<{ status: number; body: Json }> => {
  const res = await app.inject({
    method,
    url,
    remoteAddress: `10.86.0.${(ipSeq += 1) % 250}`,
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

async function person(role: string): Promise<Who> {
  const customer = role === "individual" || role === "merchant";
  const id = await account(testDb, role);
  if (role === "merchant")
    await q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
      [merchants.companyA, id],
    );
  const { v } = await one(
    "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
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
  const cookie = await new SessionStore(redis).create(id, !customer, v as string, driver);
  return { id, cookie, role };
}

let admin: Who;
let mgmt: Who;
let mgmt2: Who;
let ops: Who;
beforeAll(async () => {
  admin = await person("admin");
  mgmt = await person("management");
  mgmt2 = await person("management");
  ops = await person("operations");
});

const ask = (name: string, value: number | null, over: Json = {}, who = admin) =>
  call("POST", "/v1/setting-changes", { who, body: { setting: name, value, ...over } });
const asked = async (name: string, value: number | null, over: Json = {}, who = admin) => {
  const res = await ask(name, value, over, who);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
};
const approve = (id: string, who = mgmt, key?: string) =>
  call("POST", `/v1/setting-changes/${id}/approve`, { who, key });
const approved = async (name: string, value: number | null, over: Json = {}) => {
  const res = await approve((await asked(name, value, over)).id as string);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const setting = async (name: string) =>
  ((await call("GET", "/v1/settings", { who: mgmt })).body.items as Json[]).find(
    (s) => s.setting === name,
  )!;
const listed = async (query = "") =>
  (await call("GET", `/v1/setting-changes?limit=100${query}`, { who: admin })).body.items as Json[];
const column = async (name: string) => {
  const { v } = await one(`select ${name}::text as v from core.pricing_settings`);
  return v === null ? null : Number(v);
};
const counts = async () =>
  one(
    `select (select count(*)::int from gestion.setting_changes) as changes,
            (select count(*)::int from gestion.audit_events where entity = 'setting') as events`,
  );

const contract = async (limit: number, approveIt = true) => {
  const company = (
    await one(
      "insert into core.companies (legal_name) values ('Boutique Test Plafond') returning id",
    )
  ).id as string;
  const made = await call("POST", "/v1/contracts", {
    who: ops,
    body: {
      company_id: company,
      credit_limit_millimes: limit,
      payment_terms_days: 30,
      cod_cycle: "weekly",
    },
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  if (approveIt)
    expect((await call("POST", `/v1/contracts/${made.body.id}/approve`, { who: ops })).status).toBe(
      200,
    );
  return { id: made.body.id as string, company };
};
const limitOf = async (id: string) =>
  Number(
    (await one("select credit_limit_millimes as v from core.contracts where id = $1", [id])).v,
  );

describe("DR34 CC3: who asks and who approves", () => {
  it("CC3 T54: the author, even after the stored role became management, gets 403 SAME_ACTOR and nothing is written; another management account approves", async () => {
    const author = await person("admin");
    const made = await asked("cash_handover_cutoff_hour", 17, {}, author);
    expect(made).toMatchObject({
      setting: "cash_handover_cutoff_hour",
      unit: "hour",
      contract_id: null,
      company_id: null,
      company_name: null,
      value_before: 18,
      value_after: 17,
      status: "pending",
      outdated: false,
      requested_by: author.id,
      approved_by: null,
      approved_at: null,
    });
    // pending changes nothing
    expect(await column("cash_handover_cutoff_hour")).toBe(18);
    await q("update core.accounts set role = 'management' where id = $1", [author.id]);
    const before = await counts();
    expect(refusal(await approve(made.id as string, author))).toEqual([
      403,
      "SAME_ACTOR",
      ["status:requestedBySelf"],
    ]);
    expect(await counts()).toEqual(before);
    expect(
      await one(
        "select status, approved_by, approved_at from gestion.setting_changes where id=$1",
        [made.id],
      ),
    ).toEqual({ status: "pending", approved_by: null, approved_at: null });
    expect(await column("cash_handover_cutoff_hour")).toBe(18);

    const done = await approve(made.id as string);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ status: "approved", approved_by: mgmt.id, outdated: false });
    expect(await column("cash_handover_cutoff_hour")).toBe(17);
    expect(await setting("cash_handover_cutoff_hour")).toEqual({
      setting: "cash_handover_cutoff_hour",
      unit: "hour",
      value: 17,
      texts: null,
      point: null,
      nullable: false,
      minimum: 0,
      maximum: 23,
      changed_at: done.body.approved_at,
      changed_by: mgmt.id,
    });
    // already approved: the author is still refused as the author, anyone else as notPending
    expect((await approve(made.id as string, author)).status).toBe(403);
    expect(refusal(await approve(made.id as string, mgmt2))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:notPending"],
    ]);
  });

  it("DR34: admin asks, management approves, both read; every other role gets 403 and nothing is written", async () => {
    const made = await asked("cash_warn_percent", 81);
    const before = await counts();
    const roles = [
      "operations",
      "agent",
      "logistics",
      "customer_service",
      "accountant",
      "cashier",
      "driver",
      "individual",
      "merchant",
      "management",
      "admin",
    ];
    for (const role of roles) {
      const who = await person(role);
      const reads = role === "management" || role === "admin" ? 200 : 403;
      for (const url of ["/v1/settings", "/v1/setting-changes"])
        expect((await call("GET", url, { who })).status, `${role} ${url}`).toBe(reads);
      if (role !== "admin")
        expect((await ask("cash_warn_percent", 82, {}, who)).status, `${role} asks`).toBe(403);
      if (role !== "management")
        expect((await approve(made.id as string, who)).status, `${role} approves`).toBe(403);
    }
    expect(await counts()).toEqual(before);
    expect((await call("GET", "/v1/settings")).status).toBe(401);
  });

  it("CC3 DR34: management and admin read the names of who asked and who approved", async () => {
    const author = await person("admin");
    const approver = await person("management");
    await q("update core.accounts set full_name = 'Admin Test' where id = $1", [author.id]);
    await q("update core.accounts set full_name = 'Direction Test' where id = $1", [approver.id]);
    const made = await asked("cash_warn_percent", 83, {}, author);
    expect(made).toMatchObject({ requested_by_name: "Admin Test", approved_by_name: null });
    const done = await approve(made.id as string, approver);
    expect(done.body).toMatchObject({
      requested_by_name: "Admin Test",
      approved_by_name: "Direction Test",
    });
    for (const who of [mgmt, admin]) {
      const res = await call("GET", "/v1/setting-changes?limit=100", { who });
      expect((res.body.items as Json[]).find((c) => c.id === made.id)).toMatchObject({
        requested_by_name: "Admin Test",
        approved_by_name: "Direction Test",
      });
    }
  });

  it("DR34: every setting once, in the order of the contract, with the value in force", async () => {
    const items = (await call("GET", "/v1/settings", { who: admin })).body.items as Json[];
    expect(items.map((s) => s.setting)).toEqual(
      (await import("../settings/settings.repo.ts")).SETTING_NAMES,
    );
    for (const s of items) expect(s.value, s.setting).toBe(await column(s.setting as string));
    expect(items.find((s) => s.setting === "promise_express_hours")).toMatchObject({
      unit: "hours",
      value: 12,
      nullable: false,
      changed_at: null,
      changed_by: null,
    });
  });
});

describe("T40 R210: the delays before an order that waits is alerted", () => {
  it("T40 R210: both settings are listed in minutes, 15 for Express and 60 for the others", async () => {
    for (const [name, value] of [
      ["confirm_alert_express_minutes", 15],
      ["confirm_alert_standard_minutes", 60],
    ] as const)
      expect(await setting(name)).toMatchObject({
        unit: "minutes",
        value,
        nullable: false,
        minimum: 1,
        maximum: 10080,
      });
  });

  it("T40 R210: Express must stay strictly sooner, refused at the request, and nothing is written", async () => {
    const before = await counts();
    for (const [name, value] of [
      ["confirm_alert_express_minutes", 60],
      ["confirm_alert_express_minutes", 61],
      ["confirm_alert_standard_minutes", 15],
      ["confirm_alert_standard_minutes", 14],
    ] as const)
      expect(refusal(await ask(name, value)), `${name} ${value}`).toEqual([
        400,
        "VALIDATION_FAILED",
        ["value:invalid"],
      ]);
    expect(await counts()).toEqual(before);
  });

  it("T40 R210: two requests that cross: the second approval is 409 outdated and writes nothing", async () => {
    const express = await asked("confirm_alert_express_minutes", 40);
    const standard = await asked("confirm_alert_standard_minutes", 30);
    expect((await approve(standard.id as string)).status).toBe(200);
    const before = await counts();
    expect(refusal(await approve(express.id as string))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:outdated"],
    ]);
    expect(await counts()).toEqual(before);
    expect(await column("confirm_alert_express_minutes")).toBe(15);
    await approved("confirm_alert_standard_minutes", 60);
  });
});

describe("DR34: the refusals", () => {
  it("DR34: unchanged, unknown contract, unknown change, a contract missing or out of place, and they write nothing", async () => {
    const c = await contract(1000);
    const before = await counts();
    expect(refusal(await ask("promise_express_hours", 12))).toEqual([
      422,
      "RULE_REFUSED",
      ["value:unchanged"],
    ]);
    expect(refusal(await ask("credit_limit_millimes", 1000, { contract_id: c.id }))).toEqual([
      422,
      "RULE_REFUSED",
      ["value:unchanged"],
    ]);
    expect((await ask("credit_limit_millimes", 5, { contract_id: randomUUID() })).status).toBe(404);
    expect((await approve(randomUUID())).status).toBe(404);
    expect(refusal(await ask("credit_limit_millimes", 5))).toEqual([
      400,
      "VALIDATION_FAILED",
      ["contract_id:required"],
    ]);
    expect(refusal(await ask("cash_warn_percent", 5, { contract_id: c.id }))).toEqual([
      400,
      "VALIDATION_FAILED",
      ["contract_id:invalid"],
    ]);
    expect(refusal(await ask("credit_limit_millimes", null, { contract_id: c.id }))).toEqual([
      400,
      "VALIDATION_FAILED",
      ["value:invalid"],
    ]);
    expect((await ask("vat_millimes", 5)).status).toBe(400);
    expect((await ask("cash_warn_percent", 5.5)).status).toBe(400);
    expect(await counts()).toEqual(before);
  });

  it("DR34: the bounds and the null of every key are those of gestion.setting_rule", async () => {
    const c = await contract(1000);
    const rules = (
      await q(
        `select k.setting, r.* from unnest($1::text[]) k(setting) cross join lateral gestion.setting_rule(k.setting) r`,
        [
          [
            ...(await import("../settings/settings.repo.ts")).SETTING_NAMES,
            "credit_limit_millimes",
          ],
        ],
      )
    ).rows as Json[];
    expect(rules).toHaveLength(57);
    // FE-03: `forbidden_objects` takes a text, not a value; its bounds are those of each text (FE-03 below).
    for (const rule of rules.filter((r) => r.unit !== "texts" && r.unit !== "place")) {
      const name = rule.setting as string;
      const over = name === "credit_limit_millimes" ? { contract_id: c.id } : {};
      const [min, max] = [Number(rule.minimum), Number(rule.maximum)];
      const current = name === "credit_limit_millimes" ? await limitOf(c.id) : await column(name);
      for (const bad of [min - 1, ...(max < MAX ? [max + 1] : [MAX + 2])]) {
        const res = await ask(name, bad, over);
        expect([res.status, res.body.error.fields[0].name], `${name} ${bad}`).toEqual([
          400,
          "value",
        ]);
      }
      // R210: the two delays are also bound by each other (Express strictly sooner), so the other one in force narrows them.
      const goods =
        name === "confirm_alert_express_minutes"
          ? [min, (await column("confirm_alert_standard_minutes"))! - 1]
          : name === "confirm_alert_standard_minutes"
            ? [(await column("confirm_alert_express_minutes"))! + 1, max]
            : // D2: the answer time is never longer than the keeping time.
              name === "recipient_answer_hours"
              ? [min, (await column("depot_keeping_hours"))!]
              : name === "depot_keeping_hours"
                ? [(await column("recipient_answer_hours"))!, max]
                : [min, max];
      for (const good of goods)
        if (good !== current)
          expect((await ask(name, good, over)).status, `${name} ${good}`).toBe(201);
      // GES-02, BO-15: the five periods of the documents and `auto_dispatch_lead_minutes` are null at first: asking null again is "unchanged".
      if (rule.nullable && current === null)
        expect(refusal(await ask(name, null, over)), `${name} null`).toEqual([
          422,
          "RULE_REFUSED",
          ["value:unchanged"],
        ]);
      else if (rule.nullable)
        expect((await ask(name, null, over)).status, `${name} null`).toBe(201);
      else
        expect(refusal(await ask(name, null, over)), `${name} null`).toEqual([
          400,
          "VALIDATION_FAILED",
          ["value:invalid"],
        ]);
    }
  });

  it("DR34: a nullable rule is switched off and on again", async () => {
    await approved("mission_offer_seconds", null);
    expect(await column("mission_offer_seconds")).toBeNull();
    expect((await setting("mission_offer_seconds")).value).toBeNull();
    expect(refusal(await ask("mission_offer_seconds", null))).toEqual([
      422,
      "RULE_REFUSED",
      ["value:unchanged"],
    ]);
    expect((await approved("mission_offer_seconds", 90)).value_before).toBeNull();
    expect(await column("mission_offer_seconds")).toBe(90);
  });

  it("DR34: a request is outdated once another is approved; two approvals at once apply one", async () => {
    const first = await asked("auto_confirm_max_millimes", 200_000);
    const second = await asked("auto_confirm_max_millimes", 300_000);
    const both = await Promise.all([
      approve(first.id as string, mgmt),
      approve(second.id as string, mgmt2),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const lost = both.find((r) => r.status === 409)!;
    expect(refusal(lost)).toEqual([409, "STATE_CONFLICT", ["status:outdated"]]);
    const won = both.find((r) => r.status === 200)!;
    expect(await column("auto_confirm_max_millimes")).toBe(won.body.value_after);
    const rows = (await listed("&setting=auto_confirm_max_millimes&status=pending")).filter((r) =>
      [first.id, second.id].includes(r.id),
    );
    expect(rows.map((r) => r.outdated)).toEqual([true]);

    const third = await asked("auto_confirm_max_millimes", 400_000);
    const twice = await Promise.all([
      approve(third.id as string, mgmt),
      approve(third.id as string, mgmt2),
    ]);
    expect(twice.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(refusal(twice.find((r) => r.status === 409)!)).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:notPending"],
    ]);
  });

  it("DR34: a request overtaken by another approved change stays outdated when the value comes back", async () => {
    const start = (await column("proof_distance_alert_m")) as number;
    const old = await asked("proof_distance_alert_m", start + 50);
    await approved("proof_distance_alert_m", start + 10);
    await approved("proof_distance_alert_m", start);
    const row = (await listed("&setting=proof_distance_alert_m&status=pending")).find(
      (r) => r.id === old.id,
    );
    expect(row).toMatchObject({ outdated: true, value_before: start });
    expect(refusal(await approve(old.id as string))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:outdated"],
    ]);
    expect(await column("proof_distance_alert_m")).toBe(start);
  });

  it("DR34 R202: a key replays the request and the approval; other content is refused", async () => {
    const key = randomUUID();
    const body = { setting: "driver_presence_seconds", value: 400 };
    const first = await call("POST", "/v1/setting-changes", { who: admin, body, key });
    const before = await counts();
    const again = await call("POST", "/v1/setting-changes", { who: admin, body, key });
    expect([again.status, again.body]).toEqual([201, first.body]);
    const reused = await call("POST", "/v1/setting-changes", {
      who: admin,
      body: { ...body, value: 500 },
      key,
    });
    expect([reused.status, reused.body.error.code]).toEqual([409, "KEY_REUSED"]);
    expect(await counts()).toEqual(before);
    const approvalKey = randomUUID();
    const done = await approve(first.body.id as string, mgmt, approvalKey);
    const replay = await approve(first.body.id as string, mgmt, approvalKey);
    expect([replay.status, replay.body]).toEqual([200, done.body]);
  });

  it("DR34: the list is filtered and paged, newest first", async () => {
    const a = await asked("mission_refusals_alert", 7);
    const b = await asked("mission_refusals_alert", 8);
    const page = (await call("GET", "/v1/setting-changes?setting=mission_refusals_alert&limit=1", {
      who: mgmt,
    })) as { body: Json };
    expect(page.body.items.map((r: Json) => r.id)).toEqual([b.id]);
    const next = await call(
      "GET",
      `/v1/setting-changes?setting=mission_refusals_alert&limit=1&cursor=${page.body.next_cursor}`,
      { who: mgmt },
    );
    expect(next.body.items.map((r: Json) => r.id)).toEqual([a.id]);
    for (const r of await listed("&status=approved")) expect(r.status).toBe("approved");
    expect(refusal(await call("GET", "/v1/setting-changes?cursor=nope", { who: mgmt }))).toEqual([
      400,
      "VALIDATION_FAILED",
      ["cursor:invalid"],
    ]);
  });
});

describe("DR34 R211: the credit ceiling of one contract", () => {
  it("DR34: the approved ceiling changes account_credit_check and keeps the contract's terms and its price grid", async () => {
    const c = await contract(10_000);
    const grid = await call("POST", "/v1/price-lists", {
      who: ops,
      body: {
        contract_id: c.id,
        effective_on: "2099-01-01",
        prices: [
          { service: "standard", zone_id: null, base_millimes: 7000, packaging_millimes: null },
        ],
      },
    });
    expect(grid.status, JSON.stringify(grid.body)).toBe(201);
    expect(
      (await call("POST", `/v1/price-lists/${grid.body.id}/approve`, { who: mgmt })).status,
    ).toBe(200);
    const check = async () =>
      (
        await asApp(
          testDb,
          { user: ops.id, role: "operations" },
          "select core.account_credit_check($1::uuid, 20000, now()) as r",
          [c.company],
        )
      )[0]!.r as string | null;
    const terms = async () =>
      one(
        `select to_jsonb(k) - 'credit_limit_millimes' as k, core.price_scope_current(k.id, '2099-06-01') as grid
           from core.contracts k where k.id = $1`,
        [c.id],
      );
    const before = await terms();
    expect(before.grid).toBe(grid.body.id);
    expect(await check()).toBe("creditLimitExceeded");
    const made = await asked("credit_limit_millimes", 30_000, { contract_id: c.id });
    expect(made).toMatchObject({
      unit: "millimes",
      contract_id: c.id,
      company_id: c.company,
      company_name: "Boutique Test Plafond",
      value_before: 10_000,
      value_after: 30_000,
    });
    expect((await approve(made.id as string)).status).toBe(200);
    expect(await check()).toBeNull();
    expect(await limitOf(c.id)).toBe(30_000);
    expect(await terms()).toEqual(before);
    expect((await listed(`&contract_id=${c.id}`)).map((r) => r.id)).toEqual([made.id]);
  });

  it("DR34: a draft or ended contract is notApproved, and a request left behind is outdated", async () => {
    const draft = await contract(1000, false);
    expect(refusal(await ask("credit_limit_millimes", 5, { contract_id: draft.id }))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:notApproved"],
    ]);
    const c = await contract(1000);
    const waiting = await asked("credit_limit_millimes", 2000, { contract_id: c.id });
    await q("update core.contracts set status = 'ended', ended_at = now() where id = $1", [c.id]);
    expect((await listed(`&contract_id=${c.id}`))[0]).toMatchObject({ outdated: true });
    const before = await counts();
    expect(refusal(await approve(waiting.id as string))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:notApproved"],
    ]);
    expect(await counts()).toEqual(before);
    expect(await limitOf(c.id)).toBe(1000);
  });
});

describe("DR34 R304 R701: the approved cash values are the ones the driver is held to", () => {
  it("DR34: a warn percent change changes the state, and a lower ceiling blocks a driver holding cash", async () => {
    const driver = await account(testDb, "driver");
    const priv = await individual(testDb);
    const o = await seedOrder(testDb, merchants, priv, { segment: "b2b", total: 400_000 });
    const mission = await seedMission(testDb, o.id, driver);
    const at = new Date().toISOString();
    await asApp(
      testDb,
      { user: driver, role: "driver" },
      "select gestion.record_cash_collection($1::uuid, $2::timestamptz, null)",
      [mission, at],
    );
    const state = async () =>
      (await one("select gestion.cash_ceiling_json($1::uuid, 'b2b') as j", [driver])).j as Json;
    const blocked = async () =>
      (
        await asApp(
          testDb,
          { user: ops.id, role: "operations" },
          "select gestion.cash_blocked($1::uuid, $2::timestamptz) as b",
          [driver, at],
        )
      )[0]!.b as string | null;
    expect(await state()).toMatchObject({ held_millimes: 400_000, state: "ok" });
    await approved("cash_warn_percent", 40);
    expect(await state()).toMatchObject({ state: "warn" });
    expect(await blocked()).toBeNull();
    await approved("cash_ceiling_b2b_millimes", 400_000);
    expect(await state()).toMatchObject({ ceiling_millimes: 400_000, state: "reached" });
    expect(await blocked()).toBe("cashCeiling");
  });
});

describe("DR34 R805: the audit log and the tables", () => {
  it("DR34 R805: the request and the approval are written with the value before and after", async () => {
    const c = await contract(111);
    const made = await asked("credit_limit_millimes", 222, { contract_id: c.id });
    expect((await approve(made.id as string)).status).toBe(200);
    const details = {
      setting: "credit_limit_millimes",
      contract_id: c.id,
      company_id: c.company,
      before: 111,
      after: 222,
    };
    expect(
      (
        await q(
          "select action, actor_id, actor_role, details from gestion.audit_events where entity = 'setting' and entity_id = $1 order by at",
          [made.id],
        )
      ).rows,
    ).toEqual([
      { action: "settingChangeRequested", actor_id: admin.id, actor_role: "admin", details },
      { action: "settingChangeApproved", actor_id: mgmt.id, actor_role: "management", details },
    ]);
  });

  it("DR34 CC3: the app writes neither the changes nor a contract's ceiling, the guards stop the owner, and only management and admin read", async () => {
    const c = await contract(500);
    const pending = await asked("credit_limit_millimes", 600, { contract_id: c.id });
    for (const role of ["admin", "management"]) {
      const who = { userId: admin.id, accountId: admin.id, role: role as "admin" };
      for (const statement of [
        sql`update gestion.setting_changes set status = 'approved'`,
        sql`delete from gestion.setting_changes`,
        sql`insert into gestion.setting_changes (setting, value_after, requested_by) values ('cash_warn_percent', 1, ${admin.id})`,
        sql`update core.contracts set credit_limit_millimes = 1`,
        sql`update core.pricing_settings set cash_warn_percent = 1`,
      ])
        await expectDbError(
          appDb.withActor(who, (tx) => tx.execute(statement)),
          /permission denied/,
        );
    }
    const seen = async (role: string) =>
      (
        await asApp(
          testDb,
          { user: ops.id, role },
          "select count(*)::int as n from gestion.setting_changes",
        )
      )[0]!.n as number;
    expect(await seen("management")).toBeGreaterThan(0);
    expect(await seen("operations")).toBe(0);
    await expectDbError(q("delete from gestion.setting_changes"), /never deleted/);
    await expectDbError(q("truncate gestion.setting_changes"), /never deleted/);
    await expectDbError(
      q("update gestion.setting_changes set value_after = 9 where id = $1", [pending.id]),
      /only goes from pending to approved/,
    );
    await expectDbError(
      q(
        "update gestion.setting_changes set status = 'approved', approved_by = requested_by, approved_at = now() where id = $1",
        [pending.id],
      ),
      /setting_changes_other_approver/,
    );
    await expectDbError(
      q(
        `insert into gestion.setting_changes (setting, value_after, status, requested_by, approved_by, approved_at)
         values ('cash_warn_percent', 1, 'approved', $1, $2, now())`,
        [admin.id, mgmt.id],
      ),
      /born pending/,
    );
    await expectDbError(
      q("update core.contracts set credit_limit_millimes = 9 where id = $1", [c.id]),
      /terms of a contract never change/,
    );
    // The writer itself changes the ceiling alone, never with another field.
    await expectDbError(
      q(`do $$ begin
           perform set_config('role', 'fastgo_invoice_writer', true);
           update core.contracts set credit_limit_millimes = 9, approved_at = now() where id = '${c.id}';
         end $$`),
      /terms of a contract never change/,
    );
    expect(await limitOf(c.id)).toBe(500);
  });
});

// Last: it approves changes of the promise, at instants of its own.
describe("DR34 SUI-01: the delivery promise", () => {
  const T = Date.UTC(2026, 11, 10, 10, 0); // 11:00 Tunis: the instant both changes take effect
  const HOUR = 3_600_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const pickedUp = async (service: "express" | "standard", at: number) => {
    const priv = await individual(testDb);
    const o = await seedOrder(testDb, merchants, priv, { segment: "b2c" });
    await q(
      `update core.orders set service = $2, status = 'picked_up', sender_name = 'Expediteur Test', sender_phone = '+21620000077',
              pickup_slot_start = $3::timestamptz, pickup_slot_end = $3::timestamptz + interval '2 hours' where id = $1`,
      [o.id, service, iso(at - 2 * HOUR)],
    );
    await q(
      `insert into core.status_events (order_id, subject_type, subject_id, to_status, occurred_at)
       values ($1, 'order', $1, 'picked_up', $2)`,
      [o.id, iso(at)],
    );
    return o;
  };

  it("DR34 SUI-01: an order picked up before the change keeps its eta_at, one after gets the new one, and the dashboard agrees with the order list", async () => {
    const orders = {
      expressBefore: await pickedUp("express", T - HOUR),
      expressAfter: await pickedUp("express", T + HOUR),
      standardBefore: await pickedUp("standard", T - HOUR),
      standardAfter: await pickedUp("standard", T + HOUR),
    };
    // The list cannot answer for an order with no pickup window (the cash test's seed has none).
    await q(
      `update core.orders set sender_name = 'Expediteur Test', sender_phone = '+21620000077', pickup_slot_start = created_at,
              pickup_slot_end = created_at + interval '2 hours' where pickup_slot_start is null`,
    );
    const etas = async () => {
      const res = await call("GET", "/v1/orders?limit=100", { who: ops });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const items = res.body.items as Json[];
      return Object.fromEntries(
        Object.entries(orders).map(([name, o]) => [
          name,
          items.find((i) => i.id === o.id)!.eta_at as string,
        ]),
      );
    };
    const before = await etas();
    expect(before).toEqual({
      expressBefore: iso(T + 11 * HOUR),
      expressAfter: iso(T + 13 * HOUR),
      standardBefore: "2026-12-10T23:00:00.000Z",
      standardAfter: "2026-12-10T23:00:00.000Z",
    });
    clock = T;
    await approved("promise_express_hours", 48);
    await approved("promise_standard_days", 3);
    const after = await etas();
    expect(after).toEqual({
      expressBefore: before.expressBefore,
      expressAfter: iso(T + 49 * HOUR),
      standardBefore: before.standardBefore,
      standardAfter: "2026-12-12T23:00:00.000Z",
    });
    // public tracking reads the same rule, as its own role
    for (const [name, o] of Object.entries(orders)) {
      const [r] = await asApp(testDb, null, "select core.tracking($1, 'fr') as t", [o.tracking]);
      expect((r!.t as Json).eta_at, name).toBe(after[name]);
    }
    const dashboard = async () =>
      (await call("GET", "/v1/dashboard", { who: ops })).body as {
        counts: { late: number };
        at_risk: Json[];
      };
    const agrees = async (at: number, late: (keyof typeof orders)[]) => {
      clock = at;
      const body = await dashboard();
      expect(body.counts.late).toBe(late.length);
      expect(body.at_risk.map((r) => [r.order_id, r.eta_at]).sort()).toEqual(
        late.map((name) => [orders[name].id, after[name]]).sort(),
      );
    };
    await agrees(T + 20 * HOUR, ["expressBefore", "standardBefore"]);
    await agrees(T + 80 * HOUR, [
      "expressBefore",
      "expressAfter",
      "standardBefore",
      "standardAfter",
    ]);

    // A second change: the orders in between keep the value of the first.
    clock = T + 2 * HOUR;
    await approved("promise_express_hours", 6);
    clock = null;
    expect(await etas()).toEqual(after);
  });
});

describe("FE-02 FE-03: cut-off times, parcel limits and forbidden objects", () => {
  const list = { fr: "Armes", ar: "أسلحة", en: "Weapons" };
  const other = { ...list, en: "Weapons and drugs" };
  const askTexts = (texts: unknown, over: Json = {}) =>
    ask("forbidden_objects", null, { texts, ...over });
  const askedTexts = async (texts: unknown) => {
    const res = await askTexts(texts);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
  };
  const inForce = async () =>
    (await one("select forbidden_objects as v from core.pricing_settings")).v as unknown;
  const catalog = async () => (await call("GET", "/v1/services")).body;

  it("FE-02 FE-03: all null at first, then approved values are what GET /v1/services shows", async () => {
    let c = await catalog();
    expect(c.forbidden_objects).toBeNull();
    expect(c.parcel_types[1]).toEqual({ code: "small", max_weight_g: null, max_side_cm: null });
    expect(await setting("forbidden_objects")).toMatchObject({
      unit: "texts",
      value: null,
      texts: null,
      nullable: true,
    });
    await approved("cutoff_express_time", 545);
    await approved("parcel_small_max_weight_g", 5000);
    await approved("parcel_small_max_side_cm", 60);
    c = await catalog();
    expect(c.offers.find((o: Json) => o.code === "express").cutoff_time).toBe("09:05");
    expect(c.offers.find((o: Json) => o.code === "standard").cutoff_time).toBeNull();
    expect(c.parcel_types[1]).toEqual({ code: "small", max_weight_g: 5000, max_side_cm: 60 });
  });

  it("FE-03: a quote above the type's limit is 422 tooHeavy, at it accepted, another type and an empty limit not refused", async () => {
    const zones = (await catalog()).zones as Json[];
    const address = { text: "1 Rue de Test", zone_id: zones[0]!.id as string };
    const quote = (parcel_type: string, weight_g: number) =>
      call("POST", "/v1/quotes", {
        body: {
          service: "standard",
          parcel_type,
          parcels: [{ weight_g }],
          departure: address,
          arrival: address,
        },
      });
    expect((await quote("small", 5000)).status).toBe(201);
    expect(refusal(await quote("small", 5001))).toEqual([
      422,
      "RULE_REFUSED",
      ["parcels.0.weight_g:tooHeavy"],
    ]);
    expect((await quote("medium", 5001)).status).toBe(201);
    await approved("parcel_small_max_weight_g", null);
    expect((await quote("small", 5001)).status).toBe(201);
  });

  it("FE-03: a weight limit goes by 100 g, from 100 g, as the order forms take it", async () => {
    for (const value of [50, 250, 1001])
      expect(
        refusal(
          await call("POST", "/v1/setting-changes", {
            who: admin,
            body: { setting: "parcel_document_max_weight_g", value },
          }),
        ),
      ).toEqual([400, "VALIDATION_FAILED", ["value:invalid"]]);
  });

  it("FE-03: the list is asked, approved by another person, outdated, unchanged and taken away", async () => {
    const first = await askedTexts(list);
    expect(first).toMatchObject({
      unit: "texts",
      value_before: null,
      value_after: null,
      texts_before: null,
      texts_after: list,
      status: "pending",
      outdated: false,
    });
    const second = await askedTexts(other);
    expect(refusal(await approve(first.id as string, admin))[0]).toBe(403);
    const done = await approve(first.id as string);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(await inForce()).toEqual(list);
    expect((await catalog()).forbidden_objects).toEqual(list);
    expect((await setting("forbidden_objects")).texts).toEqual(list);
    const pending = await listed("&setting=forbidden_objects&status=pending");
    expect(pending).toMatchObject([{ id: second.id, outdated: true }]);
    expect(refusal(await approve(second.id as string))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:outdated"],
    ]);
    // The same text in another key order is the text in force.
    expect(refusal(await askTexts({ en: list.en, ar: list.ar, fr: list.fr }))).toEqual([
      422,
      "RULE_REFUSED",
      ["value:unchanged"],
    ]);
    const away = await askedTexts(null);
    expect(away).toMatchObject({ texts_before: list, texts_after: null, outdated: false });
    expect((await approve(away.id as string)).status).toBe(200);
    expect(await inForce()).toBeNull();
    expect(refusal(await askTexts(null))).toEqual([422, "RULE_REFUSED", ["value:unchanged"]]);
    const details = (
      await q(
        "select details from gestion.audit_events where entity = 'setting' and entity_id = $1 order by at",
        [away.id],
      )
    ).rows.map((r: Json) => [r.details.before, r.details.after]);
    expect(details).toEqual([
      [list, null],
      [list, null],
    ]);
  });

  it("FE-03: the person who asked cannot approve", async () => {
    const author = await person("admin");
    const made = await call("POST", "/v1/setting-changes", {
      who: author,
      body: { setting: "forbidden_objects", value: null, texts: list },
    });
    await q("update core.accounts set role = 'management' where id = $1", [author.id]);
    const { v } = await one(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [author.id],
    );
    const cookie = await new SessionStore(redis).create(author.id, true, v as string, undefined);
    expect(
      refusal(await approve(made.body.id as string, { ...author, role: "management", cookie })),
    ).toEqual([403, "SAME_ACTOR", ["status:requestedBySelf"]]);
    expect(await inForce()).toBeNull();
  });

  it("FE-03: bad bodies are 400 and write nothing, and the column holds three texts or null", async () => {
    const before = await counts();
    const fields = async (body: Json) =>
      refusal(await call("POST", "/v1/setting-changes", { who: admin, body }));
    const bad = (names: string[]) => [400, "VALIDATION_FAILED", names];
    expect(await fields({ setting: "forbidden_objects", value: null })).toEqual(
      bad(["texts:required"]),
    );
    expect(await fields({ setting: "forbidden_objects", value: 1, texts: list })).toEqual(
      bad(["value:invalid"]),
    );
    expect(await fields({ setting: "cash_warn_percent", value: 50, texts: list })).toEqual(
      bad(["texts:invalid"]),
    );
    expect(
      await fields({ setting: "forbidden_objects", value: null, texts: { ...list, ar: "a\0" } }),
    ).toEqual(bad(["texts:invalid"]));
    for (const texts of [
      { fr: "a", ar: "b" },
      { ...list, de: "x" },
      { ...list, fr: "   " },
      { ...list, fr: "x".repeat(1001) },
    ])
      expect((await askTexts(texts)).status, JSON.stringify(texts).slice(0, 60)).toBe(400);
    expect(await counts()).toEqual(before);
    for (const wrong of [
      "null",
      "1",
      '"a"',
      "[]",
      "{}",
      '{"fr":"a","ar":"b"}',
      '{"fr":"a","ar":"b","en":null}',
      '{"fr":"a","ar":"b","en":1}',
      '{"fr":"a","ar":"b","en":" "}',
      '{"fr":"a","ar":"b","en":"c","de":"d"}',
    ])
      await expectDbError(
        q("update core.pricing_settings set forbidden_objects = $1::jsonb", [wrong]),
        /pricing_settings_forbidden_objects/,
      );
  });
});

describe("FE-12: the head office, an address and a point", () => {
  // Fake data.
  const address = {
    fr: "12 rue de l'Essai, Tunis",
    ar: "12 نهج التجربة، تونس",
    en: "12 Test Street, Tunis",
  };
  const point = { lat: 36.8065, lng: 10.1815 };
  const moved = { lat: 36.81, lng: 10.19 };
  const askOffice = (texts: unknown, at: unknown, over: Json = {}) =>
    ask("head_office", null, { texts, point: at, ...over });
  const askedOffice = async (texts: unknown, at: unknown) => {
    const res = await askOffice(texts, at);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
  };
  const inForce = async () =>
    (await one("select head_office as v from core.pricing_settings")).v as unknown;
  const shown = async () => {
    const res = await call("GET", "/v1/head-office");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.head_office as unknown;
  };

  it("FE-12: null at first, asked, approved by another person, read by anyone, changed and taken away", async () => {
    expect(await shown()).toBeNull();
    expect(await setting("head_office")).toMatchObject({
      unit: "place",
      value: null,
      texts: null,
      point: null,
      nullable: true,
      minimum: 1,
      maximum: 300,
    });
    const first = await askedOffice(address, point);
    expect(first).toMatchObject({
      unit: "place",
      value_before: null,
      value_after: null,
      texts_before: null,
      texts_after: address,
      point_before: null,
      point_after: point,
      status: "pending",
      outdated: false,
    });
    expect(await shown()).toBeNull();
    expect(refusal(await approve(first.id as string, admin))[0]).toBe(403);
    const done = await approve(first.id as string);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(await shown()).toEqual({ address, point });
    expect(await inForce()).toEqual({ ...address, ...point });
    expect(await setting("head_office")).toMatchObject({ texts: address, point });
    // The same address and point again, in another key order.
    expect(
      refusal(await askOffice({ en: address.en, ar: address.ar, fr: address.fr }, point)),
    ).toEqual([422, "RULE_REFUSED", ["value:unchanged"]]);
    // The point alone is a change, and a second request for the same value becomes outdated.
    const next = await askedOffice(address, moved);
    const other = await askedOffice(address, { lat: 36.82, lng: 10.2 });
    expect(next).toMatchObject({ texts_before: address, point_before: point, point_after: moved });
    expect((await approve(next.id as string)).status).toBe(200);
    expect(await shown()).toEqual({ address, point: moved });
    expect(await listed("&setting=head_office&status=pending")).toMatchObject([
      { id: other.id, outdated: true },
    ]);
    expect(refusal(await approve(other.id as string))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:outdated"],
    ]);
    const refused = await call("POST", `/v1/setting-changes/${other.id}/refuse`, { who: mgmt });
    expect(refused.body).toMatchObject({
      status: "refused",
      point_after: { lat: 36.82, lng: 10.2 },
    });
    const away = await askedOffice(null, null);
    expect(away).toMatchObject({
      texts_before: address,
      texts_after: null,
      point_before: moved,
      point_after: null,
    });
    expect((await approve(away.id as string)).status).toBe(200);
    expect(await inForce()).toBeNull();
    expect(await shown()).toBeNull();
    const details = (
      await q(
        "select details from gestion.audit_events where entity = 'setting' and entity_id = $1 order by at",
        [away.id],
      )
    ).rows.map((r: Json) => [r.details.before, r.details.after]);
    const before = { ...address, ...moved };
    expect(details).toEqual([
      [before, null],
      [before, null],
    ]);
  });

  it("FE-12: a withdrawn request keeps both in the audit line", async () => {
    const made = await askedOffice(address, point);
    const res = await call("POST", `/v1/setting-changes/${made.id}/withdraw`, { who: admin });
    expect(res.body).toMatchObject({
      status: "withdrawn",
      texts_after: address,
      point_after: point,
    });
    const last = await one(
      "select details from gestion.audit_events where entity_id = $1 and action = 'settingChangeWithdrawn'",
      [made.id],
    );
    expect([last.details.before, last.details.after]).toEqual([null, { ...address, ...point }]);
  });

  it("FE-12: bad bodies are 400 and write nothing", async () => {
    const before = await counts();
    const fields = async (body: Json) =>
      refusal(await call("POST", "/v1/setting-changes", { who: admin, body }));
    const bad = (names: string[]) => [400, "VALIDATION_FAILED", names];
    const body = { setting: "head_office", value: null, texts: address, point };
    expect(await fields({ setting: "head_office", value: null })).toEqual(bad(["texts:required"]));
    expect(await fields({ ...body, point: undefined })).toEqual(bad(["point:required"]));
    expect(await fields({ ...body, point: null })).toEqual(bad(["point:required"]));
    expect(await fields({ ...body, texts: null })).toEqual(bad(["point:invalid"]));
    expect(await fields({ ...body, value: 1 })).toEqual(bad(["value:invalid"]));
    for (const fr of ["x".repeat(301), "a\nb", "a\u0000", "a\u007f"])
      expect(await fields({ ...body, texts: { ...address, fr } }), JSON.stringify(fr)).toEqual(
        bad(["texts:invalid"]),
      );
    for (const wrong of [{ lat: 91, lng: 0 }, { lat: 0, lng: 181 }, { lat: 1 }])
      expect((await askOffice(address, wrong)).status, JSON.stringify(wrong)).toBe(400);
    expect((await askOffice({ ...address, ar: "  " }, point)).status).toBe(400);
    expect(await fields({ setting: "cash_warn_percent", value: 50, point })).toEqual(
      bad(["point:invalid"]),
    );
    expect(
      await fields({ setting: "forbidden_objects", value: null, texts: address, point }),
    ).toEqual(bad(["point:invalid"]));
    expect(await counts()).toEqual(before);
  });

  it("FE-12: the definer and the column refuse what the API would (last line)", async () => {
    const stored = { ...address, ...point };
    for (const wrong of [
      "null",
      '"a"',
      JSON.stringify(address),
      JSON.stringify({ ...stored, de: "x" }),
      JSON.stringify({ ...stored, fr: "   " }),
      JSON.stringify({ ...stored, fr: "x".repeat(301) }),
      JSON.stringify({ ...stored, fr: "a\tb" }),
      JSON.stringify({ ...stored, lat: "36" }),
      JSON.stringify({ ...stored, lat: 91 }),
      JSON.stringify({ ...stored, lng: -181 }),
      JSON.stringify({ ...stored, lng: null }),
    ]) {
      await expectDbError(
        q("update core.pricing_settings set head_office = $1::jsonb", [wrong]),
        /pricing_settings_head_office/,
      );
      await expectDbError(
        asApp(
          testDb,
          { user: admin.id, role: "admin" },
          "select gestion.request_setting_change('head_office', null, null, $1::jsonb, now())",
          [wrong],
        ),
        /head office/,
      );
    }
  });
});

describe("R803 GH-239: the claims a customer may open in a rolling hour", () => {
  it("is 20 at first, and an approved lower value refuses the next claim with 429", async () => {
    expect(await setting("claims_per_hour")).toMatchObject({
      value: 20,
      unit: "count",
      nullable: false,
      minimum: 1,
      maximum: 1000,
    });
    const owner = await individual(testDb);
    const { v } = await one(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [owner.owner],
    );
    const cookie = await new SessionStore(redis).create(owner.owner, false, v as string);
    const customer = { id: owner.owner, cookie, role: "individual" };
    const { tracking } = await seedOrder(testDb, merchants, owner, { segment: "b2c" });
    const claim = () =>
      call("POST", "/v1/tickets", {
        who: customer,
        body: { order_code: tracking, category: "other", message: "Question sur ma commande." },
      });
    await approved("claims_per_hour", 1);
    expect((await claim()).status).toBe(201);
    expect(refusal(await claim()).slice(0, 2)).toEqual([429, "TOO_MANY_ATTEMPTS"]);
    // the value in force is read at each claim: no restart
    await approved("claims_per_hour", 2);
    expect((await claim()).status).toBe(201);
  });
});
