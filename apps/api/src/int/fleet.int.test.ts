/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { maintenanceState } from "@fastgo/domain";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import addFormatsModule from "ajv-formats";
import { Ajv2020 } from "ajv/dist/2020.js";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { accountingOptions } from "../accounting/wiring.ts";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { fileOf, multipartForm } from "../contact/multipart-form.ts";
import { Db } from "../db/index.ts";
import { documentsOptions } from "../documents/wiring.ts";
import { driverApplicationsOptions } from "../driver-applications/wiring.ts";
import { MemoryFileStore } from "../files/file-store.ts";
import { SAMPLES } from "../files/samples.ts";
import { FakeScanner } from "../files/scan.ts";
import { fleetOptions } from "../fleet/wiring.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { invoicesOptions } from "../invoices/wiring.ts";
import { merchantsOptions } from "../merchants/wiring.ts";
import { runProofFileErasure } from "../orders/proof-erasure.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { vehiclesOptions } from "../vehicles/wiring.ts";
import { account } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// GES-07 (DR19, DR31, screen A27): mileage, maintenance, equipment and expenses of the fleet with their receipts, over HTTP on a real
// database. The API has its own clock. All data is fake.

const ORIGIN = "https://gofast.example";
/** 00:30 on 11 March 2030 in Tunis, still 10 March in UTC: every "day" below is the Tunis one. */
const NOW = Date.parse("2030-03-10T23:30:00Z");
/** The Tunis day `n` days from the one of NOW. */
const day = (n: number) =>
  new Date(Date.parse("2030-03-11T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);
const TODAY = day(0);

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
let workerDb: Db;
let app: NestFastifyApplication;
let clock = new Date(NOW);
const files = new MemoryFileStore();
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

let plates = 0;
const vehicle = async (
  o: { retired?: boolean; name?: string; driver?: string } = {},
): Promise<string> =>
  (
    await one(
      `insert into core.vehicles (name, kind, plate, driver_id, retired_at, created_at)
       values ($1, 'moto', $2, $3, case when $4 then now() end, now()) returning id`,
      [o.name ?? "Moto Test", `${200 + ++plates} TU 7000`, o.driver ?? null, o.retired === true],
    )
  ).id as string;

const readings = (v: string, who = people.logistics, query = "") =>
  call("GET", `/v1/vehicles/${v}/mileage${query}`, who);
const addReading = (v: string, read_on: string, km: number, who = people.logistics) =>
  call("POST", `/v1/vehicles/${v}/mileage`, who, { read_on, km });
const reading = async (v: string, read_on: string, km: number): Promise<Json> => {
  const res = await addReading(v, read_on, km);
  expect(res.statusCode, res.body).toBe(201);
  contract("/v1/vehicles/{id}/mileage", "post", res);
  return res.json();
};
const getVehicle = async (v: string) =>
  ok("GET", "/v1/vehicles/{id}", `/v1/vehicles/${v}`) as Promise<Json>;

const postWork = (body: Json, who = people.logistics) =>
  call("POST", "/v1/vehicle-maintenance", who, { work: "Vidange", ...body });
const work = async (body: Json): Promise<Json> => {
  const res = await postWork(body);
  expect(res.statusCode, res.body).toBe(201);
  contract("/v1/vehicle-maintenance", "post", res);
  return res.json();
};
const patchWork = (id: string, body: Json, who = people.logistics) =>
  call("PATCH", `/v1/vehicle-maintenance/${id}`, who, body);
const works = async (query: string): Promise<Json> =>
  ok("GET", "/v1/vehicle-maintenance", `/v1/vehicle-maintenance?${query}`);

const postItem = (body: Json, who = people.logistics) =>
  call("POST", "/v1/equipment", who, { name: "Casque", ...body });
const item = async (body: Json = {}): Promise<Json> => {
  const res = await postItem(body);
  expect(res.statusCode, res.body).toBe(201);
  contract("/v1/equipment", "post", res);
  return res.json();
};
const patchItem = (id: string, body: Json, who = people.logistics) =>
  call("PATCH", `/v1/equipment/${id}`, who, body);

const expenseBody = (body: Json) => ({
  category: "other",
  amount_millimes: 48_500,
  spent_on: TODAY,
  payment_method: "cash",
  ...body,
});
const postExpense = (body: Json = {}, who = people.logistics, key?: string) =>
  call("POST", "/v1/fleet-expenses", who, expenseBody(body), key);
const expense = async (body: Json = {}): Promise<Json> => {
  const res = await postExpense(body);
  expect(res.statusCode, res.body).toBe(201);
  contract("/v1/fleet-expenses", "post", res);
  return res.json();
};
const patchExpense = (id: string, body: Json, who = people.logistics) =>
  call("PATCH", `/v1/fleet-expenses/${id}`, who, body);
const delExpense = (id: string, who = people.logistics) =>
  call("DELETE", `/v1/fleet-expenses/${id}`, who);
const expenses = async (query = "", who = people.logistics): Promise<Json> =>
  ok("GET", "/v1/fleet-expenses", `/v1/fleet-expenses?${query}`, undefined, who);

const addReceipt = (who: Who, link: string, key: string = randomUUID()) => {
  const form = multipartForm({ kind: "expense_receipt", link_id: link }, [
    {
      filename: "recu.pdf",
      type: "application/pdf",
      bytes: fileOf(SAMPLES["application/pdf"], 3_000),
    },
  ]);
  return app.inject({
    method: "POST",
    url: "/v1/documents",
    remoteAddress: `10.152.0.${++ipSeq % 250}`,
    payload: form.payload,
    headers: {
      origin: ORIGIN,
      cookie: `session=${who.cookie}`,
      ...form.headers,
      "idempotency-key": key,
    },
  }) as unknown as Promise<Res>;
};
const receipt = async (who: Who, link: string): Promise<Json> => {
  const res = await addReceipt(who, link);
  expect(res.statusCode, res.body).toBe(201);
  contract("/v1/documents", "post", res);
  return res.json();
};

const audits = async (id: string) =>
  (
    await q(
      "select action, actor_role, details from gestion.audit_events where entity_id = $1 order by at",
      [id],
    )
  ).rows as Json[];

/** Every page of a list, following the cursor. */
async function pages(url: string, limit: number): Promise<Json[]> {
  const out: Json[] = [];
  let cursor: string | null = null;
  const join = url.includes("?") ? "&" : "?";
  do {
    const res: Res = await call(
      "GET",
      `${url}${join}limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`,
      people.logistics,
    );
    expect(res.statusCode, res.body).toBe(200);
    out.push(...(res.json().items as Json[]));
    cursor = res.json().next_cursor;
    expect(out.length).toBeLessThan(200);
  } while (cursor);
  return out;
}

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
  await q("delete from core.documents where expense_id is not null");
  await q("delete from gestion.fleet_expenses");
  await q("delete from core.vehicle_maintenance");
  await q("delete from core.vehicle_mileage");
  await q("delete from core.equipment");
  await q("delete from core.vehicles");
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
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
  const now = () => clock;
  const scanner = new FakeScanner();
  const deps = { db, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 7) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    vehiclesOptions({ db, now }),
    fleetOptions({ db, now }),
    invoicesOptions({ db }),
    driverApplicationsOptions({ ...deps, altchaHmacKey: "h".repeat(40), files, scanner }),
    documentsOptions({ db, files, scanner, now }),
    // the library opens a COD statement through the merchants module
    merchantsOptions({ db, redis, now }),
    accountingOptions({ db, now }),
  );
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
  await workerDb?.close().catch(() => undefined);
  await stopRedis?.();
  await testDb?.stop();
});
beforeEach(() => {
  clock = new Date(NOW);
});

// ---- mileage --------------------------------------------------------------------------------------------------------------------------

describe("GES-07 the mileage", () => {
  it("GES-07: readings newest day first then highest km; the current one is the highest of the latest day, on the vehicle too", async () => {
    const v = await vehicle();
    expect((await getVehicle(v)).mileage_km).toBeNull();
    const first = await reading(v, day(-10), 1000);
    expect(first).toEqual({
      id: first.id,
      source: "typed",
      km: 1000,
      read_on: day(-10),
      can_remove: true,
      replacement: null,
    });
    await reading(v, TODAY, 1500);
    await reading(v, TODAY, 1400);
    const list = await ok("GET", "/v1/vehicles/{id}/mileage", `/v1/vehicles/${v}/mileage`);
    expect(list.items.map((r: Json) => [r.read_on, r.km])).toEqual([
      [TODAY, 1500],
      [TODAY, 1400],
      [day(-10), 1000],
    ]);
    const seen = await getVehicle(v);
    expect([seen.mileage_km, seen.mileage_on]).toEqual([1500, TODAY]);
    const forReader = await readings(v, people.operations);
    expect(forReader.json().items.every((r: Json) => r.can_remove === false)).toBe(true);
    expect(
      (await audits(first.id)).map((a) => [a.action, a.details.after.km, a.details.after.read_on]),
    ).toEqual([["vehicleMileage.added", 1000, day(-10)]]);
  });

  it("GES-07: the odometer never goes back over the three sources; a day in the future is refused first; same day is free", async () => {
    const v = await vehicle();
    await reading(v, day(-20), 1000);
    await expense({ category: "fuel", vehicle_id: v, spent_on: day(-10), mileage_km: 2000 });
    await work({ vehicle_id: v, done_on: day(-5), done_km: 3000 });
    expect(errorOf(await addReading(v, day(1), 1))).toEqual(rule("read_on", "futureDate"));
    // below the typed one, the expense and the maintenance of an earlier day
    for (const [on, km] of [
      [day(-15), 999],
      [day(-7), 1999],
      [day(-1), 2999],
    ] as const)
      expect(errorOf(await addReading(v, on, km)), on).toEqual(rule("km", "mileageBelowEarlier"));
    for (const [on, km] of [
      [day(-30), 1001],
      [day(-15), 2001],
      [day(-7), 3001],
    ] as const)
      expect(errorOf(await addReading(v, on, km)), on).toEqual(rule("km", "mileageAboveLater"));
    // equal to a neighbour is not going back, and two of one day are not compared
    await reading(v, day(-15), 1000);
    await reading(v, day(-5), 2000);
    await reading(v, day(-5), 2_000_000);
    const res = await readings(v);
    expect(new Set(res.json().items.map((r: Json) => r.source))).toEqual(
      new Set(["typed", "expense", "maintenance"]),
    );
    expect((await readings(v)).json().items.filter((r: Json) => r.can_remove).length).toBe(4);
  });

  it("GES-07: an expense and a maintenance take the same check on their own field, and editing ignores their own old reading", async () => {
    const v = await vehicle();
    await reading(v, day(-10), 1000);
    await reading(v, day(-1), 2000);
    for (const [km, reason] of [
      [999, "mileageBelowEarlier"],
      [2001, "mileageAboveLater"],
    ] as const) {
      expect(
        errorOf(await postExpense({ vehicle_id: v, spent_on: day(-5), mileage_km: km })),
      ).toEqual(rule("mileage_km", reason));
      expect(errorOf(await postWork({ vehicle_id: v, done_on: day(-5), done_km: km }))).toEqual(
        rule("done_km", reason),
      );
    }
    const spent = await expense({ vehicle_id: v, spent_on: day(-5), mileage_km: 1900 });
    expect((await patchExpense(spent.id, { mileage_km: 1100 })).statusCode).toBe(200);
    expect(errorOf(await patchExpense(spent.id, { spent_on: day(-11) }))).toEqual(
      rule("mileage_km", "mileageAboveLater"),
    );
    const done = await work({ vehicle_id: v, done_on: day(-3), done_km: 1800 });
    expect((await patchWork(done.id, { done_km: 1200 })).statusCode).toBe(200);
    expect(errorOf(await patchWork(done.id, { done_km: 1099 }))).toEqual(
      rule("done_km", "mileageBelowEarlier"),
    );
    // moved to another vehicle: the other's readings are the ones compared
    const other = await vehicle();
    await reading(other, day(-20), 5000);
    expect(errorOf(await patchWork(done.id, { vehicle_id: other }))).toEqual(
      rule("done_km", "mileageBelowEarlier"),
    );
    expect(errorOf(await patchExpense(spent.id, { vehicle_id: other }))).toEqual(
      rule("mileage_km", "mileageBelowEarlier"),
    );
    expect((await patchWork(done.id, { vehicle_id: other, done_km: 6000 })).statusCode).toBe(200);
    expect((await getVehicle(v)).mileage_km).toBe(2000);
    expect((await getVehicle(other)).mileage_km).toBe(6000);
  });

  it("GES-07: two readings at once cannot both pass, whatever the sources", async () => {
    const v = await vehicle();
    await q("begin");
    await q("select 1 from core.vehicles where id = $1 for update", [v]);
    const both = [
      addReading(v, day(-2), 5000),
      postExpense({ vehicle_id: v, spent_on: day(-1), mileage_km: 4000 }),
      postWork({ vehicle_id: v, done_on: TODAY, done_km: 3000 }),
    ];
    await new Promise((r) => setTimeout(r, 800));
    await q("commit");
    const codes = (await Promise.all(both)).map((r) => r.statusCode).sort();
    expect(codes).toEqual([201, 422, 422]);
    expect((await readings(v)).json().items.length).toBe(1);
  });

  it("GES-07: a typed reading is removed once and kept; another's, an expense's or an unknown id is 404", async () => {
    const v = await vehicle();
    const wrong = await reading(v, day(-2), 9000);
    const spent = await expense({ vehicle_id: v, mileage_km: 9500 });
    const other = await vehicle();
    for (const [vehicleId, id] of [
      [other, wrong.id],
      [v, spent.id],
      [v, randomUUID()],
      [randomUUID(), wrong.id],
    ])
      expect(
        (await call("DELETE", `/v1/vehicles/${vehicleId}/mileage/${id}`, people.logistics))
          .statusCode,
      ).toBe(404);
    for (let i = 0; i < 2; i++)
      expect(
        (await call("DELETE", `/v1/vehicles/${v}/mileage/${wrong.id}`, people.admin)).statusCode,
      ).toBe(204);
    expect((await readings(v)).json().items.map((r: Json) => r.id)).toEqual([spent.id]);
    expect(
      await count("core.vehicle_mileage where id = $1 and removed_at is not null", [wrong.id]),
    ).toBe(1);
    expect((await audits(wrong.id)).map((a) => a.action)).toEqual([
      "vehicleMileage.added",
      "vehicleMileage.removed",
    ]);
    // no longer counted
    await reading(v, day(-1), 100);
  });

  it("GES-07: pages with ties give every reading once; an unknown vehicle is 404 and a cursor not ours 400", async () => {
    const v = await vehicle();
    for (let i = 0; i < 3; i++) await reading(v, TODAY, 700);
    await expense({ vehicle_id: v, mileage_km: 700 });
    await work({ vehicle_id: v, done_on: TODAY, done_km: 700 });
    await reading(v, day(-1), 700);
    const all = await pages(`/v1/vehicles/${v}/mileage`, 2);
    expect(all.length).toBe(6);
    expect(new Set(all.map((r) => r.source + r.id)).size).toBe(6);
    expect((await readings(randomUUID())).statusCode).toBe(404);
    expect((await addReading(randomUUID(), TODAY, 1)).statusCode).toBe(404);
    expect(errorOf(await readings(v, people.logistics, "?cursor=abc"))).toEqual(
      invalid("cursor", "invalid"),
    );
    expect((await addReading(v, "0000-01-01", 1)).statusCode).toBe(400);
  });

  it("GES-07: a POST sent again with its key answers the first and writes nothing", async () => {
    const v = await vehicle();
    const posts: [string, object, string][] = [
      [`/v1/vehicles/${v}/mileage`, { read_on: TODAY, km: 10 }, "core.vehicle_mileage"],
      [
        "/v1/vehicle-maintenance",
        { vehicle_id: v, work: "Freins", due_on: TODAY },
        "core.vehicle_maintenance",
      ],
      ["/v1/equipment", { name: "Sac" }, "core.equipment"],
      ["/v1/fleet-expenses", expenseBody({}), "gestion.fleet_expenses"],
    ];
    for (const [url, body, table] of posts) {
      const key = randomUUID();
      const first = await call("POST", url, people.logistics, body, key);
      const rows = await count(table);
      const again = await call("POST", url, people.logistics, body, key);
      expect([again.statusCode, again.json()], url).toEqual([201, first.json()]);
      expect(await count(table), url).toBe(rows);
    }
  });
});

// ---- a replaced odometer -------------------------------------------------------------------------------------------------------------

const replace = (
  v: string,
  read_on: string,
  km: number,
  previous_km: number,
  reason = "Compteur en panne",
  who = people.logistics,
) =>
  call("POST", `/v1/vehicles/${v}/mileage`, who, {
    read_on,
    km,
    replacement: { previous_km, reason },
  });
const replaced = async (
  v: string,
  read_on: string,
  km: number,
  previous: number,
): Promise<Json> => {
  const res = await replace(v, read_on, km, previous);
  expect(res.statusCode, res.body).toBe(201);
  contract("/v1/vehicles/{id}/mileage", "post", res);
  return res.json();
};
const removeReading = (v: string, id: string, who = people.logistics) =>
  call("DELETE", `/v1/vehicles/${v}/mileage/${id}`, who);
const listed = async (v: string): Promise<Json[]> =>
  (await ok("GET", "/v1/vehicles/{id}/mileage", `/v1/vehicles/${v}/mileage`)).items;
const current = async (v: string) => (await getVehicle(v)).mileage_km;
const storedDue = async (id: string) =>
  (await one("select due_km from core.vehicle_maintenance where id = $1", [id])).due_km;
/** The due km and the state as the list gives them. */
const shown = async (v: string, id: string, state = "todo") => {
  const m = (await works(`vehicle_id=${v}&state=${state}`)).items.find((i: Json) => i.id === id);
  return [m.due_km, m.state] as const;
};

describe("GES-07 a replaced odometer", () => {
  it("GES-07: a new odometer that starts lower is recorded as a replacement, and the three writers go on from it", async () => {
    const v = await vehicle();
    await reading(v, day(-10), 20_000);
    expect(errorOf(await addReading(v, day(-4), 0))).toEqual(rule("km", "mileageBelowEarlier"));
    const made = await replaced(v, day(-4), 0, 20_500);
    expect(made).toMatchObject({
      km: 0,
      replacement: { previous_km: 20_500, reason: "Compteur en panne" },
    });
    expect((await listed(v)).map((r) => [r.km, r.replacement?.previous_km ?? null])).toEqual([
      [0, 20_500],
      [20_000, null],
    ]);
    expect(await current(v)).toBe(0);
    await reading(v, day(-3), 100);
    await expense({ category: "fuel", vehicle_id: v, spent_on: day(-2), mileage_km: 200 });
    await work({ vehicle_id: v, done_on: day(-1), done_km: 250 });
    // inside the new odometer it still never goes back
    expect(errorOf(await addReading(v, TODAY, 249))).toEqual(rule("km", "mileageBelowEarlier"));
    expect(await current(v)).toBe(250);
  });

  it("GES-07: a used odometer that shows more than the old one is accepted", async () => {
    const v = await vehicle();
    await reading(v, day(-10), 5000);
    await replaced(v, day(-5), 90_000, 5100);
    expect(await current(v)).toBe(90_000);
    await reading(v, day(-4), 90_010);
    // the old odometer's days still take readings of the old odometer only
    expect(errorOf(await addReading(v, day(-7), 90_000))).toEqual(rule("km", "mileageAboveLater"));
    await reading(v, day(-7), 5050);
  });

  it("GES-07: the replacement is the last of its day; the other readings of that day are of the old odometer", async () => {
    const v = await vehicle();
    await reading(v, day(-10), 1000);
    await reading(v, day(-5), 1500);
    expect(errorOf(await replace(v, day(-5), 10, 1499))).toEqual(
      rule("replacement.previous_km", "mileageBelowEarlier"),
    );
    await replaced(v, day(-5), 10, 1500);
    expect(await current(v)).toBe(10);
    expect((await listed(v)).map((r) => r.km)).toEqual([10, 1500, 1000]);
    await reading(v, day(-5), 1490);
    expect(errorOf(await addReading(v, day(-5), 1501))).toEqual(rule("km", "mileageAboveLater"));
    expect(errorOf(await addReading(v, day(-5), 999))).toEqual(rule("km", "mileageBelowEarlier"));
    expect(errorOf(await replace(v, day(-5), 20, 1600))).toEqual(
      rule("read_on", "replacementSameDay"),
    );
  });

  it("GES-07: a backdated replacement keeps the earlier and the later readings consistent", async () => {
    const v = await vehicle();
    await reading(v, day(-10), 1000);
    await reading(v, day(-2), 1200);
    expect(errorOf(await replace(v, day(-5), 1201, 1100))).toEqual(rule("km", "mileageAboveLater"));
    expect(errorOf(await replace(v, day(-5), 0, 999))).toEqual(
      rule("replacement.previous_km", "mileageBelowEarlier"),
    );
    expect(errorOf(await replace(v, day(1), 0, 2000))).toEqual(rule("read_on", "futureDate"));
    expect(await count("core.vehicle_mileage where vehicle_id = $1", [v])).toBe(2);
    // 1200, typed after the change day, is now of the new odometer
    await replaced(v, day(-5), 50, 1300);
    expect(await current(v)).toBe(1200);
  });

  it("GES-07: a second replacement, also placed before the first, keeps each odometer consistent", async () => {
    const v = await vehicle();
    await reading(v, day(-20), 1000);
    await replaced(v, day(-10), 0, 1500);
    await reading(v, day(-8), 100);
    await replaced(v, day(-6), 7000, 200);
    await reading(v, day(-4), 7100);
    expect(await current(v)).toBe(7100);
    expect(errorOf(await addReading(v, day(-7), 201))).toEqual(rule("km", "mileageAboveLater"));
    // one before both: what follows it up to the next one must reach that one's old km
    expect(errorOf(await replace(v, day(-15), 1501, 1100))).toEqual(
      rule("km", "mileageAboveLater"),
    );
    await replaced(v, day(-15), 1400, 1100);
    expect((await listed(v)).map((r) => r.km)).toEqual([7100, 7000, 100, 0, 1400, 1000]);
  });

  it("GES-07: the distance stays computable from the list, and the fuel expenses are untouched", async () => {
    const v = await vehicle();
    await reading(v, day(-20), 10_000);
    await reading(v, day(-10), 20_000);
    await replaced(v, day(-5), 0, 20_500);
    const fuel = await expense({
      category: "fuel",
      vehicle_id: v,
      spent_on: day(-1),
      mileage_km: 300,
      amount_millimes: 61_250,
    });
    // per odometer, last minus first
    let driven = 0;
    let first: number | null = null;
    let last = 0;
    for (const r of (await listed(v)).reverse()) {
      first ??= r.km as number;
      last = r.km;
      if (r.replacement) {
        driven += r.replacement.previous_km - first!;
        first = last = r.km;
      }
    }
    driven += last - first!;
    expect(driven).toBe(10_800);
    const spent = await expenses(`vehicle_id=${v}`);
    expect([spent.total_millimes, spent.items.map((e: Json) => e.id)]).toEqual([61_250, [fuel.id]]);
  });

  it("GES-07: the planned maintenance keeps the km left, on every read, and nothing stored is rewritten", async () => {
    const v = await vehicle();
    await reading(v, day(-10), 19_000);
    const soon = await work({ vehicle_id: v, due_km: 20_000 });
    const byDate = await work({ vehicle_id: v, due_on: day(90) });
    const other = await vehicle();
    const elsewhere = await work({ vehicle_id: other, due_km: 20_000 });
    const made = await replaced(v, day(-5), 100, 19_500);
    expect(await shown(v, soon.id)).toEqual([600, "soon"]);
    expect((await shown(v, byDate.id))[0]).toBeNull();
    expect((await shown(other, elsewhere.id))[0]).toBe(20_000);
    expect((await getVehicle(v)).next_maintenance).toMatchObject({ due_km: 600, state: "soon" });
    expect(await storedDue(soon.id)).toBe(20_000);
    expect((await removeReading(v, made.id)).statusCode).toBe(204);
    expect((await shown(v, soon.id))[0]).toBe(20_000);
    // the replacement's own line says it: none on the maintenance
    expect((await audits(soon.id)).map((a) => a.action)).toEqual(["vehicleMaintenance.created"]);
  });

  it("GES-07: an overdue maintenance stays overdue through a replacement and its removal", async () => {
    const v = await vehicle();
    await reading(v, day(-10), 19_500);
    const late = await work({ vehicle_id: v, due_km: 19_200 });
    expect(await shown(v, late.id)).toEqual([19_200, "overdue"]);
    const made = await replaced(v, day(-5), 0, 19_900);
    expect(await shown(v, late.id)).toEqual([0, "overdue"]);
    expect((await removeReading(v, made.id)).statusCode).toBe(204);
    expect(await shown(v, late.id)).toEqual([19_200, "overdue"]);
  });

  it("GES-07: a due km typed after two replacements survives the first being removed and recorded again", async () => {
    const v = await vehicle();
    await reading(v, day(-20), 1000);
    const first = await replaced(v, day(-15), 1400, 1100);
    await replaced(v, day(-6), 7000, 1600);
    const due = await work({ vehicle_id: v, due_km: 8000 });
    expect((await removeReading(v, first.id)).statusCode).toBe(204);
    expect((await shown(v, due.id))[0]).toBe(8000);
    await replaced(v, day(-15), 1500, 1100);
    expect((await shown(v, due.id))[0]).toBe(8000);
  });

  it("GES-07: a done maintenance keeps its due km, and one reopened after a replacement is moved", async () => {
    const v = await vehicle();
    await reading(v, day(-10), 19_000);
    const done = await work({ vehicle_id: v, due_km: 20_000, done_on: day(-8) });
    await replaced(v, day(-3), 0, 19_500);
    expect((await shown(v, done.id, "done"))[0]).toBe(20_000);
    expect((await patchWork(done.id, { done_on: null })).statusCode).toBe(200);
    expect((await shown(v, done.id))[0]).toBe(500);
  });

  it("GES-07: a due km edited between a replacement and its removal keeps the km left of the edit", async () => {
    const v = await vehicle();
    await reading(v, day(-10), 19_000);
    const due = await work({ vehicle_id: v, due_km: 20_000 });
    const noted = await work({ vehicle_id: v, due_km: 20_000 });
    const made = await replaced(v, day(-5), 0, 19_500);
    expect((await patchWork(due.id, { due_km: 800 })).statusCode).toBe(200);
    // the same number as shown, or another field: the typed one is kept
    expect((await patchWork(noted.id, { note: "Filtre", due_km: 500 })).statusCode).toBe(200);
    expect(await storedDue(noted.id)).toBe(20_000);
    const lines = await audits(due.id);
    expect(lines.map((a) => [a.details.before.due_km, a.details.after.due_km])[1]).toEqual([
      500, 800,
    ]);
    expect((await audits(noted.id))[1]!.details.after).toEqual({});
    expect(JSON.stringify([lines, await audits(noted.id)])).not.toContain("due_replacements");
    expect((await removeReading(v, made.id)).statusCode).toBe(204);
    expect((await shown(v, due.id))[0]).toBe(20_300);
    expect((await shown(v, noted.id))[0]).toBe(20_000);
    // recorded again the same day with another km: 800 left still
    await replaced(v, day(-5), 100, 19_500);
    expect((await shown(v, due.id))[0]).toBe(900);
  });

  it("GES-07: a maintenance moved to another vehicle takes the shown km to that one's odometer", async () => {
    const v = await vehicle();
    await reading(v, day(-10), 19_000);
    const due = await work({ vehicle_id: v, due_km: 20_000 });
    const made = await replaced(v, day(-5), 0, 19_500);
    const w = await vehicle();
    await replaced(w, day(-9), 50, 3000);
    expect((await patchWork(due.id, { vehicle_id: w })).statusCode).toBe(200);
    expect((await shown(w, due.id))[0]).toBe(500);
    await removeReading(v, made.id);
    expect((await shown(w, due.id))[0]).toBe(500);
    await replaced(w, day(-4), 0, 100);
    expect((await shown(w, due.id))[0]).toBe(400);
  });

  it("GES-07: the maintenance list is ordered and paged by the moved due km", async () => {
    const v = await vehicle();
    await reading(v, day(-10), 19_000);
    const far = await work({ vehicle_id: v, due_km: 20_500 });
    const near = await work({ vehicle_id: v, due_km: 20_000 });
    await replaced(v, day(-5), 0, 19_500);
    const typedAfter = await work({ vehicle_id: v, due_km: 700 });
    const url = `/v1/vehicle-maintenance?vehicle_id=${v}`;
    const paged = await pages(url, 1);
    expect(paged.map((m) => [m.id, m.due_km])).toEqual([
      [near.id, 500],
      [typedAfter.id, 700],
      [far.id, 1000],
    ]);
  });

  it.each([
    ["the later first", [1, 0]],
    ["the earlier first", [0, 1]],
  ])(
    "GES-07: a due km typed after two replacements, both removed (%s), is on the first odometer again",
    async (_name, order) => {
      const v = await vehicle();
      await reading(v, day(-20), 1000);
      const made = [
        await replaced(v, day(-15), 1400, 1100),
        await replaced(v, day(-6), 7000, 1600),
      ];
      const due = await work({ vehicle_id: v, due_km: 8000 });
      for (const i of order) expect((await removeReading(v, made[i]!.id)).statusCode).toBe(204);
      expect((await shown(v, due.id))[0]).toBe(2300);
    },
  );

  it.each([-6, -5, -3])(
    "GES-07: a replacement recorded again on day %i keeps the km left of a due km typed on the new odometer",
    async (again) => {
      const v = await vehicle();
      await reading(v, day(-10), 19_000);
      const made = await replaced(v, day(-5), 0, 19_500);
      const due = await work({ vehicle_id: v, due_km: 800 });
      expect((await removeReading(v, made.id)).statusCode).toBe(204);
      expect((await shown(v, due.id))[0]).toBe(20_300);
      await replaced(v, day(again), 0, 19_500);
      expect(await shown(v, due.id)).toEqual([800, "planned"]);
    },
  );

  it("GES-07: a done maintenance whose replacement is recorded again after its day reads on the old odometer", async () => {
    const v = await vehicle();
    await reading(v, day(-10), 19_000);
    const made = await replaced(v, day(-5), 0, 19_500);
    const done = await work({ vehicle_id: v, due_km: 800, done_on: day(-4) });
    await removeReading(v, made.id);
    await replaced(v, day(-3), 0, 19_500);
    expect((await shown(v, done.id, "done"))[0]).toBe(20_300);
  });

  it("GES-07: the log of a plain reading removed says nothing of a replacement", async () => {
    const v = await vehicle();
    const made = await reading(v, day(-1), 10);
    await removeReading(v, made.id);
    const lines = await audits(made.id);
    expect(Object.keys(lines[1]!.details.before).sort()).toEqual(["km", "read_on", "vehicle_id"]);
  });

  it("GES-07: a maintenance entered as done on a day before the replacement has its due km on the old odometer", async () => {
    const v = await vehicle();
    await reading(v, day(-10), 19_000);
    const made = await replaced(v, day(-3), 0, 19_500);
    const kept = await work({ vehicle_id: v, due_km: 19_200, done_on: day(-8) });
    const reopened = await work({ vehicle_id: v, due_km: 20_000, done_on: day(-8) });
    expect((await removeReading(v, made.id)).statusCode).toBe(204);
    await replaced(v, day(-3), 0, 19_500);
    expect((await shown(v, kept.id, "done"))[0]).toBe(19_200);
    expect((await patchWork(reopened.id, { done_on: null })).statusCode).toBe(200);
    expect((await shown(v, reopened.id))[0]).toBe(500);
  });

  it("GES-07: a replacement is removed only while no later reading needs it", async () => {
    const v = await vehicle();
    await reading(v, day(-10), 1000);
    const made = await replaced(v, day(-5), 0, 1100);
    const low = await reading(v, day(-3), 50);
    expect(errorOf(await removeReading(v, made.id))).toEqual(conflict("id", "laterReadings"));
    await removeReading(v, low.id);
    expect((await removeReading(v, made.id, people.admin)).statusCode).toBe(204);
    expect(await current(v)).toBe(1000);
    // the old km of the next replacement counts as a reading of the new odometer
    const w = await vehicle();
    await reading(w, day(-20), 5000);
    const first = await replaced(w, day(-10), 0, 5000);
    await replaced(w, day(-5), 9000, 300);
    expect(errorOf(await removeReading(w, first.id))).toEqual(conflict("id", "laterReadings"));
  });

  it("GES-07: the log keeps the old km and never the reason", async () => {
    const v = await vehicle();
    const made = await replaced(v, day(-1), 5, 900);
    await removeReading(v, made.id);
    const lines = await audits(made.id);
    expect(lines.map((a) => a.action)).toEqual(["vehicleMileage.added", "vehicleMileage.removed"]);
    expect(lines[0]!.details.after.replaced_km).toBe(900);
    expect(lines[0]!.details.typed).toEqual(["replacement_reason"]);
    expect(lines[1]!.details.before.replaced_km).toBe(900);
    expect(JSON.stringify(lines)).not.toContain("Compteur en panne");
  });

  it("GES-07: the replacement's shape is checked, and the table refuses half a pair", async () => {
    const v = await vehicle();
    for (const replacement of [
      { previous_km: 10 },
      { reason: "x" },
      { previous_km: 10, reason: "x", extra: 1 },
      { previous_km: 2_000_001, reason: "x" },
      { previous_km: 10, reason: "x".repeat(201) },
    ])
      expect(
        (
          await call("POST", `/v1/vehicles/${v}/mileage`, people.logistics, {
            read_on: TODAY,
            km: 0,
            replacement,
          })
        ).statusCode,
        JSON.stringify(replacement),
      ).toBe(400);
    expect(errorOf(await replace(v, TODAY, 0, 10, "   "))).toEqual(
      invalid("replacement.reason", "invalid"),
    );
    const plain = await call("POST", `/v1/vehicles/${v}/mileage`, people.logistics, {
      read_on: TODAY,
      km: 0,
      replacement: null,
    });
    expect([plain.statusCode, plain.json().replacement]).toEqual([201, null]);
    for (const [column, value] of [
      ["replaced_km", 10],
      ["replacement_reason", "x"],
    ] as const)
      await expect(
        q(
          `insert into core.vehicle_mileage (vehicle_id, read_on, km, ${column}, created_by, created_at)
           values ($1, $2, 1, $3, $4, now())`,
          [v, TODAY, value, people.logistics.id],
        ),
      ).rejects.toThrow(/vehicle_mileage_replacement_pair/);
  });

  it("GES-07: DR19 the same roles replace and remove as type a reading", async () => {
    const v = await vehicle();
    for (const role of ROLES) {
      const res = await replace(v, day(-1), 0, 10, "x", people[role]);
      const writes = role === "logistics" || role === "admin";
      if (!writes) expect(res.statusCode, role).toBe(403);
    }
    // logistics has replaced that day already
    expect((await replace(v, TODAY, 0, 10, "x", people.admin)).statusCode).toBe(201);
    const made = (await listed(v))[0]!;
    for (const who of [people.management, people.operations])
      expect((await removeReading(v, made.id, who)).statusCode).toBe(403);
    expect((await readings(v, people.operations)).json().items[0].replacement.reason).toBe("x");
  });

  it("GES-07: pages with replacements give every reading once; an old cursor is refused", async () => {
    const v = await vehicle();
    await reading(v, day(-10), 700);
    await reading(v, day(-5), 800);
    await reading(v, day(-5), 750);
    await replaced(v, day(-5), 0, 800);
    await reading(v, day(-4), 10);
    const whole = (await listed(v)).map((r) => r.id);
    for (const limit of [1, 2])
      expect((await pages(`/v1/vehicles/${v}/mileage`, limit)).map((r) => r.id)).toEqual(whole);
    const old = Buffer.from(JSON.stringify([TODAY, 700, "typed", randomUUID()])).toString(
      "base64url",
    );
    expect(errorOf(await readings(v, people.logistics, `?cursor=${old}`))).toEqual(
      invalid("cursor", "invalid"),
    );
  });
});

// ---- maintenance ----------------------------------------------------------------------------------------------------------------------

describe("GES-07 the maintenance", () => {
  it("GES-07: the refusals, the first that applies, and nothing written", async () => {
    const v = await vehicle();
    const before = await count("core.vehicle_maintenance");
    expect(errorOf(await postWork({ vehicle_id: v }))).toEqual(invalid("due_on", "required"));
    expect(errorOf(await postWork({ vehicle_id: v, due_on: TODAY, done_km: 5 }))).toEqual(
      invalid("done_km", "invalid"),
    );
    expect(errorOf(await postWork({ vehicle_id: v, done_km: 5 }))).toEqual(
      invalid("due_on", "required"),
    );
    expect(errorOf(await postWork({ vehicle_id: randomUUID(), done_on: day(1) }))).toEqual(
      rule("done_on", "futureDate"),
    );
    expect(errorOf(await postWork({ vehicle_id: randomUUID(), due_km: 5 }))).toEqual(
      rule("vehicle_id", "vehicleNotFound"),
    );
    for (const [body, name] of [
      [{ work: "   " }, "work"],
      [{ work: "a\u0000b" }, "work"],
      [{ note: "a\u0007b" }, "note"],
      [{ due_on: "0000-01-01" }, "due_on"],
    ] as const)
      expect((await postWork({ vehicle_id: v, due_on: TODAY, ...body })).statusCode, name).toBe(
        400,
      );
    expect(await count("core.vehicle_maintenance")).toBe(before);
    const made = await work({ vehicle_id: v, due_on: day(90), work: "  Pneus  " });
    expect([made.work, made.note, made.state]).toEqual(["Pneus", null, "planned"]);
    // The form's note has several lines; every other text has one.
    const lines = await patchWork(made.id, { note: " avant\r\narriere\n" });
    expect((lines.json() as { note: string }).note).toBe("avant\narriere");
    expect((await patchWork(made.id, { note: null })).statusCode).toBe(200);
    expect(errorOf(await patchWork(made.id, { work: "a\nb" }))).toEqual(invalid("work", "invalid"));
    expect(errorOf(await patchWork(made.id, { due_on: null }))).toEqual(
      invalid("due_on", "required"),
    );
    expect((await patchWork(randomUUID(), { work: "x" })).statusCode).toBe(404);
    // a vehicle out of service keeps its history
    await work({ vehicle_id: await vehicle({ retired: true }), done_on: TODAY });
  });

  it("GES-07: the state in SQL is the domain's on the edge days and km", async () => {
    const days = [null, -1, 0, 1, 29, 30, 31];
    const kms = [null, -1, 0, 1, 499, 500, 501];
    let n = 0;
    for (const mileage of [null, 10_000])
      for (const d of days)
        for (const k of kms)
          for (const doneOn of [null, TODAY]) {
            const dueOn = d === null ? null : day(d);
            const dueKm = k === null ? null : 10_000 + k;
            const row = await one(
              "select core.maintenance_state($1::date, $2::int, $3::date, $4::int, $5::date, 30, 500) as s",
              [dueOn, dueKm, doneOn, mileage, TODAY],
            );
            expect(row.s, `${dueOn} ${dueKm} ${doneOn} ${mileage}`).toBe(
              maintenanceState({ dueOn, dueKm, doneOn }, TODAY, mileage),
            );
            n += 1;
          }
    expect(n).toBe(196);
  });

  it("GES-07: todo by urgency then due, done newest first, both together in that order, in pages; the vehicle's next one and the banner", async () => {
    await wipe();
    const v = await vehicle();
    await reading(v, day(-1), 10_000);
    const planned = await work({ vehicle_id: v, due_on: day(31) });
    const soonKm = await work({ vehicle_id: v, due_km: 10_500 });
    const soonDate = await work({ vehicle_id: v, due_on: day(30) });
    const lateDate = await work({ vehicle_id: v, due_on: day(-1), due_km: 99_000 });
    const lateKm = await work({ vehicle_id: v, due_km: 10_000 });
    const older = await work({ vehicle_id: v, done_on: day(-9) });
    const newer = await work({ vehicle_id: v, done_on: day(-2) });
    const gone = await work({ vehicle_id: v, due_on: day(-50) });
    expect(
      (await call("DELETE", `/v1/vehicle-maintenance/${gone.id}`, people.logistics)).statusCode,
    ).toBe(204);
    const out = await vehicle({ retired: true });
    const retired = await work({ vehicle_id: out, due_on: day(-3) });

    const todo = [retired, lateDate, lateKm, soonDate, soonKm, planned].map((w) => w.id);
    const done = [newer.id, older.id];
    const ids = async (query: string) =>
      (await pages(`/v1/vehicle-maintenance?${query}`, 2)).map((w) => w.id);
    expect(await ids("state=todo")).toEqual(todo);
    expect(await ids("state=done")).toEqual(done);
    expect(await ids("")).toEqual([...todo, ...done]);
    expect(await ids(`vehicle_id=${out}`)).toEqual([retired.id]);
    const states = Object.fromEntries(
      (await works("limit=100")).items.map((w: Json) => [w.id, w.state]),
    );
    expect(states[lateDate.id]).toBe("overdue");
    expect(states[lateKm.id]).toBe("overdue");
    expect(states[soonDate.id]).toBe("soon");
    expect(states[soonKm.id]).toBe("soon");
    expect(states[planned.id]).toBe("planned");
    expect(states[newer.id]).toBe("done");

    expect((await getVehicle(v)).next_maintenance).toEqual({
      id: lateDate.id,
      work: "Vidange",
      due_on: day(-1),
      due_km: 99_000,
      state: "overdue",
    });
    const fleet = await ok("GET", "/v1/vehicles", "/v1/vehicles?limit=1");
    expect(fleet.maintenance_total).toBe(4);
    expect(
      (await call("DELETE", `/v1/vehicle-maintenance/${gone.id}`, people.admin)).statusCode,
    ).toBe(204);
    expect((await patchWork(gone.id, { work: "x" })).statusCode).toBe(404);
    expect((await audits(gone.id)).map((a) => a.action)).toEqual([
      "vehicleMaintenance.created",
      "vehicleMaintenance.removed",
    ]);
  });

  it("GES-07: done, planned again, the same values write nothing, and the log holds no text", async () => {
    const v = await vehicle();
    const made = await work({
      vehicle_id: v,
      due_on: day(5),
      note: "Secret note",
      work: "Courroie",
    });
    const done = (await patchWork(made.id, { done_on: TODAY, done_km: 50 })).json();
    expect([done.state, done.done_km]).toEqual(["done", 50]);
    expect((await patchWork(made.id, { done_on: TODAY })).statusCode).toBe(200);
    const again = (await patchWork(made.id, { done_on: null, done_km: null })).json();
    expect(again.state).toBe("soon");
    const log = await audits(made.id);
    expect(log.map((a) => a.action)).toEqual([
      "vehicleMaintenance.created",
      "vehicleMaintenance.changed",
      "vehicleMaintenance.changed",
    ]);
    expect(JSON.stringify(log)).not.toMatch(/Secret|Courroie/);
    expect(log[0]!.details.typed).toEqual(["note", "work"]);
    expect(log[1]!.details.after).toMatchObject({ done_on: TODAY, done_km: 50 });
    expect(log[1]!.details.before).toMatchObject({ done_on: null, done_km: null });
  });
});

// ---- equipment ------------------------------------------------------------------------------------------------------------------------

describe("GES-07 the equipment", () => {
  const activeDriver = () => account(testDb, "driver");

  it("GES-07: one holder, a driver or a vehicle; giving one frees the other; lost and retired free it", async () => {
    const driver = await activeDriver();
    const v = await vehicle({ name: "Kangoo" });
    const made = await item({ driver_id: driver, reference: " REF 1 ", note: "Secret" });
    expect([made.reference, made.condition, made.driver.id, made.vehicle]).toEqual([
      "REF 1",
      "good",
      driver,
      null,
    ]);
    const moved = (await patchItem(made.id, { vehicle_id: v })).json();
    expect([moved.driver, moved.vehicle.id]).toEqual([null, v]);
    const back = (await patchItem(made.id, { driver_id: driver })).json();
    expect([back.driver.id, back.vehicle]).toEqual([driver, null]);
    const lost = (await patchItem(made.id, { condition: "lost" })).json();
    expect([lost.condition, lost.driver, lost.vehicle]).toEqual(["lost", null, null]);
    expect((await patchItem(made.id, { condition: "lost" })).statusCode).toBe(200);
    const log = await audits(made.id);
    expect(log.map((a) => a.action)).toEqual([
      "equipment.created",
      "equipment.changed",
      "equipment.changed",
      "equipment.changed",
    ]);
    expect(log[1]!.details.before).toEqual({ driver_id: driver, vehicle_id: null });
    expect(log[1]!.details.after).toEqual({ driver_id: null, vehicle_id: v });
    expect(JSON.stringify(log)).not.toMatch(/Secret|REF|Casque/);
  });

  it("GES-07: the refusals, the first that applies, and nothing written", async () => {
    await wipe();
    const driver = await activeDriver();
    const closed = await account(testDb, "driver", "closed");
    const out = await vehicle({ retired: true });
    const v = await vehicle();
    const taken = await item({ reference: "AB 12" });
    const before = await count("core.equipment");
    const refused: [Json, unknown[]][] = [
      [
        { driver_id: randomUUID(), vehicle_id: randomUUID(), reference: "ab12", condition: "lost" },
        invalid("vehicle_id", "invalid"),
      ],
      [
        { reference: "a b 1 2", condition: "retired", driver_id: randomUUID() },
        rule("reference", "referenceTaken"),
      ],
      [{ condition: "lost", driver_id: randomUUID() }, conflict("driver_id", "notUsable")],
      [{ condition: "retired", vehicle_id: randomUUID() }, conflict("vehicle_id", "notUsable")],
      [{ driver_id: closed }, rule("driver_id", "driverNotFound")],
      [{ driver_id: people.agent.id }, rule("driver_id", "driverNotFound")],
      [{ vehicle_id: randomUUID() }, rule("vehicle_id", "vehicleNotFound")],
      [{ vehicle_id: out }, conflict("vehicle_id", "outOfService")],
    ];
    for (const [body, expected] of refused)
      expect(errorOf(await postItem(body)), JSON.stringify(body)).toEqual(expected);
    for (const body of [
      { name: "  " },
      { reference: "  " },
      { name: "a\u0000" },
      { note: "\u0001" },
    ])
      expect((await postItem(body)).statusCode, JSON.stringify(body)).toBe(400);
    expect(await count("core.equipment")).toBe(before);

    // the same on a change; a lost item takes no holder
    const lost = await item({ condition: "lost" });
    expect(errorOf(await patchItem(lost.id, { driver_id: driver }))).toEqual(
      conflict("driver_id", "notUsable"),
    );
    expect(errorOf(await patchItem(lost.id, { reference: "ab12" }))).toEqual(
      rule("reference", "referenceTaken"),
    );
    // its own reference, written another way, is not taken
    expect((await patchItem(taken.id, { reference: "ab12" })).statusCode).toBe(200);
    expect((await patchItem(randomUUID(), { name: "x" })).statusCode).toBe(404);

    // a holder already held is not checked again
    const held = await item({ driver_id: driver });
    const inVan = await item({ vehicle_id: v });
    await q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null where id = $1",
      [driver],
    );
    await q("update core.vehicles set retired_at = now() where id = $1", [v]);
    expect((await patchItem(held.id, { name: "Gants", driver_id: driver })).statusCode).toBe(200);
    expect((await patchItem(inVan.id, { condition: "toRepair", vehicle_id: v })).statusCode).toBe(
      200,
    );
  });

  it("GES-07: by name then id, in pages with ties; condition, holder and text filters", async () => {
    await wipe();
    const driver = await activeDriver();
    const v = await vehicle();
    const made = [
      await item({ name: "Antivol", reference: "Z-9", driver_id: driver }),
      await item({ name: "Casque" }),
      await item({ name: "Casque", condition: "toRepair", vehicle_id: v }),
      await item({ name: "Casque" }),
      await item({ name: "Veste", condition: "retired" }),
    ];
    const ties = made
      .slice(1, 4)
      .map((e) => e.id)
      .sort();
    const expected = [made[0]!.id, ...ties, made[4]!.id];
    expect((await pages("/v1/equipment", 2)).map((e) => e.id)).toEqual(expected);
    const ids = async (query: string) =>
      (await ok("GET", "/v1/equipment", `/v1/equipment?${query}`)).items.map((e: Json) => e.id);
    expect(await ids("condition=retired")).toEqual([made[4]!.id]);
    expect(await ids(`driver_id=${driver}`)).toEqual([made[0]!.id]);
    expect(await ids(`vehicle_id=${v}`)).toEqual([made[2]!.id]);
    expect(await ids("q=cAsQ")).toEqual(ties);
    expect(await ids("q=%20z-%20")).toEqual([made[0]!.id]);
    expect(await ids("q=%25")).toEqual([]);
    expect(await ids("q=%20%20")).toEqual(expected);
    expect((await call("GET", "/v1/equipment?q=%00", people.logistics)).statusCode).toBe(400);
  });
});

// ---- expenses -------------------------------------------------------------------------------------------------------------------------

describe("GES-07 the expenses", () => {
  it("GES-07: the refusals, the first that applies, and nothing written", async () => {
    const before = await count("gestion.fleet_expenses");
    const gone = randomUUID();
    for (const category of ["fuel", "maintenance", "insurance", "inspection"])
      expect(errorOf(await postExpense({ category, spent_on: day(1) })), category).toEqual(
        invalid("vehicle_id", "required"),
      );
    expect(errorOf(await postExpense({ fuel_ml: 5, mileage_km: 5 }))).toEqual(
      invalid("fuel_ml", "invalid"),
    );
    expect(errorOf(await postExpense({ mileage_km: 5, spent_on: day(1) }))).toEqual(
      invalid("mileage_km", "invalid"),
    );
    expect(errorOf(await postExpense({ spent_on: day(1), vehicle_id: gone }))).toEqual(
      rule("spent_on", "futureDate"),
    );
    expect(errorOf(await postExpense({ vehicle_id: gone, mileage_km: 1 }))).toEqual(
      rule("vehicle_id", "vehicleNotFound"),
    );
    for (const body of [
      { amount_millimes: 0 },
      { amount_millimes: 1.5 },
      { amount_millimes: 100_000_000_001 },
      { supplier: "  " },
      { note: "a\u0000" },
      { spent_on: "0000-05-01" },
    ])
      expect((await postExpense(body)).statusCode, JSON.stringify(body)).toBe(400);
    expect(await count("gestion.fleet_expenses")).toBe(before);
  });

  it("GES-07: a day before 2000 is 400 invalid on its field, for the four days of the fleet", async () => {
    const v = await vehicle();
    const early = "1999-12-31";
    const asked: [string, Res][] = [
      ["read_on", await addReading(v, early, 1)],
      ["spent_on", await postExpense({ spent_on: early })],
      ["done_on", await postWork({ vehicle_id: v, done_on: early })],
      ["due_on", await postWork({ vehicle_id: v, due_on: early })],
    ];
    for (const [name, res] of asked) expect(errorOf(res), name).toEqual(invalid(name, "invalid"));
    const made = await expense({ spent_on: "2000-01-01" });
    expect(errorOf(await patchExpense(made.id, { spent_on: early }))).toEqual(
      invalid("spent_on", "invalid"),
    );
  });

  it("GES-07: written with every field, read, corrected and removed; the log keeps amounts and never text", async () => {
    const v = await vehicle({ retired: true, name: "Partner" });
    const made = await expense({
      category: "fuel",
      vehicle_id: v,
      amount_millimes: 100_000_000_000,
      fuel_ml: 40_500,
      mileage_km: 12,
      supplier: " Station Fictive ",
      note: "Secret note",
      payment_method: "check",
    });
    expect(made).toMatchObject({
      amount_millimes: 100_000_000_000,
      fuel_ml: 40_500,
      supplier: "Station Fictive",
      receipts: [],
      editable: true,
      payment_method: "check",
      entered_by: { id: people.logistics.id },
      entered_at: new Date(NOW).toISOString(),
    });
    expect(made.vehicle.id).toBe(v);
    const read = await ok("GET", "/v1/fleet-expenses/{id}", `/v1/fleet-expenses/${made.id}`);
    expect(read).toEqual(made);
    expect(errorOf(await patchExpense(made.id, { category: "other" }))).toEqual(
      invalid("fuel_ml", "invalid"),
    );
    expect(errorOf(await patchExpense(made.id, { vehicle_id: null }))).toEqual(
      invalid("vehicle_id", "required"),
    );
    expect(
      errorOf(await patchExpense(made.id, { category: "other", fuel_ml: null, vehicle_id: null })),
    ).toEqual(invalid("mileage_km", "invalid"));
    const changed = await patchExpense(made.id, { amount_millimes: 2000, note: "Other secret" });
    expect(changed.statusCode, changed.body).toBe(200);
    contract("/v1/fleet-expenses/{id}", "patch", changed);
    expect((await patchExpense(made.id, { amount_millimes: 2000 })).statusCode).toBe(200);
    for (let i = 0; i < 2; i++) expect((await delExpense(made.id)).statusCode).toBe(204);
    expect((await call("GET", `/v1/fleet-expenses/${made.id}`, people.logistics)).statusCode).toBe(
      404,
    );
    expect((await patchExpense(made.id, { amount_millimes: 1 })).statusCode).toBe(404);
    expect((await delExpense(randomUUID())).statusCode).toBe(404);
    expect((await getVehicle(v)).mileage_km).toBeNull();
    const log = await audits(made.id);
    expect(log.map((a) => a.action)).toEqual([
      "fleetExpense.created",
      "fleetExpense.changed",
      "fleetExpense.removed",
    ]);
    expect(log[1]!.details).toMatchObject({
      before: { amount_millimes: 100_000_000_000 },
      after: { amount_millimes: 2000 },
      typed: ["note"],
    });
    expect(log[2]!.details.before).toMatchObject({
      amount_millimes: 2000,
      spent_on: TODAY,
      category: "fuel",
      vehicle_id: v,
    });
    expect(JSON.stringify(log)).not.toMatch(/secret|Station/i);
  });

  it("GES-07: newest day first; total and count are over every match, not the page, with every filter", async () => {
    await wipe();
    const v = await vehicle();
    const made: Json[] = [];
    for (const [i, body] of [
      { spent_on: day(-3), vehicle_id: v, category: "fuel" },
      { spent_on: day(-2), category: "equipment" },
      { spent_on: day(-2), vehicle_id: v, category: "insurance" },
      { spent_on: day(-2) },
      { spent_on: day(0) },
    ].entries())
      made.push(await expense({ ...body, amount_millimes: 10 ** i }));
    const removed = await expense({ amount_millimes: 999_999 });
    await delExpense(removed.id);
    await receipt(people.logistics, made[4]!.id);
    const ties = [made[1]!.id, made[2]!.id, made[3]!.id].sort().reverse();
    const expected = [made[4]!.id, ...ties, made[0]!.id];
    expect((await pages("/v1/fleet-expenses", 2)).map((e) => e.id)).toEqual(expected);
    const cases: [string, number, number][] = [
      ["", 11_111, 5],
      [`vehicle_id=${v}`, 101, 2],
      ["category=equipment", 10, 1],
      [`from=${day(-2)}&to=${day(-2)}`, 1110, 3],
      ["receipt=missing", 1111, 4],
      [`from=${day(5)}`, 0, 0],
    ];
    for (const [query, total, n] of cases)
      for (const limit of [1, 100]) {
        const got = await expenses(`${query}&limit=${limit}`);
        expect([got.total_millimes, got.count], query).toEqual([total, n]);
      }
    const second = await expenses(`limit=2&cursor=${(await expenses("limit=2")).next_cursor}`);
    expect([second.total_millimes, second.count]).toEqual([11_111, 5]);
    expect(
      (await call("GET", "/v1/fleet-expenses?from=0000-01-01", people.logistics)).statusCode,
    ).toBe(400);
  });

  it("GES-07: the app login reads and writes no table of the fleet, and the definers go by the stored role", async () => {
    const made = await expense();
    const actor = {
      userId: people.agent.id,
      accountId: people.agent.id,
      role: "logistics" as const,
    };
    for (const statement of [
      sql`update gestion.fleet_expenses set amount_millimes = 1 where id = ${made.id}`,
      sql`select * from gestion.fleet_expenses`,
      sql`insert into core.vehicle_mileage (vehicle_id, read_on, km, created_by, created_at) values (${randomUUID()}, current_date, 1, ${people.agent.id}, now())`,
      sql`delete from core.equipment`,
      sql`select * from core.vehicle_maintenance`,
    ])
      await expect(db.withActor(actor, (tx) => tx.execute(statement))).rejects.toMatchObject({
        cause: { code: "42501" },
      });
    for (const call_ of [
      sql`select core.save_fleet_expense(${made.id}::uuid, '{"amount_millimes": 1}'::jsonb, now())`,
      sql`select core.save_equipment(null, '{"name": "x", "condition": "good"}'::jsonb, now())`,
      sql`select core.save_maintenance(null, '{}'::jsonb, now())`,
      sql`select core.remove_fleet_expense(${made.id}::uuid, now())`,
      sql`select core.add_mileage(${randomUUID()}::uuid, current_date, 1, now())`,
      sql`select core.fleet_expense_list(null, null, null, null, false, null, null, 10, false)`,
    ])
      await expect(db.withActor(actor, (tx) => tx.execute(call_))).rejects.toMatchObject({
        cause: { code: "42501" },
      });
    expect(
      (
        await one("select amount_millimes::int as a from gestion.fleet_expenses where id = $1", [
          made.id,
        ])
      ).a,
    ).toBe(48_500);
  });
});

// ---- receipts and retention -----------------------------------------------------------------------------------------------------------

describe("GES-07 DR31 the receipts", () => {
  it("GES-07 DR31: the accountant adds a receipt; it is listed with the expense and in the library, kept 120 months", async () => {
    const v = await vehicle();
    const made = await expense({ vehicle_id: v, category: "maintenance", supplier: "Garage Onyx" });
    const plate = (await one("select plate from core.vehicles where id = $1", [v])).plate;
    const doc = await receipt(people.accountant, made.id);
    expect(doc).toMatchObject({
      kind: "expense_receipt",
      keep_months: 120,
      expires_on: null,
      can_remove: true,
      link: { type: "expense", id: made.id, label: `${TODAY} · ${plate} · Garage Onyx` },
    });
    clock = new Date(NOW + 1000);
    const second = await receipt(people.logistics, made.id);
    const read = (await ok(
      "GET",
      "/v1/fleet-expenses/{id}",
      `/v1/fleet-expenses/${made.id}`,
    )) as Json;
    expect(read.receipts).toEqual([
      { id: doc.id, name: doc.name, content_type: "application/pdf" },
      { id: second.id, name: second.name, content_type: "application/pdf" },
    ]);
    const listed = await call(
      "GET",
      `/v1/documents?link_type=expense&link_id=${made.id}`,
      people.management,
    );
    expect(
      listed
        .json()
        .items.map((d: Json) => d.id)
        .sort(),
    ).toEqual([doc.id, second.id].sort());
    contract("/v1/documents", "get", listed);
    expect(
      (await call("GET", `/v1/documents/upload/${doc.id}/file`, people.operations)).statusCode,
    ).toBe(200);
    // a role that does not read it: like an unknown document
    expect(
      (await call("GET", `/v1/documents/upload/${doc.id}/file`, people.agent)).statusCode,
    ).toBe(404);

    const found = async (text: string, who = people.accountant) => {
      const res = await call(
        "GET",
        `/v1/document-links?kind=expense_receipt&q=${encodeURIComponent(text)}`,
        who,
      );
      expect(res.statusCode, res.body).toBe(200);
      return (res.json().items as Json[]).map((i) => i.id);
    };
    for (const text of ["garage on", plate, plate.replace(/ /g, ""), "moto te", TODAY])
      expect(await found(text), text).toContain(made.id);
    expect(await found("garage zz")).toEqual([]);
    expect(await found(TODAY.slice(0, 7))).toEqual([]);

    // the logistics who did not add the first cannot remove it, admin can
    expect((await call("DELETE", `/v1/documents/${doc.id}`, people.logistics)).statusCode).toBe(
      403,
    );
    expect((await call("DELETE", `/v1/documents/${doc.id}`, people.admin)).statusCode).toBe(204);

    // a removed expense: nothing listed or readable, nothing added
    expect((await delExpense(made.id)).statusCode).toBe(204);
    for (const who of [people.admin, people.accountant]) {
      expect((await call("GET", `/v1/documents/upload/${second.id}/file`, who)).statusCode).toBe(
        404,
      );
      expect(
        (await call("GET", `/v1/documents?link_type=expense&link_id=${made.id}`, who)).json().items,
      ).toEqual([]);
    }
    expect(errorOf(await addReceipt(people.logistics, made.id))).toEqual(
      rule("link_id", "linkNotFound"),
    );
    expect(errorOf(await addReceipt(people.logistics, randomUUID()))).toEqual(
      rule("link_id", "linkNotFound"),
    );
    expect(await found("garage on")).not.toContain(made.id);
    expect((await call("DELETE", `/v1/documents/${second.id}`, people.logistics)).statusCode).toBe(
      404,
    );
    expect(await count("core.documents where id = $1", [second.id])).toBe(1);
  });

  it("GES-07 R105: no period erases a receipt, however old and whatever the settings", async () => {
    const made = await expense();
    const doc = await receipt(people.logistics, made.id);
    await q("update core.documents set created_at = now() - interval '60 years' where id = $1", [
      doc.id,
    ]);
    const columns = ["order", "customer", "contract", "driver", "vehicle"].map(
      (c) => `document_${c}_months = 1`,
    );
    await q(`update core.pricing_settings set ${columns.join(", ")}`);
    await runProofFileErasure(workerDb, files);
    expect(await count("core.documents where id = $1", [doc.id])).toBe(1);
    await q(`update core.pricing_settings set ${columns.join(", ").replace(/= 1/g, "= null")}`);
  });
});

// ---- the closed month -----------------------------------------------------------------------------------------------------------------

describe("GES-07 XA10 a closed accounting month", () => {
  beforeEach(reopenAll);
  afterAll(reopenAll);

  it("GES-07: no expense of it is created, changed, moved into it or removed; receipts are added, never removed", async () => {
    await wipe();
    const february = "2030-02-28";
    const march = "2030-03-01";
    const old = await expense({ spent_on: february, amount_millimes: 1000 });
    const recent = await expense({ spent_on: march });
    const oldReceipt = await receipt(people.logistics, old.id);
    const dropped = await receipt(people.logistics, old.id);
    expect((await call("DELETE", `/v1/documents/${dropped.id}`, people.logistics)).statusCode).toBe(
      204,
    );
    await closeThrough("2030-02-01");

    expect(errorOf(await postExpense({ spent_on: february }))).toEqual(
      rule("spent_on", "monthClosed"),
    );
    // futureDate first, then monthClosed, then the vehicle
    expect(errorOf(await postExpense({ spent_on: february, vehicle_id: randomUUID() }))).toEqual(
      rule("spent_on", "monthClosed"),
    );
    expect((await postExpense({ spent_on: march })).statusCode).toBe(201);
    for (const body of [
      { amount_millimes: 2000 },
      { spent_on: march },
      { supplier: "x" },
      { spent_on: day(-60) },
    ])
      expect(errorOf(await patchExpense(old.id, body)), JSON.stringify(body)).toEqual(
        rule("spent_on", "monthClosed"),
      );
    expect(errorOf(await patchExpense(recent.id, { spent_on: february }))).toEqual(
      rule("spent_on", "monthClosed"),
    );
    // a call that changes nothing answers 200
    expect((await patchExpense(old.id, { amount_millimes: 1000 })).statusCode).toBe(200);
    expect(errorOf(await delExpense(old.id))).toEqual(conflict("id", "monthClosed"));
    expect((await delExpense(recent.id)).statusCode).toBe(204);

    const read = async (who: Who) =>
      ok("GET", "/v1/fleet-expenses/{id}", `/v1/fleet-expenses/${old.id}`, undefined, who);
    for (const who of [people.logistics, people.accountant])
      expect((await read(who)).editable).toBe(false);
    const late = await receipt(people.accountant, old.id);
    expect(late.can_remove).toBe(false);
    for (const [who, id] of [
      [people.admin, oldReceipt.id],
      [people.accountant, late.id],
      [people.logistics, oldReceipt.id],
    ] as const)
      expect(errorOf(await call("DELETE", `/v1/documents/${id}`, who))).toEqual(
        conflict("id", "monthClosed"),
      );
    // already removed: still 204
    expect((await call("DELETE", `/v1/documents/${dropped.id}`, people.logistics)).statusCode).toBe(
      204,
    );
    expect((await read(people.logistics)).receipts.length).toBe(2);
    expect(
      await count("gestion.fleet_expenses where id = $1 and removed_at is null", [old.id]),
    ).toBe(1);
  });

  it("GES-07: in a closed month the mileage alone is still corrected, checked against the odometer and audited", async () => {
    await wipe();
    const v = await vehicle();
    await reading(v, "2030-01-15", 1000);
    const old = await expense({
      category: "fuel",
      vehicle_id: v,
      spent_on: "2030-02-28",
      mileage_km: 90_000,
      supplier: "Station",
    });
    await reading(v, "2030-02-01", 2000);
    // the typo blocks every later reading of the odometer
    expect(errorOf(await addReading(v, "2030-03-05", 3000))).toEqual(
      rule("km", "mileageBelowEarlier"),
    );
    await closeThrough("2030-02-01");

    // any other real change is refused, the km with it too
    for (const body of [
      { mileage_km: 2500, amount_millimes: 1 },
      { mileage_km: 2500, supplier: "x" },
      { mileage_km: null, spent_on: "2030-03-01" },
      { mileage_km: 2500, vehicle_id: await vehicle() },
    ])
      expect(errorOf(await patchExpense(old.id, body)), JSON.stringify(body)).toEqual(
        rule("spent_on", "monthClosed"),
      );
    expect(errorOf(await patchExpense(old.id, { mileage_km: 1500 }))).toEqual(
      rule("mileage_km", "mileageBelowEarlier"),
    );
    // the other fields sent again unchanged are no change
    const fixed = await ok("PATCH", "/v1/fleet-expenses/{id}", `/v1/fleet-expenses/${old.id}`, {
      mileage_km: 2500,
      spent_on: "2030-02-28",
      supplier: "Station",
    });
    expect([fixed.mileage_km, fixed.editable]).toEqual([2500, false]);
    expect((await addReading(v, "2030-03-05", 3000)).statusCode).toBe(201);
    const emptied = await ok("PATCH", "/v1/fleet-expenses/{id}", `/v1/fleet-expenses/${old.id}`, {
      mileage_km: null,
    });
    expect(emptied.mileage_km).toBeNull();
    expect(
      (await audits(old.id)).slice(1).map((a) => [a.action, a.details.before, a.details.after]),
    ).toEqual([
      ["fleetExpense.changed", { mileage_km: 90_000 }, { mileage_km: 2500 }],
      ["fleetExpense.changed", { mileage_km: 2500 }, { mileage_km: null }],
    ]);
  });

  it("GES-07 GES-05: the checks count the expenses with no receipt up to the end of the month; they warn and are stored", async () => {
    await wipe();
    await closeThrough("2030-01-01");
    await expense({ spent_on: "2030-02-28" });
    const withReceipt = await expense({ spent_on: "2030-02-10" });
    await receipt(people.logistics, withReceipt.id);
    const emptied = await expense({ spent_on: "2030-02-11" });
    const gone = await receipt(people.logistics, emptied.id);
    await call("DELETE", `/v1/documents/${gone.id}`, people.logistics);
    const removed = await expense({ spent_on: "2030-02-12" });
    await delExpense(removed.id);
    await expense({ spent_on: "2030-03-01" });

    const months = await ok(
      "GET",
      "/v1/accounting-months",
      "/v1/accounting-months",
      undefined,
      people.accountant,
    );
    expect([months.next.month, months.next.checks.expenses_without_receipt]).toEqual([
      "2030-02",
      2,
    ]);
    const closing = await call("POST", "/v1/accounting-months/2030-02/close", people.accountant, {
      bank_checked: true,
    });
    expect(closing.statusCode, closing.body).toBe(200);
    expect(closing.json().checks.expenses_without_receipt).toBe(2);
    expect(
      (
        await one(
          "select details from gestion.audit_events where action = 'accountingMonthClosed' and entity_id = '2030-02' order by id desc limit 1",
        )
      ).details.expenses_without_receipt,
    ).toBe(2);
  });

  it("GES-07: a write that waits on a closing in progress is refused once it commits", async () => {
    await wipe();
    await closeThrough("2030-01-01");
    const kept = await expense({ spent_on: "2030-02-28" });
    await q("begin");
    await q("select pg_advisory_xact_lock(hashtextextended('accountingClosing', 0))");
    await closeThrough("2030-02-01");
    const writes = [
      postExpense({ spent_on: "2030-02-28" }),
      patchExpense(kept.id, { amount_millimes: 1 }),
      delExpense(kept.id),
    ];
    await new Promise((r) => setTimeout(r, 800));
    await q("commit");
    expect((await Promise.all(writes)).map(errorOf)).toEqual([
      rule("spent_on", "monthClosed"),
      rule("spent_on", "monthClosed"),
      conflict("id", "monthClosed"),
    ]);
  });
});

describe("GES-07 writes that cross", () => {
  it("GES-07: two records moved between the same two vehicles the other way round both pass, no deadlock", async () => {
    await wipe();
    const [a, b] = [await vehicle(), await vehicle()];
    for (let i = 0; i < 6; i++) {
      const one_ = await work({ vehicle_id: a, done_on: TODAY, done_km: 10 });
      const two = await expense({ vehicle_id: b, mileage_km: 10 });
      const both = await Promise.all([
        patchWork(one_.id, { vehicle_id: b }),
        patchExpense(two.id, { vehicle_id: a }),
      ]);
      expect(both.map((r) => r.statusCode)).toEqual([200, 200]);
    }
  });
});

// ---- rights ---------------------------------------------------------------------------------------------------------------------------

describe("GES-07 DR19 DR31: who reads and writes", () => {
  it("GES-07: every route, every role and no session", async () => {
    await wipe();
    const v = await vehicle();
    const typed = await reading(v, day(-5), 1);
    const w = await work({ vehicle_id: v, due_on: day(1) });
    const e = await item();
    const x = await expense();
    const fleet = ["management", "operations", "logistics", "admin"];
    const money = [...fleet, "accountant"];
    const writers = ["logistics", "admin"];
    const routes: ["GET" | "POST" | "PATCH" | "DELETE", string, string[], object?][] = [
      ["GET", `/v1/vehicles/${v}/mileage`, fleet],
      ["POST", `/v1/vehicles/${v}/mileage`, writers, { read_on: TODAY, km: 2 }],
      ["DELETE", `/v1/vehicles/${v}/mileage/${typed.id}`, writers],
      ["GET", "/v1/vehicle-maintenance", fleet],
      ["POST", "/v1/vehicle-maintenance", writers, { vehicle_id: v, work: "x", due_on: TODAY }],
      ["PATCH", `/v1/vehicle-maintenance/${w.id}`, writers, { work: "y" }],
      ["DELETE", `/v1/vehicle-maintenance/${w.id}`, writers],
      ["GET", "/v1/equipment", fleet],
      ["POST", "/v1/equipment", writers, { name: "x" }],
      ["PATCH", `/v1/equipment/${e.id}`, writers, { name: "y" }],
      ["GET", "/v1/fleet-expenses", money],
      ["GET", `/v1/fleet-expenses/${x.id}`, money],
      ["POST", "/v1/fleet-expenses", writers, expenseBody({})],
      ["PATCH", `/v1/fleet-expenses/${x.id}`, writers, { amount_millimes: 5 }],
      ["DELETE", `/v1/fleet-expenses/${x.id}`, writers],
    ];
    for (const [method, url, allowed, body] of routes) {
      expect((await call(method, url, undefined, body)).statusCode, `${method} ${url}`).toBe(401);
      for (const role of ROLES.filter((r) => !allowed.includes(r)))
        expect((await call(method, url, people[role], body)).statusCode, `${role} ${url}`).toBe(
          403,
        );
    }
    // the allowed ones, the removals last
    for (const [method, url, allowed, body] of [
      ...routes.filter((r) => r[0] !== "DELETE"),
      ...routes.filter((r) => r[0] === "DELETE"),
    ])
      for (const role of allowed)
        expect(
          (await call(method, url, people[role as Role], body)).statusCode,
          `${role} ${method} ${url}`,
        ).toBeLessThan(300);
  });
});
