import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { parse } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runStaffAlerts } from "../alerts/staff-alerts.ts";
import { Db } from "../db/index.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { account as closedAccount } from "./cash-seed.ts";
import { type Env, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";

// GES-03 (R302, DR19, screen A27): the vehicles, their papers, what they block and the alerts before an end. All data is fake.

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Who = { id: string; cookie: string };
type Res = { statusCode: number; body: string; json: () => Json };

/** 00:30 on 11 March in Tunis, still 10 March in UTC: every "day" below is the Tunis one. */
const NOW = Date.parse("2030-03-10T23:30:00Z");
const DAY = 86_400_000;
/** The Tunis day `n` days from the one of NOW. */
const day = (n: number) =>
  new Date(Date.parse("2030-03-11T00:00:00Z") + n * DAY).toISOString().slice(0, 10);

let env: Env;
let worker: Db;
let logistics: Who;
let operations: Who;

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
/** The answer against the contract's schema for that status (RV-12). */
function contract(path: string, method: string, res: Res): void {
  const schema = deref(spec.paths[path][method].responses[String(res.statusCode)]).content[
    "application/json"
  ].schema;
  const ok = ajv.compile({ ...schema, components: spec.components });
  expect(ok(res.json()), `${method} ${path}: ${res.body}`).toBe(true);
}

const call = (
  method: "GET" | "POST" | "PATCH",
  url: string,
  who?: Who,
  payload?: object,
  headers: Record<string, string> = {},
) =>
  env.app.inject({
    method,
    url,
    remoteAddress: "10.141.0.1",
    payload,
    headers: who ? { cookie: `session=${who.cookie}`, origin: ORIGIN, ...headers } : {},
  }) as unknown as Promise<Res>;

let plates = 0;
const plate = () => `${100 + ++plates} TU 9000`;
const post = (body: object, who = logistics) => call("POST", "/v1/vehicles", who, body);
const patch = (id: string, body: object, who = logistics) =>
  call("PATCH", `/v1/vehicles/${id}`, who, body);
/** A vehicle made by the API, papers far ahead unless said otherwise. */
async function vehicle(body: Json = {}): Promise<Json> {
  const res = await post({
    kind: "moto",
    plate: plate(),
    insurance_until: day(400),
    inspection_until: day(400),
    ...body,
  });
  expect(res.statusCode, res.body).toBe(201);
  contract("/v1/vehicles", "post", res);
  return res.json();
}
async function changed(id: string, body: object): Promise<Json> {
  const res = await patch(id, body);
  expect(res.statusCode, res.body).toBe(200);
  contract("/v1/vehicles/{id}", "patch", res);
  return res.json();
}
const refusal = (res: Res) => [res.statusCode, res.json().error.code, res.json().error.fields];
const field = (status: number, code: string, name: string, reason: string) => [
  status,
  code,
  [{ name, reason }],
];
const invalid = (name: string) => [400, "VALIDATION_FAILED", name];
const audits = async (id: string) =>
  (
    await env.q(
      "select action, actor_role, details from gestion.audit_events where entity = 'vehicle' and entity_id = $1 order by action desc",
      [id],
    )
  ).rows as Json[];
/** An active driver with no phone. */
const account = async (role = "driver") =>
  (
    await env.one(
      "insert into core.accounts (kind, role, full_name) values ('staff', $1, 'Sami Livreur') returning id",
      [role],
    )
  ).id as string;
const clearFleet = async () => {
  await env.q("delete from gestion.staff_alerts");
  await env.q("delete from core.vehicles");
};

beforeAll(async () => {
  env = await startDelivery();
  env.clock.now = NOW;
  worker = new Db(env.url("fastgo_worker"), 2);
  logistics = await env.staff("logistics");
  operations = await env.staff("operations");
}, 240_000);
afterAll(async () => {
  await worker?.close().catch(() => undefined);
  await env?.stop();
});

describe("GES-03 DR19: the fleet", () => {
  it("GES-03: a missing date first, then the soonest end; pages of two with no gap; the filter; the total ignores both", async () => {
    await clearFleet();
    const later = await vehicle({ insurance_until: day(40), inspection_until: day(100) });
    const soon = await vehicle({ insurance_until: day(200), inspection_until: day(10) });
    const twin = await vehicle({ insurance_until: day(10), inspection_until: day(200) });
    const unknown = await vehicle({ insurance_until: null, inspection_until: null });
    const ended = await vehicle({ insurance_until: day(-1), inspection_until: day(30) });
    const out = await vehicle({ insurance_until: day(5) });
    await changed(out.id, { in_service: false });

    expect(unknown.papers).toEqual({ insurance: "missing", inspection: "missing" });
    expect(unknown.renewals).toEqual([]);
    expect(ended.papers).toEqual({ insurance: "expired", inspection: "ok" });
    expect(ended.renewals).toEqual([
      { paper: "insurance", until: day(-1), days_left: -1 },
      { paper: "inspection", until: day(30), days_left: 30 },
    ]);
    expect(later.renewals).toEqual([]);

    const list = async (query = "") => {
      const res = await call("GET", `/v1/vehicles${query}`, operations);
      expect(res.statusCode, res.body).toBe(200);
      contract("/v1/vehicles", "get", res);
      return res.json();
    };
    const ids = (page: Json) => (page.items as Json[]).map((v) => v.id);
    const same = [soon.id, twin.id].sort();
    const all = [unknown.id, ended.id, out.id, ...same, later.id];
    const whole = await list();
    expect(ids(whole)).toEqual(all);
    expect(whole.next_cursor).toBeNull();
    // two for `ended`, one each for `soon` and `twin`; `out` is not in service
    expect(whole.renewals_total).toBe(4);

    const seen: string[] = [];
    let cursor = "";
    do {
      const page = await list(`?limit=2${cursor}`);
      expect(page.renewals_total).toBe(4);
      seen.push(...ids(page));
      cursor = page.next_cursor ? `&cursor=${page.next_cursor}` : "";
    } while (cursor);
    expect(seen).toEqual(all);

    const inService = await list("?in_service=true");
    expect(ids(inService)).toEqual(all.filter((id) => id !== out.id));
    expect(inService.renewals_total).toBe(4);
    const retired = await list("?in_service=false");
    expect([ids(retired), retired.renewals_total]).toEqual([[out.id], 4]);

    const one = await call("GET", `/v1/vehicles/${ended.id}`, operations);
    expect([one.statusCode, one.json()]).toEqual([200, ended]);
    contract("/v1/vehicles/{id}", "get", one);
  });

  it("GES-03: a cursor that is not ours is 400 on `cursor`", async () => {
    const of = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    for (const cursor of [
      "nope",
      of([1, 2]),
      of(["2030-02-30", randomUUID()]),
      of(["0000-01-01", randomUUID()]),
      of([day(1), "x"]),
      of([day(1), randomUUID(), 1]),
    ]) {
      const res = await call("GET", `/v1/vehicles?cursor=${cursor}`, logistics);
      expect(refusal(res), cursor).toEqual(field(400, "VALIDATION_FAILED", "cursor", "invalid"));
    }
  });

  it("GES-03: a vehicle is added with its plate and name cleaned, changed field by field, and the same values again write no second audit line", async () => {
    const made = await vehicle({ name: "  Moto Sym  ", plate: "  55   tu\t4567 " });
    expect(made).toMatchObject({
      name: "Moto Sym",
      plate: "55 TU 4567",
      in_service: true,
      driver: null,
    });
    expect((await audits(made.id)).map((a) => [a.action, a.actor_role])).toEqual([
      ["vehicle.created", "logistics"],
    ]);
    const driver = await account();
    const body = {
      kind: "voiture",
      name: null,
      plate: "56 tu 4567",
      driver_id: driver,
      insurance_until: day(50),
    };
    const after = await changed(made.id, body);
    expect(after).toEqual({
      ...made,
      kind: "voiture",
      name: null,
      plate: "56 TU 4567",
      driver: { id: driver, name: "Sami Livreur" },
      insurance_until: day(50),
    });
    const log = await audits(made.id);
    expect(log).toHaveLength(2);
    expect(log.find((a) => a.action === "vehicle.changed")).toMatchObject({
      action: "vehicle.changed",
      details: {
        before: { kind: "moto", driver_id: null, insurance_until: day(400) },
        after: { kind: "voiture", driver_id: driver, insurance_until: day(50) },
        typed: ["name", "plate"],
      },
    });
    expect(await changed(made.id, body)).toEqual(after);
    expect(await changed(made.id, { plate: "  56  TU  4567 " })).toEqual(after);
    // Arabic-Indic digits are the same plate
    expect(await changed(made.id, { plate: "٥٦ TU ٤٥٦٧" })).toEqual(after);
    expect(await audits(made.id)).toHaveLength(2);
    const cleared = await changed(made.id, { insurance_until: null, driver_id: null });
    expect([cleared.insurance_until, cleared.driver, cleared.papers.insurance]).toEqual([
      null,
      null,
      "missing",
    ]);
  });

  it("GES-03 RV-22: a bad plate, name or date is 400 on its field, an unknown vehicle is 404, and nothing is written", async () => {
    const made = await vehicle();
    const count = async () => (await env.one("select count(*)::int as n from core.vehicles")).n;
    const before = await count();
    const bad: [string, object][] = [
      ["plate", { plate: "1 -" }],
      ["plate", { plate: "12_TU" }],
      ["plate", { plate: "AB!" }],
      ["plate", { plate: "123456789012345678901" }],
      ["name", { name: "   " }],
      ["name", { name: "a\u0000b" }],
      ["name", { name: "a\u0007b" }],
      ["insurance_until", { insurance_until: "2030-02-30" }],
      ["inspection_until", { inspection_until: "0000-01-01" }],
      ["kind", { kind: "camion" }],
    ];
    for (const [name, change] of bad)
      for (const res of [
        await patch(made.id, change),
        await post({ kind: "moto", plate: plate(), ...change }),
      ])
        expect(
          [res.statusCode, res.json().error.code, res.json().error.fields[0].name],
          JSON.stringify(change),
        ).toEqual(invalid(name));
    expect((await patch(made.id, {})).statusCode).toBe(400);
    expect((await post({ kind: "moto" })).statusCode).toBe(400);
    expect((await post({ plate: plate() })).statusCode).toBe(400);
    expect((await patch(randomUUID(), { name: "Moto" })).statusCode).toBe(404);
    expect((await call("GET", `/v1/vehicles/${randomUUID()}`, logistics)).statusCode).toBe(404);
    expect(await count()).toBe(before);
    expect(await audits(made.id)).toHaveLength(1);
  });

  it("GES-03: a plate taken, however it is spaced or written, also by a vehicle out of service, is 422 plateTaken", async () => {
    const first = await vehicle({ plate: "77 TU 1234" });
    const second = await vehicle();
    const taken = field(422, "RULE_REFUSED", "plate", "plateTaken");
    await changed(first.id, { in_service: false });
    for (const other of ["77tu1234", "77-TU-1234", "  77 Tu  1234 "]) {
      expect(refusal(await post({ kind: "moto", plate: other })), other).toEqual(taken);
      expect(refusal(await patch(second.id, { plate: other })), other).toEqual(taken);
    }
  });

  it("GES-03: a driver has one vehicle (409 driverHasVehicle); only an active driver gets one (422 driverNotFound)", async () => {
    const driver = await account();
    await vehicle({ driver_id: driver });
    const free = await vehicle();
    const has = field(409, "STATE_CONFLICT", "driver_id", "driverHasVehicle");
    expect(refusal(await patch(free.id, { driver_id: driver }))).toEqual(has);
    expect(refusal(await post({ kind: "moto", plate: plate(), driver_id: driver }))).toEqual(has);
    for (const other of [
      randomUUID(),
      await account("agent"),
      await closedAccount(env.testDb, "driver", "closed"),
    ]) {
      const gone = field(422, "RULE_REFUSED", "driver_id", "driverNotFound");
      expect(refusal(await patch(free.id, { driver_id: other }))).toEqual(gone);
      expect(refusal(await post({ kind: "moto", plate: plate(), driver_id: other }))).toEqual(gone);
    }
  });

  it("GES-03 RV-25: two saves at once give the same driver: one 200 and one 409", async () => {
    for (let i = 0; i < 3; i += 1) {
      const driver = await account();
      const [a, b] = [await vehicle(), await vehicle()];
      const both = await Promise.all([
        patch(a.id, { driver_id: driver }),
        patch(b.id, { driver_id: driver }),
      ]);
      expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(refusal(both.find((r) => r.statusCode === 409)!)).toEqual(
        field(409, "STATE_CONFLICT", "driver_id", "driverHasVehicle"),
      );
    }
  });

  it("GES-03: out of service takes the vehicle from its driver and takes no driver (409 outOfService) until it is back", async () => {
    const driver = await account();
    const made = await vehicle({ driver_id: driver });
    const out = await changed(made.id, { in_service: false });
    expect([out.in_service, out.driver]).toEqual([false, null]);
    const conflict = field(409, "STATE_CONFLICT", "driver_id", "outOfService");
    expect(refusal(await patch(made.id, { driver_id: driver }))).toEqual(conflict);
    expect(refusal(await patch(made.id, { in_service: false, driver_id: driver }))).toEqual(
      conflict,
    );
    expect(await changed(made.id, { in_service: false })).toEqual(out);
    expect(await audits(made.id)).toHaveLength(2);
    const back = await changed(made.id, { in_service: true, driver_id: driver });
    expect([back.in_service, back.driver?.id]).toEqual([true, driver]);
  });

  it("GES-03 DR19: Dir and Ops read, only Log and Adm write; other roles are 403 and no session is 401", async () => {
    const made = await vehicle();
    const admin = await env.staff("admin");
    expect((await patch(made.id, { name: "Moto A" }, admin)).statusCode).toBe(200);
    for (const role of ["management", "operations"]) {
      const who = await env.staff(role);
      expect((await call("GET", "/v1/vehicles", who)).statusCode, role).toBe(200);
      expect((await call("GET", `/v1/vehicles/${made.id}`, who)).statusCode, role).toBe(200);
      expect((await post({ kind: "moto", plate: plate() }, who)).statusCode, role).toBe(403);
      expect((await patch(made.id, { name: "Moto B" }, who)).statusCode, role).toBe(403);
    }
    for (const role of ["agent", "customer_service", "accountant", "cashier", "hr"])
      expect((await call("GET", "/v1/vehicles", await env.staff(role))).statusCode, role).toBe(403);
    expect((await call("GET", "/v1/vehicles")).statusCode).toBe(401);
  });
});

describe("T14 R302 GES-03: the papers of the vehicle decide who is assigned", () => {
  /** A confirmed order waiting for its pickup, with no mission. */
  async function confirmed(): Promise<string> {
    const holder = await account();
    const { order, mission } = await env.delivery(holder, {
      parcelStatus: "to_collect",
      orderStatus: "confirmed",
    });
    await env.q("delete from core.missions where id = $1", [mission]);
    await env.q(
      "update core.orders set departure_zone_id = (select id from core.zones order by name limit 1) where id = $1",
      [order],
    );
    return order;
  }
  /** A driver ready in every way but the vehicle. */
  async function onFoot(): Promise<string> {
    const { id } = await env.driver();
    await readyDriver(env.q, id, { seen: new Date(NOW) });
    await env.q("delete from core.vehicles where driver_id = $1", [id]);
    return id;
  }
  const assign = (order: string, driver: string) =>
    call(
      "POST",
      "/v1/dispatch/assignments",
      operations,
      { order_id: order, driver_id: driver },
      { "idempotency-key": randomUUID() },
    );
  const refused = async (driver: string, reason: string) =>
    expect(refusal(await assign(await confirmed(), driver))).toEqual(
      field(422, "RULE_REFUSED", "driver_id", reason),
    );
  const passes = async (driver: string) => {
    const res = await assign(await confirmed(), driver);
    expect(res.statusCode, res.body).toBe(201);
  };
  const reasons = async (driver: string) => {
    const res = await call("GET", `/v1/dispatch/drivers?order_id=${await confirmed()}`, operations);
    expect(res.statusCode, res.body).toBe(200);
    return (res.json().items as Json[]).find((d) => d.driver_id === driver)!.reasons as string[];
  };
  /** The reasons about the vehicle and its papers only. */
  const blocked = async (driver: string) =>
    (await reasons(driver)).filter((r) =>
      ["noVehicle", "insuranceExpired", "inspectionExpired"].includes(r),
    );

  it("T14 R302 GES-03: ended yesterday is refused, the last valid day passes, and a renewed date lets the same driver be assigned", async () => {
    for (const [paper, reason] of [
      ["insurance_until", "insuranceExpired"],
      ["inspection_until", "inspectionExpired"],
    ] as const) {
      const driver = await onFoot();
      const v = await vehicle({ driver_id: driver, [paper]: day(-1) });
      await refused(driver, reason);
      await changed(v.id, { [paper]: day(0) });
      await passes(driver);
    }
  });

  it("T14 R302 GES-03: no vehicle or a vehicle out of service blocks with noVehicle alone, and the permission moves with the vehicle", async () => {
    const [first, second] = [await onFoot(), await onFoot()];
    expect(await blocked(first)).toEqual(["noVehicle"]);
    await refused(first, "noVehicle");
    const v = await vehicle({ driver_id: first });
    await passes(first);
    expect(await blocked(first)).toEqual([]);

    await changed(v.id, { driver_id: null });
    expect(await blocked(first)).toEqual(["noVehicle"]);
    await refused(first, "noVehicle");

    await changed(v.id, { driver_id: first });
    await changed(v.id, { in_service: false });
    expect(await blocked(first)).toEqual(["noVehicle"]);
    await refused(first, "noVehicle");

    await changed(v.id, { in_service: true, driver_id: second });
    await passes(second);
    await refused(first, "noVehicle");
  });
});

describe("GES-03: the alerts before a paper ends", () => {
  /** A pass of the worker at noon of a Tunis day; the vehicle alerts after it, oldest first. */
  const pass = async (n: number) => {
    const at = Date.parse(`${day(n)}T11:00:00Z`);
    const counts = await runStaffAlerts(worker, () => new Date(at));
    expect(counts.skipped).toBeUndefined();
    return (
      await env.q(
        `select id, details, handled_at is null as open from gestion.staff_alerts
          where kind = 'vehiclePaperEnding' order by created_at, details ->> 'paper', id`,
      )
    ).rows as { id: string; details: Json; open: boolean }[];
  };
  const open = (rows: { open: boolean }[]) => rows.map((r) => r.open);

  it("GES-03: nothing at 31 days, one at 30, none the next day, one at 7 that closes the first, closed by a new date, again later", async () => {
    await clearFleet();
    const driver = await account();
    const v = await vehicle({ plate: "88 TU 1", driver_id: driver, insurance_until: day(100) });
    expect(await pass(69)).toEqual([]);
    const first = await pass(70);
    expect(first).toEqual([
      {
        id: expect.any(String),
        open: true,
        details: { plate: "88 TU 1", paper: "insurance", until: day(100) },
      },
    ]);
    const paper = { vehicle_id: v.id, plate: "88 TU 1", paper: "insurance", until: day(100) };
    const listed = await call("GET", "/v1/alerts?kind=vehiclePaperEnding", logistics);
    expect(listed.statusCode, listed.body).toBe(200);
    contract("/v1/alerts", "get", listed);
    expect(listed.json().items).toEqual([
      expect.objectContaining({
        id: first[0]!.id,
        kind: "vehiclePaperEnding",
        rule: "R302",
        recipient_role: "logistics",
        driver: { id: driver, name: "Sami Livreur" },
        vehicle_paper: paper,
      }),
    ]);
    const pushed = (
      await env.q(
        `select payload from core.outbox where topic = 'live' and payload->>'name' = 'alert.created'
           and payload->'data'->>'alert_id' = $1`,
        [first[0]!.id],
      )
    ).rows.map((r) => r.payload);
    expect(pushed).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ kind: "vehiclePaperEnding", vehicle_paper: paper }),
      }),
    ]);

    expect(open(await pass(71))).toEqual([true]);
    expect(open(await pass(92))).toEqual([true]);
    expect(open(await pass(93))).toEqual([false, true]);
    expect(open(await pass(94))).toEqual([false, true]);
    // the paper ends: no third alert
    expect(open(await pass(101))).toEqual([false, true]);

    await changed(v.id, { insurance_until: day(365) });
    expect(open(await pass(102))).toEqual([false, false]);
    const again = await pass(335);
    expect(open(again)).toEqual([false, false, true]);
    expect(again[2]!.details.until).toBe(day(365));
    await changed(v.id, { in_service: false });
    expect(open(await pass(336))).toEqual([false, false, false]);
  });

  it("GES-03: an alert the server closed opens again when the wrong date is put right or the vehicle comes back", async () => {
    await clearFleet();
    const v = await vehicle({ insurance_until: day(5) });
    const [first] = await pass(0);
    expect(first!.open).toBe(true);
    for (const [away, back] of [
      [{ insurance_until: day(400) }, { insurance_until: day(5) }],
      [{ in_service: false }, { in_service: true }],
    ]) {
      await changed(v.id, away!);
      expect(open(await pass(0))).toEqual([false]);
      await changed(v.id, back!);
      const rows = await pass(0);
      expect(rows.map((r) => [r.id, r.open])).toEqual([[first!.id, true]]);
    }
  });

  it("GES-03: an alert that a person handled stays handled", async () => {
    await clearFleet();
    const v = await vehicle({ insurance_until: day(5) });
    const [first] = await pass(0);
    const done = await call("PATCH", `/v1/alerts/${first!.id}`, logistics, { handled: true });
    expect(done.statusCode, done.body).toBe(200);
    expect(open(await pass(0))).toEqual([false]);
    await changed(v.id, { insurance_until: day(400) });
    await pass(0);
    await changed(v.id, { insurance_until: day(5) });
    expect(open(await pass(0))).toEqual([false]);
  });

  it("GES-03: a paper already ended when first seen alerts once; each paper has its own alert", async () => {
    await clearFleet();
    await vehicle({ insurance_until: day(-20), inspection_until: day(3) });
    const rows = await pass(0);
    expect(rows.map((r) => r.details.paper)).toEqual(["inspection", "insurance"]);
    expect(open(rows)).toEqual([true, true]);
    expect((await pass(1)).map((r) => r.id)).toEqual(rows.map((r) => r.id));
  });
});
