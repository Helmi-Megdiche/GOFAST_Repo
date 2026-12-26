/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import addFormatsModule from "ajv-formats";
import { Ajv2020 } from "ajv/dist/2020.js";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { fleetOptions } from "../fleet/wiring.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { account } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// GES-10: the supplier purchases, over HTTP on a real database. The API has its own clock. All data is fake.

const ORIGIN = "https://gofast.example";
/** 00:30 on 11 March 2030 in Tunis, still 10 March in UTC: every "day" below is the Tunis one. */
const NOW = Date.parse("2030-03-10T23:30:00Z");
/** The Tunis day `n` days from the one of NOW. */
const day = (n: number) =>
  new Date(Date.parse("2030-03-11T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);
const TODAY = day(0);
const NOW_ISO = new Date(NOW).toISOString();

type Json = Record<string, any>;
type Res = { statusCode: number; body: string; json: () => any };
type Role =
  | "logistics"
  | "admin"
  | "operations"
  | "management"
  | "accountant"
  | "agent"
  | "customer_service"
  | "cashier"
  | "hr"
  | "driver"
  | "individual";
type Who = { id: string; role: Role; cookie: string };

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let db: Db;
let app: NestFastifyApplication;
let clock = new Date(NOW);
const people = {} as Record<Role, Who>;

const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0] as Json;
const count = async (from: string, values: unknown[] = []) =>
  (await one(`select count(*)::int as n from ${from}`, values)).n as number;

let ipSeq = 0;
const call = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  who?: Who,
  payload?: object,
  key: string = randomUUID(),
) =>
  app.inject({
    method,
    url,
    remoteAddress: `10.151.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`,
    payload,
    headers: {
      origin: ORIGIN,
      ...(who ? { cookie: `session=${who.cookie}` } : {}),
      ...(method === "POST" ? { "idempotency-key": key } : {}),
    },
  }) as unknown as Promise<Res>;

const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
(addFormatsModule as unknown as (a: Ajv2020) => void)(ajv);
const deref = (node: Json): Json =>
  typeof node.$ref === "string"
    ? deref(
        (node.$ref as string)
          .split("/")
          .slice(1)
          .reduce((n: Json, k: string) => n[k], spec),
      )
    : node;
/** The answer against the contract's schema for that status (RV-12). */
function contract(path: string, method: string, res: Res): void {
  const schema = deref(spec.paths[path][method].responses[String(res.statusCode)]).content[
    "application/json"
  ].schema;
  const validate = ajv.compile({ ...schema, components: spec.components });
  expect(validate(res.json()) ? true : `${JSON.stringify(validate.errors)} ${res.body}`).toBe(true);
}
const ok = async (
  method: "GET" | "POST" | "PATCH",
  path: string,
  url: string,
  payload?: object,
  who = people.logistics,
): Promise<any> => {
  const res = await call(method, url, who, payload);
  expect(res.statusCode, res.body).toBe(method === "POST" ? 201 : 200);
  contract(path, method.toLowerCase(), res);
  return res.json();
};
const errorOf = (r: Res) => [r.statusCode, r.json().error?.code, r.json().error?.fields];
const rule = (name: string, reason: string) => [422, "RULE_REFUSED", [{ name, reason }]];
const conflict = (name: string, reason: string) => [409, "STATE_CONFLICT", [{ name, reason }]];
const invalid = (name: string, reason: string) => [400, "VALIDATION_FAILED", [{ name, reason }]];

const audits = async (id: string) =>
  (
    await q(
      "select action, actor_role, details from gestion.audit_events where entity_id = $1 order by at",
      [id],
    )
  ).rows as Json[];

const closeThrough = (month: string) =>
  q(
    `insert into gestion.accounting_closings (month, closed_by, closed_at, open_cash_sessions, undecided_counts, ttn_pending)
     values ($1, $2, now(), 0, 0, 0)`,
    [month, people.accountant.id],
  );
/** Every month open again: the guard of 0143 keeps the closings, so the triggers are off for the throw-away rows. */
const reopenAll = async () => {
  for (const table of ["accounting_closing_balances", "accounting_closings"]) {
    await q(`alter table gestion.${table} disable trigger user`);
    await q(`delete from gestion.${table}`);
    await q(`alter table gestion.${table} enable trigger user`);
  }
};

const wipe = async () => {
  await q("delete from gestion.supplier_purchase_expenses");
  await q("delete from gestion.supplier_purchases");
  await q("delete from gestion.fleet_expenses");
};

async function signIn(role: Role): Promise<Who> {
  const id = await account(testDb, role);
  const { v } = await one(
    "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
    [id],
  );
  const staff = role !== "individual";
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
  return {
    id,
    role,
    cookie: await new SessionStore(redis).create(id, staff, v as string, driver),
  };
}

const ROLES: Role[] = [
  "logistics",
  "admin",
  "operations",
  "management",
  "accountant",
  "agent",
  "customer_service",
  "cashier",
  "hr",
  "driver",
  "individual",
];

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  db = new Db(testDb.url("fastgo_app"), 8);
  const now = () => clock;
  const deps = { db, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 7) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, fleetOptions({ db, now }));
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(db),
    },
  );
  for (const role of ROLES) people[role] = await signIn(role);
}, 240_000);
afterAll(async () => {
  await app?.close();
  redis?.disconnect();
  await db?.close().catch(() => undefined);
  await stopRedis?.();
  await testDb?.stop();
});
beforeEach(async () => {
  clock = new Date(NOW);
  await reopenAll();
  await wipe();
});
afterAll(reopenAll);

const purchaseBody = (body: Json) => ({
  supplier: "Garage Test",
  bought_on: TODAY,
  amount_millimes: 100_000,
  ...body,
});
const post = (body: Json = {}, who = people.accountant, key?: string) =>
  call("POST", "/v1/supplier-purchases", who, purchaseBody(body), key);
const purchase = async (body: Json = {}): Promise<Json> => {
  const res = await post(body);
  expect(res.statusCode, res.body).toBe(201);
  contract("/v1/supplier-purchases", "post", res);
  return res.json();
};
const patch = (id: string, body: Json, who = people.accountant) =>
  call("PATCH", `/v1/supplier-purchases/${id}`, who, body);
const patched = async (id: string, body: Json): Promise<Json> =>
  ok(
    "PATCH",
    "/v1/supplier-purchases/{id}",
    `/v1/supplier-purchases/${id}`,
    body,
    people.accountant,
  );
const del = (id: string, who = people.accountant) =>
  call("DELETE", `/v1/supplier-purchases/${id}`, who);
const get = async (id: string): Promise<Json> =>
  ok(
    "GET",
    "/v1/supplier-purchases/{id}",
    `/v1/supplier-purchases/${id}`,
    undefined,
    people.accountant,
  );
const list = async (query = ""): Promise<Json> =>
  ok(
    "GET",
    "/v1/supplier-purchases",
    `/v1/supplier-purchases${query}`,
    undefined,
    people.accountant,
  );

const expense = async (body: Json = {}): Promise<Json> => {
  const res = await call("POST", "/v1/fleet-expenses", people.logistics, {
    category: "other",
    amount_millimes: 30_000,
    spent_on: TODAY,
    payment_method: "cash",
    ...body,
  });
  expect(res.statusCode, res.body).toBe(201);
  contract("/v1/fleet-expenses", "post", res);
  return res.json();
};
const getExpense = async (id: string): Promise<Json> =>
  ok("GET", "/v1/fleet-expenses/{id}", `/v1/fleet-expenses/${id}`);
const insertExpense = async (spentOn: string) =>
  (
    await one(
      `insert into gestion.fleet_expenses (category, amount_millimes, spent_on, payment_method, created_by, created_at)
       values ('other', 1, $1, 'cash', $2, now()) returning id`,
      [spentOn, people.logistics.id],
    )
  ).id as string;
const idsOf = (body: Json): string[] => (body.expenses as Json[]).map((e) => e.id as string);

/** Purchases, links and audit lines: equal before and after a refused call. */
const stored = async () =>
  JSON.stringify([
    (await q("select * from gestion.supplier_purchases order by id")).rows,
    (await q("select * from gestion.supplier_purchase_expenses order by expense_id")).rows,
    await count("gestion.audit_events where entity = 'supplierPurchase'"),
  ]);
const refused = async (run: () => Promise<Res>, expected: unknown[]) => {
  const before = await stored();
  expect(errorOf(await run())).toEqual(expected);
  expect(await stored()).toBe(before);
};

/**
 * Holds `writes` in an open transaction, starts the call, waits until the database has it blocked on them, then commits: the call's checks
 * ran before it could see them.
 */
async function crossing(writes: () => Promise<unknown>, run: () => Promise<Res>): Promise<Res> {
  await q("begin");
  try {
    await writes();
    const pending = run();
    let answered = false;
    void pending.then(() => (answered = true));
    while (!answered && (await count("pg_locks where not granted")) === 0)
      await new Promise((r) => setTimeout(r, 20));
    await q("commit");
    return await pending;
  } catch (error) {
    await q("rollback");
    throw error;
  }
}
const insertPurchase = async (supplier: string, reference: string | null) =>
  (
    await one(
      `insert into gestion.supplier_purchases (supplier, reference, bought_on, amount_millimes, created_by, created_at)
       values ($1, $2, '2030-03-01', 1, $3, now()) returning id`,
      [supplier, reference, people.accountant.id],
    )
  ).id as string;

describe("GES-10 supplier purchases", () => {
  it("GES-10: a purchase gives its files, oldest first, the removed ones left out, to the list too", async () => {
    const made = await purchase();
    const insert = async (name: string, at: string, removed = false) =>
      (
        await one(
          `with f as (
             insert into core.files (storage_key, mime_type, size_bytes, sha256, scanned_at, file_name)
             values ('document/' || gen_random_uuid(), 'application/pdf', 1, repeat('a', 64), now(), $1) returning id)
           insert into core.documents (kind, purchase_id, file_id, created_by, created_at, removed_at, removed_by)
           select 'purchase_document', $2, f.id, $3, $4, case when $5 then now() end, case when $5 then $3::uuid end from f returning id`,
          [name, made.id, people.accountant.id, at, removed],
        )
      ).id as string;
    const late = await insert("b.pdf", "2030-03-02T00:00:00Z");
    const early = await insert("a.pdf", "2030-03-01T00:00:00Z");
    await insert("c.pdf", "2030-03-03T00:00:00Z", true);
    const expected = [
      { id: early, name: "a.pdf", content_type: "application/pdf" },
      { id: late, name: "b.pdf", content_type: "application/pdf" },
    ];
    expect((await get(made.id)).documents).toEqual(expected);
    expect((await list()).items[0].documents).toEqual(expected);
    await q("delete from core.documents where purchase_id = $1", [made.id]);
  });

  it("GES-10: recorded, read, corrected and removed; the log keeps amounts, days and expenses, never text", async () => {
    const [a, b] = [await expense({ spent_on: day(-3) }), await expense({ spent_on: day(-9) })];
    const made = await purchase({
      supplier: "  Secret Supplier ",
      reference: " SEC-REF-1 ",
      note: "secret note\r\nsecond",
      expense_ids: [a.id, b.id],
    });
    expect(made).toMatchObject({
      supplier: "Secret Supplier",
      reference: "SEC-REF-1",
      note: "secret note\nsecond",
      bought_on: TODAY,
      amount_millimes: 100_000,
      expenses_total_millimes: 60_000,
      documents: [],
      editable: true,
      entered_by: { id: people.accountant.id },
      entered_at: NOW_ISO,
    });
    // oldest day first
    expect(idsOf(made)).toEqual([b.id, a.id]);
    expect(await get(made.id)).toEqual(made);
    const changed = await patched(made.id, {
      amount_millimes: 90_000,
      reference: null,
      remove_expense_ids: [b.id],
    });
    expect([changed.amount_millimes, changed.reference, idsOf(changed)]).toEqual([
      90_000,
      null,
      [a.id],
    ]);
    const before = await stored();
    for (const body of [
      { amount_millimes: 90_000 },
      { supplier: "Secret Supplier", add_expense_ids: [a.id] },
      { reference: null, note: "secret note\nsecond", bought_on: TODAY },
    ])
      expect((await patch(made.id, body)).statusCode).toBe(200);
    expect(await stored()).toBe(before);

    expect((await del(made.id)).statusCode).toBe(204);
    const removed = await stored();
    expect((await del(made.id)).statusCode).toBe(204);
    expect(await stored()).toBe(removed);
    for (const res of [
      await call("GET", `/v1/supplier-purchases/${made.id}`, people.accountant),
      await patch(made.id, { amount_millimes: 1 }),
      await del(randomUUID()),
      await patch(randomUUID(), { amount_millimes: 1 }),
    ])
      expect(res.statusCode, res.body).toBe(404);

    const lines = await audits(made.id);
    expect(lines.map((l) => [l.action, l.actor_role])).toEqual([
      ["supplierPurchase.created", "accountant"],
      ["supplierPurchase.changed", "accountant"],
      ["supplierPurchase.removed", "accountant"],
    ]);
    const both = [a.id, b.id].sort();
    expect(lines[0]!.details.after).toEqual({
      amount_millimes: 100_000,
      bought_on: TODAY,
      expense_ids: both,
    });
    expect(lines[0]!.details.typed).toEqual(["note", "reference", "supplier"]);
    expect([lines[1]!.details.before, lines[1]!.details.after]).toEqual([
      { amount_millimes: 100_000, expense_ids: both },
      { amount_millimes: 90_000, expense_ids: [a.id] },
    ]);
    expect(lines[1]!.details.typed).toEqual(["reference"]);
    expect(lines[2]!.details.before).toEqual({
      amount_millimes: 90_000,
      bought_on: TODAY,
      expense_ids: [a.id],
    });
    expect(JSON.stringify(lines)).not.toMatch(/secret|SEC-REF/i);
  });

  it("GES-10: a POST sent again with its key answers the first and writes nothing", async () => {
    const key = randomUUID();
    const first = await post({}, people.accountant, key);
    const again = await post({}, people.accountant, key);
    expect([again.statusCode, again.json()]).toEqual([201, first.json()]);
    expect(await count("gestion.supplier_purchases")).toBe(1);
  });

  it("GES-10: newest day first; total and count are over every match, not the page, with every filter and a cursor", async () => {
    expect(await list()).toEqual({ items: [], next_cursor: null, total_millimes: 0, count: 0 });
    const old = await purchase({
      supplier: "Alpha_Pneus",
      bought_on: day(-10),
      amount_millimes: 1,
    });
    const mid = await purchase({
      supplier: "Beta 100%",
      reference: "AB-7",
      bought_on: day(-5),
      amount_millimes: 20,
    });
    const tie = [
      await purchase({ amount_millimes: 300 }),
      await purchase({ amount_millimes: 4000 }),
    ];
    const gone = await purchase({ amount_millimes: 50_000 });
    expect((await del(gone.id)).statusCode).toBe(204);
    const order = [
      ...tie
        .map((p) => p.id as string)
        .sort()
        .reverse(),
      mid.id,
      old.id,
    ];

    const all = await list();
    expect([all.count, all.total_millimes, all.next_cursor]).toEqual([4, 4321, null]);
    expect(all.items.map((p: Json) => p.id)).toEqual(order);
    const seen: string[] = [];
    let cursor = "";
    do {
      const page = await list(`?limit=1${cursor && `&cursor=${cursor}`}`);
      expect([page.count, page.total_millimes]).toEqual([4, 4321]);
      seen.push(...page.items.map((p: Json) => p.id as string));
      cursor = page.next_cursor ?? "";
    } while (cursor && seen.length < 10);
    expect(seen).toEqual(order);

    for (const [query, total, found] of [
      ["?q=alpha", 1, [old.id]],
      ["?q=ab-7", 20, [mid.id]],
      // no wildcard
      ["?q=_", 1, [old.id]],
      ["?q=%25", 20, [mid.id]],
      [`?from=${day(-5)}&to=${day(-5)}`, 20, [mid.id]],
      [`?to=${day(-6)}`, 1, [old.id]],
      [`?from=${day(-4)}`, 4300, order.slice(0, 2)],
      ["?q=nothing", 0, []],
    ] as const) {
      const res = await list(query);
      expect([res.total_millimes, res.count, res.items.map((p: Json) => p.id)], query).toEqual([
        total,
        found.length,
        found,
      ]);
    }
    for (const [query, field] of [
      ["?cursor=abc", "cursor"],
      ["?q=%00", "q"],
      ["?from=2030-02-30", "from"],
    ]) {
      const res = await call("GET", `/v1/supplier-purchases${query}`, people.accountant);
      expect([res.statusCode, res.json().error.fields[0].name], query).toEqual([400, field]);
    }
  });

  it("GES-10: each refusal, the first that applies, with nothing written", async () => {
    const taken = await expense();
    const free = await expense();
    const removed = await expense();
    expect(
      (await call("DELETE", `/v1/fleet-expenses/${removed.id}`, people.logistics)).statusCode,
    ).toBe(204);
    const held = await purchase({ reference: "F-12 a", expense_ids: [taken.id] });
    const other = await purchase({ supplier: "Autre", reference: "F-12 a" });
    await purchase({ reference: null });
    await purchase({ reference: null });

    const cases: [Json, unknown[]][] = [
      [{ bought_on: "1999-12-31" }, invalid("bought_on", "invalid")],
      [{ bought_on: "2030-02-30" }, invalid("bought_on", "format")],
      [{ supplier: "   " }, invalid("supplier", "invalid")],
      [{ supplier: "a\u0000b" }, invalid("supplier", "invalid")],
      [{ reference: "a\ud800" }, invalid("reference", "invalid")],
      [{ note: "\ud800" }, invalid("note", "invalid")],
      [{ bought_on: day(1), reference: "F-12 a" }, rule("bought_on", "futureDate")],
      [{ supplier: " garage  TEST", reference: "f-12A" }, rule("reference", "referenceTaken")],
      [{ reference: "f12", expense_ids: [randomUUID()] }, rule("expense_ids", "expenseNotFound")],
      [{ expense_ids: [free.id, removed.id] }, rule("expense_ids", "expenseNotFound")],
      [{ expense_ids: [taken.id, randomUUID()] }, rule("expense_ids", "expenseNotFound")],
      [{ expense_ids: [free.id, taken.id] }, rule("expense_ids", "expenseTaken")],
      [{ reference: "F-12 a", expense_ids: [taken.id] }, rule("reference", "referenceTaken")],
    ];
    for (const [body, expected] of cases) await refused(() => post(body), expected);
    // the same on a change
    for (const [body, expected] of [
      [{ bought_on: day(1) }, rule("bought_on", "futureDate")],
      [{ supplier: "Garage Test" }, rule("reference", "referenceTaken")],
      [
        { amount_millimes: 5, add_expense_ids: [removed.id] },
        rule("add_expense_ids", "expenseNotFound"),
      ],
      [
        { amount_millimes: 5, add_expense_ids: [taken.id] },
        rule("add_expense_ids", "expenseTaken"),
      ],
    ] as const)
      await refused(() => patch(other.id, body), expected);
    // its own number and expense are not taken
    expect(
      (await patch(held.id, { reference: "F-12A", add_expense_ids: [taken.id] })).statusCode,
    ).toBe(200);
    // the number of a removed purchase is free
    expect((await del(held.id)).statusCode).toBe(204);
    expect((await post({ reference: "f-12a" })).statusCode).toBe(201);
  });

  it("GES-10: two creates of one number at once, one wins and the other is referenceTaken", async () => {
    const res = await crossing(
      () => insertPurchase("Garage Test", "Z 9"),
      () => post({ supplier: "garage test", reference: "z9" }),
    );
    expect(errorOf(res)).toEqual(rule("reference", "referenceTaken"));
    expect(await count("gestion.supplier_purchases")).toBe(1);
    const both = await Promise.all([post({ reference: "Y1" }), post({ reference: "y 1" })]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    expect(errorOf(both.find((r) => r.statusCode === 422)!)).toEqual(
      rule("reference", "referenceTaken"),
    );
  });

  it("GES-10: two links of one expense at once, one wins and the other is expenseTaken", async () => {
    const [a, b] = [await expense(), await expense()];
    const winner = await insertPurchase("Autre", null);
    const res = await crossing(
      () =>
        q(
          "insert into gestion.supplier_purchase_expenses (expense_id, purchase_id) values ($1, $2)",
          [a.id, winner],
        ),
      () => post({ expense_ids: [a.id] }),
    );
    expect(errorOf(res)).toEqual(rule("expense_ids", "expenseTaken"));
    expect(await count("gestion.supplier_purchases")).toBe(1);
    const both = await Promise.all([post({ expense_ids: [b.id] }), post({ expense_ids: [b.id] })]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 422]);
    expect(errorOf(both.find((r) => r.statusCode === 422)!)).toEqual(
      rule("expense_ids", "expenseTaken"),
    );
    expect(await count("gestion.supplier_purchases")).toBe(2);
  });

  it("GES-10: a change or a removal crossing another waits for it and starts from what it left", async () => {
    const p = await purchase();
    const id = (n: number) =>
      q("update gestion.supplier_purchases set amount_millimes = $2 where id = $1", [p.id, n]);
    const changed = await crossing(
      () => id(777),
      () => patch(p.id, { amount_millimes: 888 }),
    );
    expect(changed.statusCode).toBe(200);
    expect((await audits(p.id)).at(-1)!.details.before).toEqual({ amount_millimes: 777 });

    const lines = (await audits(p.id)).length;
    const gone = () =>
      q("update gestion.supplier_purchases set removed_at = now(), removed_by = $2 where id = $1", [
        p.id,
        people.accountant.id,
      ]);
    expect((await crossing(gone, () => patch(p.id, { amount_millimes: 5 }))).statusCode).toBe(404);
    await q("update gestion.supplier_purchases set removed_at = null, removed_by = null");
    expect((await crossing(gone, () => del(p.id))).statusCode).toBe(204);
    expect((await audits(p.id)).length).toBe(lines);
  });

  it("GES-10 DR02 RV-19: the database refuses the other roles too, with no guard in front", async () => {
    const p = await purchase();
    const before = await stored();
    const reads = [
      sql`select core.supplier_purchase(${p.id}::uuid)`,
      sql`select core.supplier_purchase_list(null, null, null, null, null, 10)`,
    ];
    const writes = [
      sql`select core.save_supplier_purchase(${p.id}::uuid, '{"amount_millimes": 1}'::jsonb, now())`,
      sql`select core.remove_supplier_purchase(${p.id}::uuid, now())`,
    ];
    const readers: Role[] = ["management", "operations", "admin"];
    for (const role of ROLES.filter((r) => r !== "accountant"))
      for (const statement of readers.includes(role) ? writes : [...reads, ...writes]) {
        const { id } = people[role];
        // the role claimed is not the one stored
        const actor = { userId: id, accountId: id, role: "accountant" as const };
        await expect(
          db.withActor(actor, (tx) => tx.execute(statement)),
          role,
        ).rejects.toMatchObject({ cause: { code: "42501" } });
      }
    expect(await stored()).toBe(before);
  });

  it("GES-10: an expense is freed by unlinking and by removing the purchase; a removed expense leaves the sum", async () => {
    const [a, b] = [await expense(), await expense({ amount_millimes: 500_000 })];
    // above the amount is accepted
    const p = await purchase({ expense_ids: [a.id, b.id] });
    expect([p.amount_millimes, p.expenses_total_millimes]).toEqual([100_000, 530_000]);
    expect((await patched(p.id, { remove_expense_ids: [a.id, b.id] })).expenses).toEqual([]);
    const second = await purchase({ expense_ids: [a.id] });
    expect((await del(second.id)).statusCode).toBe(204);
    expect((await getExpense(a.id)).purchase).toBeNull();
    expect((await patched(p.id, { add_expense_ids: [a.id, b.id] })).expenses_total_millimes).toBe(
      530_000,
    );

    expect((await call("DELETE", `/v1/fleet-expenses/${b.id}`, people.logistics)).statusCode).toBe(
      204,
    );
    const now = await get(p.id);
    expect([idsOf(now), now.expenses_total_millimes]).toEqual([[a.id], 30_000]);
    // one it covers added again, one it does not removed again: no change
    const before = await stored();
    const again = { add_expense_ids: [a.id], remove_expense_ids: [randomUUID(), b.id] };
    expect((await patch(p.id, again)).statusCode).toBe(200);
    expect(await stored()).toBe(before);
    // only the ones named move; one named twice stays
    const c = await expense();
    expect(idsOf(await patched(p.id, { add_expense_ids: [c.id] })).sort()).toEqual(
      [a.id, c.id].sort(),
    );
    const both = { add_expense_ids: [a.id], remove_expense_ids: [a.id, c.id] };
    expect(idsOf(await patched(p.id, both))).toEqual([a.id]);
  });

  it("GES-10: an expense names its purchase, and purchase=missing keeps those none covers", async () => {
    const [a, b] = [await expense(), await expense({ amount_millimes: 7 })];
    expect(a.purchase).toBeNull();
    const p = await purchase({ reference: "R1", expense_ids: [a.id] });
    const ref = { id: p.id, supplier: "Garage Test", reference: "R1" };
    expect((await getExpense(a.id)).purchase).toEqual(ref);
    const read = (query: string) => ok("GET", "/v1/fleet-expenses", `/v1/fleet-expenses${query}`);
    const all = await read("");
    expect(all.items.find((e: Json) => e.id === a.id).purchase).toEqual(ref);
    const missing = await read("?purchase=missing");
    expect([missing.count, missing.total_millimes, missing.items.map((e: Json) => e.id)]).toEqual([
      1,
      7,
      [b.id],
    ]);
    expect((await read("?purchase=missing&receipt=missing")).count).toBe(1);
  });

  it("GES-10 XA10: a closed month refuses create, change, move and remove; the same values again are 200", async () => {
    const february = "2030-02-28";
    const [a, b] = [await expense({ spent_on: february }), await expense()];
    const old = await purchase({ bought_on: february, reference: "OLD", expense_ids: [a.id] });
    const recent = await purchase({ bought_on: "2030-03-01" });
    await closeThrough("2030-02-01");

    const closed = rule("bought_on", "monthClosed");
    await refused(() => post({ bought_on: february }), closed);
    // futureDate first, then monthClosed, then the number and the expenses
    await refused(
      () => post({ bought_on: february, reference: "OLD", expense_ids: [randomUUID()] }),
      closed,
    );
    for (const body of [
      { amount_millimes: 2 },
      { remove_expense_ids: [a.id] },
      { add_expense_ids: [b.id] },
      { supplier: "x" },
      { bought_on: "2030-03-01" },
      { bought_on: day(-60) },
    ])
      await refused(() => patch(old.id, body), closed);
    await refused(() => patch(recent.id, { bought_on: february }), closed);
    await refused(() => del(old.id), conflict("id", "monthClosed"));
    const same = await patched(old.id, {
      amount_millimes: 100_000,
      bought_on: february,
      reference: "OLD",
      add_expense_ids: [a.id],
    });
    expect([same.editable, (await get(recent.id)).editable]).toEqual([false, true]);
    // an expense of a closed month can be covered: it is not changed itself
    const free = await insertExpense(february);
    expect(idsOf(await patched(recent.id, { add_expense_ids: [free] }))).toEqual([free]);
    expect((await del(recent.id)).statusCode).toBe(204);
  });

  it("GES-10 DR02: every route, every role and no session", async () => {
    const p = await purchase();
    const readers = ["management", "operations", "accountant", "admin"];
    const writers = ["accountant"];
    const routes: ["GET" | "POST" | "PATCH" | "DELETE", string, string[], object?][] = [
      ["GET", "/v1/supplier-purchases", readers],
      ["GET", `/v1/supplier-purchases/${p.id}`, readers],
      ["POST", "/v1/supplier-purchases", writers, purchaseBody({})],
      ["PATCH", `/v1/supplier-purchases/${p.id}`, writers, { amount_millimes: 5 }],
      ["DELETE", `/v1/supplier-purchases/${p.id}`, writers],
    ];
    for (const [method, url, allowed, body] of routes) {
      expect((await call(method, url, undefined, body)).statusCode, `${method} ${url}`).toBe(401);
      const before = await stored();
      for (const role of ROLES.filter((r) => !allowed.includes(r)))
        expect((await call(method, url, people[role], body)).statusCode, `${role} ${url}`).toBe(
          403,
        );
      expect(await stored()).toBe(before);
    }
    for (const [method, url, allowed, body] of routes)
      for (const role of allowed)
        expect(
          (await call(method, url, people[role as Role], body)).statusCode,
          `${role} ${method} ${url}`,
        ).toBe(method === "POST" ? 201 : method === "DELETE" ? 204 : 200);
  });
});
