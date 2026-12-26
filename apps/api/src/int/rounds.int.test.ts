import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { bundledSpecPath } from "../http/spec.ts";
import { Ajv2020 } from "ajv/dist/2020.js";
import pg from "pg";
import { parse } from "yaml";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import { runAutoDispatch } from "../dispatch/auto-dispatch.ts";
import { runOfferTimeouts } from "../dispatch/offer-timeouts.ts";
import { ORIGIN, startDelivery, type Env, type Res } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";

// XA7 (BO-15, A07, DR07, DR08, R202, R301, R302, R304, R503, LIV-07): the ordered rounds, over HTTP against a real database. A round has no
// driver until the dispatcher gives all its waiting stops at once. Fake names, Tunisian-format fake phones.

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let env: Env;
let worker: Db;
let logistics: { id: string; cookie: string };
let agent: { id: string; cookie: string };
let accountant: { id: string; cookie: string };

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
/** The body against the contract's schema of that answer (RV-12): it can fail. */
function contract(path: string, method: string, status: number, body: unknown): void {
  const validate = ajv.compile({
    ...deref(spec.paths[path][method].responses[String(status)]).content["application/json"].schema,
    components: spec.components,
  });
  expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
}

const call = (
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  cookie: string,
  body?: unknown,
  key?: string,
): Promise<Res> =>
  env.app.inject({
    method,
    url,
    remoteAddress: "10.26.0.1",
    payload: body as object | undefined,
    headers: {
      cookie: `session=${cookie}`,
      origin: ORIGIN,
      ...(key ? { "idempotency-key": key } : {}),
    },
  }) as unknown as Promise<Res>;

const startAt = (days = 0) => new Date(env.clock.now + days * DAY).toISOString();
type Stop = { order_id: string; leg: "pickup" | "delivery" };
const pick = (order_id: string): Stop => ({ order_id, leg: "pickup" });
const drop = (order_id: string): Stop => ({ order_id, leg: "delivery" });

const create = (stops: Stop[], o: { name?: string; start_at?: string; key?: string } = {}) =>
  call(
    "POST",
    "/v1/rounds",
    logistics.cookie,
    { name: o.name ?? "Lac", start_at: o.start_at ?? startAt(), stops },
    o.key ?? randomUUID(),
  );
async function made(stops: Stop[], o: { name?: string; start_at?: string } = {}): Promise<Json> {
  const res = await create(stops, o);
  expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
  contract("/v1/rounds", "post", 201, res.json());
  return res.json();
}
async function read(id: string, cookie = logistics.cookie): Promise<Json> {
  const res = await call("GET", `/v1/rounds/${id}`, cookie);
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  contract("/v1/rounds/{id}", "get", 200, res.json());
  return res.json();
}
const update = (round: Json, stops: Stop[], o: Json = {}) =>
  call("PUT", `/v1/rounds/${round.id}`, logistics.cookie, {
    name: round.name,
    start_at: round.start_at,
    revision: round.revision,
    stops,
    ...o,
  });
async function updated(round: Json, stops: Stop[], o: Json = {}): Promise<Json> {
  const res = await update(round, stops, o);
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  contract("/v1/rounds/{id}", "put", 200, res.json());
  return res.json();
}
const give = (round: Json, driverId: string, key = randomUUID()) =>
  call(
    "POST",
    `/v1/rounds/${round.id}/driver`,
    logistics.cookie,
    { driver_id: driverId, revision: round.revision },
    key,
  );
async function given(round: Json, driverId: string): Promise<Json> {
  const res = await give(round, driverId);
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  contract("/v1/rounds/{id}/driver", "post", 200, res.json());
  return res.json();
}
const refused = (res: Res, status: number, name: string, reason: string) => {
  expect(res.statusCode, JSON.stringify(res.json())).toBe(status);
  expect(res.json().fields ?? res.json().error?.fields).toEqual([{ name, reason }]);
};
const states = (round: Json) => (round.stops as Json[]).map((s) => s.state);
const orders = (round: Json) => (round.stops as Json[]).map((s) => s.order_id);

async function driver(): Promise<{ id: string; bearer: string; device: string }> {
  const d = await env.driver();
  await readyDriver(env.q, d.id, { seen: new Date(env.clock.now) });
  return d;
}

/**
 * A `confirmed` order waiting for its pickup, with `n` parcels; `cash` is what the pickup driver collects (R304). Made through the setup's
 * delivery order, then put back to the pickup state.
 */
async function waitingPickup(o: { n?: number; cash?: number } = {}): Promise<string> {
  const d = await env.delivery(holder, {
    n: o.n ?? 1,
    parcelStatus: "to_collect",
    orderStatus: "confirmed",
    missionStatus: "proposed",
  });
  await env.q("delete from core.missions where id = $1", [d.mission]);
  const slot = new Date(env.clock.now + 2 * HOUR);
  await env.q(
    `update core.orders set pickup_slot_start = $2, pickup_slot_end = $3, departure_zone_id = z.a, arrival_zone_id = z.b,
            payment_mode = case when $4::bigint > 0 then 'cashPickup' else payment_mode end,
            total_millimes = case when $4::bigint > 0 then $4::bigint else total_millimes end
       from (select (select id from core.zones order by name limit 1) as a, (select id from core.zones order by name desc limit 1) as b) z
      where core.orders.id = $1`,
    [d.order, slot.toISOString(), new Date(slot.getTime() + 2 * HOUR).toISOString(), o.cash ?? 0],
  );
  return d.order;
}
/** A `picked_up` order whose parcels wait at the depot for a delivery. */
async function waitingDelivery(
  o: { n?: number } = {},
): Promise<{ order: string; parcels: string[] }> {
  const d = await env.delivery(holder, { n: o.n ?? 1, parcelStatus: "at_depot" });
  await env.q("delete from core.missions where id = $1", [d.mission]);
  await env.q(`update core.orders set pickup_slot_start = $2, pickup_slot_end = $3 where id = $1`, [
    d.order,
    new Date(env.clock.now - 3 * HOUR).toISOString(),
    new Date(env.clock.now - HOUR).toISOString(),
  ]);
  return { order: d.order, parcels: d.parcels };
}
/** A driver nobody asks: the owner of the setup's throw-away delivery missions. */
let holder: string;

const missionOf = async (orderId: string, kind = "pickup") =>
  (
    await env.q(
      `select id, driver_id, status, end_reason from core.missions where order_id = $1 and kind = $2
        order by offered_at desc, created_at desc limit 1`,
      [orderId, kind],
    )
  ).rows[0] as Json | undefined;
const count = async (table: string, where = "true", values: unknown[] = []) =>
  Number((await env.q(`select count(*)::int as n from ${table} where ${where}`, values)).rows[0].n);
const audits = async (action: string, id: string) =>
  (
    await env.q(
      "select * from gestion.audit_events where action = $1 and entity = 'round' and entity_id = $2",
      [action, id],
    )
  ).rows as Json[];
const lead = (minutes: number | null) =>
  env.q("update core.pricing_settings set auto_dispatch_lead_minutes = $1", [minutes]);
const auto = () => runAutoDispatch(worker, () => new Date(env.clock.now));
const queueItem = async (orderId: string) => {
  const res = await call("GET", "/v1/dispatch/queue?limit=100", logistics.cookie);
  expect(res.statusCode).toBe(200);
  contract("/v1/dispatch/queue", "get", 200, res.json());
  return (res.json().items as Json[]).find((i) => i.order_id === orderId);
};

beforeAll(async () => {
  env = await startDelivery();
  worker = new Db(env.testDb.url("fastgo_worker"), 2);
  logistics = await env.staff("logistics");
  agent = await env.staff("agent");
  accountant = await env.staff("accountant");
  holder = (await env.driver()).id;
  await env.q("update core.driver_duty set on_duty = false where driver_id = $1", [holder]);
}, 240_000);

afterAll(async () => {
  await worker?.close().catch(() => undefined);
  await env?.stop();
});

beforeEach(async () => {
  await lead(null);
  // nothing of the test before waits or is free to take an order
  await env.q(
    `update core.orders set status = 'canceled' where status in ('received', 'confirmed', 'picked_up', 'in_transit')`,
  );
  await env.q("delete from core.round_stops");
  await env.q("delete from core.rounds");
  await env.q("update core.driver_duty set on_duty = false");
});

describe("BO-15 A07 DR08: writing a round", () => {
  it("BO-15 R301: create keeps the order of the stops, changes no order, and one audit event without a name", async () => {
    const [a, b] = [await waitingPickup(), await waitingPickup()];
    const c = await waitingDelivery();
    const round = await made([pick(b), drop(c.order), pick(a)]);
    expect(orders(round)).toEqual([b, c.order, a]);
    expect(round).toMatchObject({
      status: "unassigned",
      driver: null,
      revision: 1,
      editable: true,
    });
    expect(states(round)).toEqual(["waiting", "waiting", "waiting"]);
    expect(round.stops[0]).toMatchObject({ leg: "pickup", contact_name: "Sami Expéditeur" });
    expect(round.stops[1]).toMatchObject({ contact_name: "Leila Destinataire", parcel_count: 1 });
    expect(await missionOf(a)).toBeUndefined();
    const logged = await audits("roundCreated", round.id);
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged[0])).not.toMatch(/Leila|Sami/);
    const list = await call("GET", "/v1/rounds", agent.cookie);
    contract("/v1/rounds", "get", 200, list.json());
    expect(list.json().items).toEqual([
      expect.objectContaining({ id: round.id, stop_count: 3, waiting_count: 3, done_count: 0 }),
    ]);
    expect((await call("GET", `/v1/rounds?day=2020-01-01`, agent.cookie)).json().items).toEqual([]);
    expect((await queueItem(a))?.round).toMatchObject({ id: round.id, name: "Lac" });
  });

  it("BO-15 R202: the same key answers the same round, once", async () => {
    const a = await waitingPickup();
    const key = randomUUID();
    const at = startAt();
    const first = await create([pick(a)], { key, start_at: at });
    const again = await create([pick(a)], { key, start_at: at });
    expect([first.statusCode, again.statusCode]).toEqual([201, 201]);
    expect(again.json()).toEqual(first.json());
    expect(await count("core.rounds")).toBe(1);
  });

  it("BO-15: every refusal of a create writes nothing", async () => {
    const [a, b] = [await waitingPickup(), await waitingPickup()];
    refused(await create([pick(b), drop(a)]), 409, "stops.1", "notAssignable");
    refused(await create([pick(a)], { start_at: startAt(-1) }), 422, "start_at", "dayOver");
    refused(await create([pick(a)], { start_at: startAt(32) }), 422, "start_at", "tooFar");
    expect((await create([pick(a), pick(a)])).statusCode).toBe(400);
    expect((await create([pick(a)], { name: "   " })).statusCode).toBe(400);
    expect((await create([pick(randomUUID())])).statusCode).toBe(404);
    expect(await count("core.rounds")).toBe(0);
    await made([pick(a)], { start_at: startAt(2) });
    refused(await create([pick(b), pick(a)]), 409, "stops.1", "inAnotherRound");
    expect(await count("core.rounds")).toBe(1);
  });

  it("BO-15 RV-25: reorder, add and remove; the same content again is 200 whatever the revision; an old revision is refused", async () => {
    const [a, b, c] = [await waitingPickup(), await waitingPickup(), await waitingPickup()];
    const round = await made([pick(a), pick(b)]);
    const rowId = async (order: string) =>
      (await env.q("select id from core.round_stops where order_id = $1", [order])).rows[0]?.id;
    const kept = await rowId(a);
    const second = await updated(round, [pick(c), pick(a)], { name: "Marsa" });
    expect(orders(second)).toEqual([c, a]);
    expect(second.revision).toBe(2);
    expect(await rowId(a)).toBe(kept);
    expect((await queueItem(b))?.round).toBeNull();
    const same = await updated(second, [pick(c), pick(a)], { revision: 1 });
    expect(same.revision).toBe(2);
    expect(await audits("roundUpdated", round.id)).toHaveLength(1);
    refused(await update(second, [pick(a)], { revision: 1 }), 409, "round", "roundChanged");
    refused(await update(second, [pick(a)], { start_at: startAt(-1) }), 422, "start_at", "dayOver");
    await made([pick(b)]);
    refused(await update(second, [pick(c), pick(b)]), 409, "stops.1", "inAnotherRound");
    env.clock.now += DAY;
    try {
      expect((await read(round.id)).editable).toBe(false);
      refused(await update(second, [pick(a)]), 409, "round", "roundOver");
      expect((await update(second, [pick(c), pick(a)])).statusCode).toBe(200);
      refused(await give(second, (await driver()).id), 409, "round", "roundOver");
      const gone = await call("DELETE", `/v1/rounds/${round.id}`, logistics.cookie);
      refused(gone, 409, "round", "roundOver");
    } finally {
      env.clock.now -= DAY;
    }
  });

  it("BO-15: cancel only while nothing was given; canceled answers 204 again and 404 elsewhere", async () => {
    const a = await waitingPickup();
    const round = await made([pick(a)]);
    for (let i = 0; i < 2; i++)
      expect((await call("DELETE", `/v1/rounds/${round.id}`, logistics.cookie)).statusCode).toBe(
        204,
      );
    expect(await audits("roundCanceled", round.id)).toHaveLength(1);
    expect((await call("GET", `/v1/rounds/${round.id}`, logistics.cookie)).statusCode).toBe(404);
    expect((await update(round, [pick(a)])).statusCode).toBe(404);
    expect((await give(round, (await driver()).id)).statusCode).toBe(404);
    expect((await call("GET", `/v1/rounds/${round.id}/drivers`, logistics.cookie)).statusCode).toBe(
      404,
    );
    const d = await driver();
    const other = await given(await made([pick(a)]), d.id);
    const res = await call("DELETE", `/v1/rounds/${other.id}`, logistics.cookie);
    refused(res, 409, "round", "roundGiven");
  });

  it("BO-15 DR07 DR08: an agent reads and cannot write; an accountant is 403", async () => {
    const a = await waitingPickup();
    const round = await made([pick(a)]);
    await read(round.id, agent.cookie);
    const body = { name: "X", start_at: startAt(), stops: [pick(a)] };
    for (const who of [agent, accountant]) {
      const key = randomUUID();
      expect((await call("POST", "/v1/rounds", who.cookie, body, key)).statusCode).toBe(403);
      const put = { ...body, revision: 1 };
      expect((await call("PUT", `/v1/rounds/${round.id}`, who.cookie, put)).statusCode).toBe(403);
      expect((await call("DELETE", `/v1/rounds/${round.id}`, who.cookie)).statusCode).toBe(403);
      expect((await call("GET", `/v1/rounds/${round.id}/drivers`, who.cookie)).statusCode).toBe(
        403,
      );
      const giveBody = { driver_id: randomUUID(), revision: 1 };
      expect(
        (await call("POST", `/v1/rounds/${round.id}/driver`, who.cookie, giveBody, randomUUID()))
          .statusCode,
      ).toBe(403);
    }
    expect((await call("GET", "/v1/rounds", accountant.cookie)).statusCode).toBe(403);
    expect((await call("GET", `/v1/rounds/${round.id}`, accountant.cookie)).statusCode).toBe(403);
  });
});

describe("BO-15 R302 R304: giving a round", () => {
  it("BO-15 LIV-07: every waiting stop becomes an accepted mission, delivery codes are made, the driver reads his positions", async () => {
    const [a, b] = [await waitingPickup(), await waitingPickup()];
    const c = await waitingDelivery();
    const d = await driver();
    const round = await made([pick(a), drop(c.order), pick(b)]);
    const key = randomUUID();
    const first = await give(round, d.id, key);
    expect(first.statusCode, JSON.stringify(first.json())).toBe(200);
    const after = first.json();
    contract("/v1/rounds/{id}/driver", "post", 200, after);
    expect((await give(round, d.id, key)).json()).toEqual(after);
    expect(after).toMatchObject({ status: "planned", revision: 2, driver: { driver_id: d.id } });
    expect(states(after)).toEqual(["accepted", "accepted", "accepted"]);
    for (const [order, kind] of [
      [a, "pickup"],
      [b, "pickup"],
      [c.order, "delivery"],
    ] as const)
      expect(await missionOf(order, kind)).toMatchObject({ driver_id: d.id, status: "accepted" });
    expect(await count("core.delivery_codes", "parcel_id = $1", [c.parcels[0]])).toBe(1);
    expect(await audits("roundAssigned", round.id)).toHaveLength(1);
    refused(await give(after, d.id), 409, "round", "nothingToGive");
    refused(await give(after, (await driver()).id), 409, "round", "otherDriver");
    refused(await give(round, d.id), 409, "round", "roundChanged");

    const positions = async () => {
      const res = await env.list(d);
      expect(res.statusCode).toBe(200);
      contract("/v1/missions", "get", 200, res.json());
      for (const m of res.json().items as Json[]) expect(m.round?.start_at).toBe(round.start_at);
      return Object.fromEntries(
        (res.json().items as Json[]).map((m) => [
          m.order_id,
          [m.round?.position, m.round?.stop_count],
        ]),
      );
    };
    expect(await positions()).toEqual({ [a]: [1, 3], [c.order]: [2, 3], [b]: [3, 3] });
    await updated(after, [pick(b), pick(a), drop(c.order)]);
    expect(await positions()).toEqual({ [b]: [1, 3], [a]: [2, 3], [c.order]: [3, 3] });
  });

  it("BO-15 R304: the ceiling counts the stops before it; the second is named and nothing is written", async () => {
    const ceiling = Number(
      (await env.q("select cash_ceiling_b2c_millimes as c from core.pricing_settings")).rows[0].c,
    );
    const cash = Math.floor(ceiling * 0.6);
    const [a, b] = [await waitingPickup({ cash }), await waitingPickup({ cash })];
    const d = await driver();
    const round = await made([pick(a), pick(b)]);
    refused(await give(round, d.id), 422, "stops.1", "cashCeiling");
    expect(await count("core.missions", "order_id in ($1, $2)", [a, b])).toBe(0);
    expect((await read(round.id)).revision).toBe(1);
    refused(await give(round, randomUUID()), 422, "driver_id", "notADriver");
    const off = await driver();
    await env.q("update core.driver_duty set on_duty = false where driver_id = $1", [off.id]);
    refused(await give(round, off.id), 422, "stops.0", "offDuty");
  });

  it("T14 R302 GES-03 BO-15: a round is refused to a driver without a vehicle, and nothing is written", async () => {
    const a = await waitingPickup();
    const d = await driver();
    await env.q("delete from core.vehicles where driver_id = $1", [d.id]);
    const round = await made([pick(a)]);
    refused(await give(round, d.id), 422, "stops.0", "insuranceExpired");
    expect(await count("core.missions", "order_id = $1", [a])).toBe(0);
    expect((await read(round.id)).revision).toBe(1);
  });

  it("BO-15 R302: listRoundDrivers counts the blocked stops per reason, without the reasons of the app", async () => {
    const [a, b] = [await waitingPickup(), await waitingPickup()];
    const d = await driver();
    const off = await driver();
    await env.q("update core.driver_duty set on_duty = false where driver_id = $1", [off.id]);
    await env.q("update core.driver_devices set live_seen_at = null where driver_id = $1", [d.id]);
    const round = await made([pick(a), pick(b)]);
    const res = await call("GET", `/v1/rounds/${round.id}/drivers`, logistics.cookie);
    expect(res.statusCode).toBe(200);
    contract("/v1/rounds/{id}/drivers", "get", 200, res.json());
    const items = res.json().items as Json[];
    expect(items[0]).toMatchObject({ driver_id: d.id, eligible: true, refusals: [] });
    const other = items.find((i) => i.driver_id === off.id)!;
    expect(other.eligible).toBe(false);
    expect(other.refusals).toContainEqual({ reason: "offDuty", stop_count: 2 });
    expect(JSON.stringify(items)).not.toContain("millimes");
  });

  it("BO-15: a single assignment and a round at the same time both answer, no deadlock", async () => {
    for (let i = 0; i < 4; i++) {
      const [a, b] = [await waitingPickup({ cash: 1000 }), await waitingPickup({ cash: 1000 })];
      const d = await driver();
      // the round's order is the reverse of the id order
      const sorted = [a, b].sort().reverse();
      const round = await made(sorted.map(pick));
      const single = call(
        "POST",
        "/v1/dispatch/assignments",
        logistics.cookie,
        { order_id: sorted[0], driver_id: d.id, via: "phone" },
        randomUUID(),
      );
      const [one, all] = await Promise.all([single, give(round, d.id)]);
      // the round always gives what still waits; the single one is made, or refused when the round came first
      expect(all.statusCode, JSON.stringify(all.json())).toBe(200);
      expect([201, 409]).toContain(one.statusCode);
      for (const res of [one, all]) expect(JSON.stringify(res.json())).not.toContain("busy");
    }
  });

  it("BO-15: every order of the round is locked before any cash lock", async () => {
    const [a, b] = [await waitingPickup({ cash: 1000 }), await waitingPickup({ cash: 1000 })];
    const d = await driver();
    const sorted = [a, b].sort();
    // the round would assign the free order first
    const round = await made(sorted.map(pick));
    const other = new pg.Client({ connectionString: env.testDb.url("postgres") });
    await other.connect();
    try {
      await other.query("begin");
      // another writer holds the last order the round would lock
      await other.query("select 1 from core.orders where id = $1 for no key update", [sorted[1]]);
      const pending = give(round, d.id);
      let waiting: number[] = [];
      for (let i = 0; i < 100 && waiting.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
        waiting = (
          await env.q(
            `select pid from pg_stat_activity where wait_event_type = 'Lock' and usename = 'fastgo_app'`,
          )
        ).rows.map((r) => r.pid as number);
      }
      expect(waiting).toHaveLength(1);
      expect(await count("pg_locks", "locktype = 'advisory' and pid = $1", [waiting[0]])).toBe(0);
      await other.query("commit");
      expect((await pending).statusCode).toBe(200);
    } finally {
      await other.query("rollback").catch(() => undefined);
      await other.end();
    }
  });
});

describe("BO-15 R304 #537: the cash of the drivers of a round, read once per driver", () => {
  const ceilingOf = async (segment: "b2b" | "b2c") =>
    Number(
      (await env.q(`select cash_ceiling_${segment}_millimes as c from core.pricing_settings`))
        .rows[0].c,
    );

  /** A live accepted mission of the driver on an order: what `cash_committed` counts. */
  const commits = (driverId: string, orderId: string, kind: "pickup" | "delivery") =>
    env.q(
      `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at)
       values ($1, $2, $3, 'accepted', $4, $4)`,
      [orderId, driverId, kind, new Date(env.clock.now - HOUR).toISOString()],
    );

  /** `millimes` of cash in the driver's open session, collected at `at`. */
  async function holds(driverId: string, segment: "b2b" | "b2c", millimes: number, at: number) {
    const old = await env.delivery(holder, { n: 1, missionStatus: "proposed" });
    await env.q("delete from core.missions where id = $1", [old.mission]);
    const time = new Date(at).toISOString();
    const mission = (
      await env.q(
        `insert into core.missions (order_id, driver_id, kind, status, end_reason, offered_at, accepted_at, finished_at)
         values ($1, $2, 'pickup', 'finished', 'driverRemoved', $3, $3, $3) returning id`,
        [old.order, driverId, time],
      )
    ).rows[0].id as string;
    const session = (
      await env.q(
        `insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', $2) returning id`,
        [driverId, time],
      )
    ).rows[0].id as string;
    await env.q(
      `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, segment, kind, expected_millimes, collected_millimes, collected_at)
       values ($1, $2, $3, $4, $5, 'freight', $6, $6, $7)`,
      [session, driverId, mission, old.order, segment, millimes, time],
    );
  }

  /** A waiting pickup of a merchant (B2B), its freight paid in cash when `cash` > 0. */
  async function merchantPickup(cash: number): Promise<string> {
    const d = await env.delivery(holder, {
      n: 1,
      merchant: true,
      parcelStatus: "to_collect",
      orderStatus: "confirmed",
      missionStatus: "proposed",
    });
    await env.q("delete from core.missions where id = $1", [d.mission]);
    await env.q(
      `update core.orders set departure_zone_id = z.a, arrival_zone_id = z.b, payment_mode = 'cashPickup', total_millimes = $2
         from (select (select id from core.zones order by name limit 1) as a, (select id from core.zones order by name desc limit 1) as b) z
        where core.orders.id = $1`,
      [d.order, cash],
    );
    return d.order;
  }

  it("BO-15 R304: the refusals of each driver are those of cash_offer for each pair", async () => {
    const b2b = await ceilingOf("b2b");
    const b2c = await ceilingOf("b2c");
    const cod = async () => {
      const d = await env.delivery(holder, {
        n: 2,
        merchant: true,
        cods: [Math.floor(b2b * 0.2), Math.floor(b2b * 0.1)],
        parcelStatus: "at_depot",
      });
      await env.q("delete from core.missions where id = $1", [d.mission]);
      return d.order;
    };
    const stops: Stop[] = [
      pick(await waitingPickup({ cash: Math.floor(b2c * 0.6) })),
      pick(await waitingPickup({ cash: Math.floor(b2c * 0.3) })),
      pick(await waitingPickup()),
      pick(await merchantPickup(Math.floor(b2b * 0.5))),
      drop(await cod()),
      drop(await cod()),
      drop((await waitingDelivery()).order),
    ];
    const clean = await driver();
    const full = await driver();
    await holds(full.id, "b2c", Math.floor(b2c * 0.6), env.clock.now);
    const merchantCash = await driver();
    await holds(merchantCash.id, "b2b", Math.floor(b2b * 0.6), env.clock.now);
    const late = await driver();
    await holds(late.id, "b2c", 1000, env.clock.now - 4 * DAY);
    const busy = await driver();
    await commits(busy.id, await waitingPickup({ cash: Math.floor(b2c * 0.5) }), "pickup");
    await commits(busy.id, await merchantPickup(Math.floor(b2b * 0.4)), "pickup");
    // the committed mission is a stop's own order: the other leg counts, the same leg is left out
    const own = await driver();
    const round = await made(stops);
    await commits(own.id, stops[4]!.order_id, "pickup");
    await commits(own.id, stops[1]!.order_id, "pickup");
    const drivers = [clean, full, merchantCash, late, busy, own];

    const at = new Date(env.clock.now).toISOString();
    const orderIds = stops.map((s) => s.order_id);
    const legs = stops.map((s) => s.leg);
    const seen = new Set<string>();
    for (const d of drivers) {
      const pairs = (
        await env.q(
          `select t.ord::int as ord, gestion.cash_offer($1, t.order_id, t.leg, $4) ->> 'blocked' as blocked
             from unnest($2::uuid[], $3::text[]) with ordinality as t (order_id, leg, ord) order by t.ord`,
          [d.id, orderIds, legs, at],
        )
      ).rows as { ord: number; blocked: string | null }[];
      const together = (
        await env.q(
          `select ord::int as ord, blocked from gestion.cash_round_blocked($1, $2, $3, $4) order by ord`,
          [d.id, orderIds, legs, at],
        )
      ).rows as { ord: number; blocked: string | null }[];
      expect(together.filter((r) => r.blocked)).toEqual(pairs.filter((r) => r.blocked));
      for (const p of pairs) if (p.blocked) seen.add(p.blocked);
    }
    // the seed really reaches both refusals
    expect([...seen].sort()).toEqual(["cashCeiling", "cashNotRemitted"]);

    // and the list says the same, stop for stop (the stops still waiting)
    const res = await call("GET", `/v1/rounds/${round.id}/drivers`, logistics.cookie);
    expect(res.statusCode).toBe(200);
    for (const d of drivers) {
      const expected = (
        await env.q(
          `select blocked as reason, count(*)::int as stop_count
             from (select gestion.cash_offer($1, s.order_id, s.leg, $2) ->> 'blocked' as blocked
                     from core.round_stops s where s.round_id = $3 and core.round_stop_state(s.mission_id, s.order_id, s.leg) = 'waiting') x
            where blocked is not null group by blocked order by blocked`,
          [d.id, at, round.id],
        )
      ).rows as Json[];
      const item = (res.json().items as Json[]).find((i) => i.driver_id === d.id)!;
      const cashOnly = (item.refusals as Json[])
        .filter((r) => String(r.reason).startsWith("cash"))
        .sort((x, y) => String(x.reason).localeCompare(String(y.reason)));
      expect(cashOnly).toEqual(expected);
    }
  });

  it(
    "BO-15 R304: 41 drivers and 50 cash stops call cash_offer and cash_committed at most once per stop",
    { timeout: 240_000 },
    async () => {
      const stops: Stop[] = [];
      for (let i = 0; i < 50; i++) stops.push(pick(await waitingPickup({ cash: 20_000 })));
      for (let i = 0; i < 41; i++) await driver();
      const round = await made(stops);
      const c = new pg.Client({ connectionString: env.testDb.url("postgres") });
      await c.connect();
      try {
        await c.query("begin");
        await c.query("set local track_functions = 'all'");
        await c.query(
          "select set_config('app.user_id', $1, true), set_config('app.role', 'logistics', true)",
          [logistics.id],
        );
        const from = Date.now();
        const list = (
          await c.query("select core.round_drivers($1, $2) as j", [
            round.id,
            new Date(env.clock.now).toISOString(),
          ])
        ).rows[0].j as Json[];
        console.log(`round_drivers: ${list.length} drivers, ${Date.now() - from} ms`);
        const calls = Number(
          (
            await c.query(
              `select coalesce(sum(calls), 0)::int as n from pg_stat_xact_user_functions
                where schemaname = 'gestion' and funcname in ('cash_offer', 'cash_committed')`,
            )
          ).rows[0].n,
        );
        expect(list.length).toBeGreaterThanOrEqual(41);
        expect(calls).toBeLessThanOrEqual(stops.length);
      } finally {
        await c.query("rollback").catch(() => undefined);
        await c.end();
      }
    },
  );
});

describe("BO-15: the day of a round and a stop moved to another round", () => {
  it("BO-15 LIV-07: a round is given only on its own Tunis day", async () => {
    const x = await waitingDelivery();
    const round = await made([drop(x.order)], { start_at: startAt(1) });
    refused(await give(round, (await driver()).id), 409, "round", "tooEarly");
    expect(await count("core.missions", "order_id = $1", [x.order])).toBe(0);
    expect(await count("core.delivery_codes", "parcel_id = $1", [x.parcels[0]])).toBe(0);
    env.clock.now += DAY;
    try {
      expect((await given(round, (await driver()).id)).status).toBe("planned");
    } finally {
      env.clock.now -= DAY;
    }
  });

  it("BO-15: a stop that joins a round leaves the other round where it was `gone`", async () => {
    const [a, b, c] = [await waitingPickup(), await waitingPickup(), await waitingPickup()];
    const old = await made([pick(a), pick(b)]);
    const d = await driver();
    let now = await given(await made([pick(c)]), d.id);
    const alone = async (order: string) => {
      const res = await call(
        "POST",
        "/v1/dispatch/assignments",
        logistics.cookie,
        { order_id: order, driver_id: d.id, via: "phone" },
        randomUUID(),
      );
      expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
      return res.json().mission_id as string;
    };
    const takeBack = async (mission: string) => {
      const res = await call(
        "DELETE",
        `/v1/dispatch/assignments?mission_id=${mission}&from=accepted`,
        logistics.cookie,
        undefined,
        randomUUID(),
      );
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    };
    const first = await alone(a);
    now = await updated(now, [pick(c), pick(a)]);
    let left = await read(old.id);
    expect(orders(left)).toEqual([b]);
    // GH-537: the stops moved, so a dialog opened before must not name them by their place
    expect(left.revision).toBe(old.revision + 1);
    await takeBack(first);
    expect(states(await read(now.id))).toEqual(["accepted", "waiting"]);
    expect(orders(await read(old.id))).toEqual([b]);
    expect((await queueItem(a))?.round.id).toBe(now.id);
    // the last stop leaves too: a round with no stop still reads, in the list as well
    await alone(b);
    await updated(now, [pick(c), pick(a), pick(b)]);
    left = await read(old.id);
    expect(left).toMatchObject({ stops: [], status: "unassigned" });
    const list = await call("GET", "/v1/rounds", logistics.cookie);
    contract("/v1/rounds", "get", 200, list.json());
    expect((list.json().items as Json[]).find((r) => r.id === old.id)).toMatchObject({
      stop_count: 0,
      waiting_count: 0,
    });
  });
});

describe("GH-537: a stop taken from a round", () => {
  it("BO-15 RV-25: bumps that round's revision, so a give opened before is refused; a round that lost nothing keeps its own", async () => {
    const [a, b, c] = [await waitingPickup(), await waitingPickup(), await waitingPickup()];
    const old = await made([pick(a), pick(b)]);
    const d = await driver();
    let other = await given(await made([pick(c)]), d.id);
    const gone = await call(
      "POST",
      "/v1/dispatch/assignments",
      logistics.cookie,
      { order_id: a, driver_id: d.id, via: "phone" },
      randomUUID(),
    );
    expect(gone.statusCode, JSON.stringify(gone.json())).toBe(201);
    // a change that takes no stop from it
    other = await updated(other, [pick(c)], { name: "Autre tournée" });
    expect((await read(old.id)).revision).toBe(old.revision);
    await updated(other, [pick(c), pick(a)]);
    expect((await read(old.id)).revision).toBe(old.revision + 1);
    refused(await give(old, d.id), 409, "round", "roundChanged");
  });

  it("BO-15: a writer of the round it takes from, waiting for the same order, deadlocks it once and both end", async () => {
    const [a, c] = [await waitingPickup(), await waitingPickup()];
    const old = await made([pick(a)]);
    const d = await driver();
    const mine = await given(await made([pick(c)]), d.id);
    const gone = await call(
      "POST",
      "/v1/dispatch/assignments",
      logistics.cookie,
      { order_id: a, driver_id: d.id, via: "phone" },
      randomUUID(),
    );
    expect(gone.statusCode, JSON.stringify(gone.json())).toBe(201);
    const other = new pg.Client({ connectionString: env.testDb.url("postgres") });
    await other.connect();
    try {
      await other.query("begin");
      // as a write of the old round: the round first, then its order
      await other.query("select 1 from core.rounds where id = $1 for no key update", [old.id]);
      const pending = update(mine, [pick(c), pick(a)]);
      let waiting = 0;
      for (let i = 0; i < 100 && waiting === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
        waiting = await count(
          "pg_stat_activity",
          "wait_event_type = 'Lock' and usename = 'fastgo_app'",
        );
      }
      expect(waiting).toBe(1);
      // the API waited first, so it is the one Postgres stops; its second try waits for this commit
      await other.query("select 1 from core.orders where id = $1 for no key update", [a]);
      await other.query("commit");
      const res = await pending;
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      expect((await read(old.id)).revision).toBe(old.revision + 1);
    } finally {
      await other.query("rollback").catch(() => undefined);
      await other.end();
    }
  });
});

describe("GES-06 DR36 BO-15: the leave of a driver on a round", () => {
  const day = (n: number) => new Date(env.clock.now + n * DAY + HOUR).toISOString().slice(0, 10);
  const leave = async (driverId: string, from: number, to = from, status = "approved") => {
    const file = (
      await env.q(
        "insert into gestion.staff_files (full_name, account_id, job, status, hired_on, created_at) values ($1, $2, 'driver', 'employee', '2020-01-01', now()) returning id",
        [`Livreur ${driverId}`, driverId],
      )
    ).rows[0].id as string;
    await env.q(
      `insert into gestion.staff_leaves (staff_file_id, kind, first_day, last_day, status, created_at, created_by, decided_at, decided_by)
       values ($1, 'paid', $2, $3, $4, now(), $5, case when $4 <> 'requested' then now() end, case when $4 <> 'requested' then $5::uuid end)`,
      [file, day(from), day(to), status, holder],
    );
  };
  const onLeave = async (round: Json, d: { id: string }) => {
    const res = await call("GET", `/v1/rounds/${round.id}/drivers`, logistics.cookie);
    expect(res.statusCode).toBe(200);
    contract("/v1/rounds/{id}/drivers", "get", 200, res.json());
    return (res.json().items as Json[]).find((i) => i.driver_id === d.id) as Json;
  };

  it("GES-06: on_leave for an approved leave on the round's day or today if later, and the round is still given", async () => {
    const today = await made([pick(await waitingPickup())]);
    const next = await made([pick(await waitingPickup())], { start_at: startAt(1) });
    const [now, tomorrow, asked, no] = [
      await driver(),
      await driver(),
      await driver(),
      await driver(),
    ];
    await leave(now.id, 0);
    await leave(tomorrow.id, 1, 2);
    await leave(asked.id, 0, 1, "requested");
    await leave(no.id, 0, 1, "refused");
    expect(await onLeave(today, now)).toMatchObject({
      on_leave: true,
      eligible: true,
      refusals: [],
    });
    expect(await onLeave(next, now)).toMatchObject({ on_leave: false });
    expect(await onLeave(today, tomorrow)).toMatchObject({ on_leave: false });
    expect(await onLeave(next, tomorrow)).toMatchObject({ on_leave: true, eligible: true });
    for (const d of [asked, no]) expect(await onLeave(today, d)).toMatchObject({ on_leave: false });
    // a round of a day already past is judged today
    await env.q("update core.rounds set start_at = $2 where id = $1", [next.id, startAt(-1)]);
    expect(await onLeave(next, now)).toMatchObject({ on_leave: true });
    expect((await given(today, now.id)).status).toBe("planned");
  });
});

describe("BO-15: where a stop stands", () => {
  it("BO-15 R502: a pickup made is `done`, a failed one `failed`, and the round goes on", async () => {
    const [a, b] = [await waitingPickup(), await waitingPickup()];
    const d = await driver();
    const round = await given(await made([pick(a), pick(b)]), d.id);
    const arrive = async (order: string) => {
      const m = (await missionOf(order))!.id as string;
      expect((await env.event(d, m, { type: "arrived" })).statusCode).toBe(200);
      return m;
    };
    const first = await arrive(a);
    let now = await read(round.id);
    expect(states(now)).toEqual(["arrived", "accepted"]);
    expect(now.status).toBe("inProgress");
    refused(await update(now, [pick(b)]), 409, "stops", "stopStarted");
    const barcode = (await env.q("select barcode from core.parcels where order_id = $1", [a]))
      .rows[0].barcode as string;
    expect((await env.event(d, first, { type: "pickedUp", parcels: [barcode] })).statusCode).toBe(
      200,
    );
    const second = await arrive(b);
    const photo = await env.photo(d.id, second);
    const failed = await env.event(d, second, {
      type: "pickupFailed",
      reason_code: "recipientAbsent",
      photo_id: photo,
    });
    expect(failed.statusCode, JSON.stringify(failed.json())).toBe(200);
    now = await read(round.id);
    expect(states(now)).toEqual(["done", "failed"]);
    expect(now.status).toBe("done");
    expect(now.stops[0].ended_at).not.toBeNull();
    // the delivery that follows the pickup joins the round once the driver has it
    const next = (await missionOf(a, "delivery"))!;
    expect(next).toMatchObject({ status: "proposed", driver_id: d.id });
    refused(await update(now, [pick(a), drop(a), pick(b)]), 409, "stops.1", "notAssignable");
    expect((await env.accept(d, next.id)).statusCode).toBe(200);
    const joined = await updated(now, [pick(a), drop(a), pick(b)]);
    expect(states(joined)).toEqual(["done", "accepted", "failed"]);
    const list = await env.list(d);
    expect(list.json().items[0].round).toMatchObject({ position: 2, stop_count: 3 });
  });

  it("BO-15 R402 R501: a delivery handed over is `done`, a failed one `failed`", async () => {
    const x = await waitingDelivery();
    const y = await waitingDelivery();
    const d = await driver();
    const round = await given(await made([drop(x.order), drop(y.order)]), d.id);
    const arrive = async (order: string) => {
      const m = (await missionOf(order, "delivery"))!.id as string;
      expect((await env.event(d, m, { type: "arrived" })).statusCode).toBe(200);
      return m;
    };
    await arrive(x.order);
    const code = (await env.codesOf(x.order))[0]!;
    const handed = await env.proof(d, x.parcels[0]!, env.proofBody(code));
    expect(handed.statusCode, JSON.stringify(handed.json())).toBe(200);
    const second = await arrive(y.order);
    const failed = await env.event(d, second, {
      type: "deliveryFailed",
      parcels: [
        {
          parcel_id: y.parcels[0],
          reason_code: "recipientAbsent",
          photo_id: await env.photo(d.id, second),
          offline_failed_attempts: 0,
        },
      ],
    });
    expect(failed.statusCode, JSON.stringify(failed.json())).toBe(200);
    expect(states(await read(round.id))).toEqual(["done", "failed"]);
  });

  it("BO-15 R303: a stop given elsewhere is `gone`; taken back by staff it waits again", async () => {
    const [a, b] = [await waitingPickup(), await waitingPickup()];
    const round = await made([pick(a), pick(b)]);
    const d = await driver();
    const res = await call(
      "POST",
      "/v1/dispatch/assignments",
      logistics.cookie,
      { order_id: a, driver_id: d.id, via: "phone" },
      randomUUID(),
    );
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    let now = await read(round.id);
    expect(states(now)).toEqual(["gone", "waiting"]);
    const summary = (await call("GET", "/v1/rounds", logistics.cookie)).json().items[0];
    expect(summary).toMatchObject({ stop_count: 1, waiting_count: 1 });
    const removed = await call(
      "DELETE",
      `/v1/dispatch/assignments?mission_id=${res.json().mission_id}&from=accepted`,
      logistics.cookie,
      undefined,
      randomUUID(),
    );
    expect(removed.statusCode).toBe(200);
    now = await read(round.id);
    expect(states(now)).toEqual(["waiting", "waiting"]);
  });

  it("BO-15: a stop taken back and given again to the round's driver outside the round is linked again by a change", async () => {
    const [a, b] = [await waitingPickup(), await waitingPickup()];
    const d = await driver();
    const round = await given(await made([pick(a), pick(b)]), d.id);
    const taken = await call(
      "DELETE",
      `/v1/dispatch/assignments?mission_id=${(await missionOf(a))!.id}&from=accepted`,
      logistics.cookie,
      undefined,
      randomUUID(),
    );
    expect(taken.statusCode).toBe(200);
    const again = await call(
      "POST",
      "/v1/dispatch/assignments",
      logistics.cookie,
      { order_id: a, driver_id: d.id, via: "phone" },
      randomUUID(),
    );
    expect(again.statusCode).toBe(201);
    let now = await read(round.id);
    expect(states(now)).toEqual(["gone", "accepted"]);
    now = await updated(now, [pick(b), pick(a)]);
    expect(states(now)).toEqual(["accepted", "accepted"]);
  });

  it("BO-15 R302 R303: automatic dispatch leaves a held order alone, and takes it again once the round is canceled or its day is over", async () => {
    const [a, b] = [await waitingPickup(), await waitingPickup()];
    const round = await made([pick(a)]);
    await made([pick(b)]);
    await lead(600);
    const d = await driver();
    await auto();
    await runOfferTimeouts(worker, () => new Date(env.clock.now));
    expect(await count("core.missions", "order_id in ($1, $2)", [a, b])).toBe(0);
    expect((await queueItem(a))?.auto_dispatch).toBe("manual");
    expect((await call("DELETE", `/v1/rounds/${round.id}`, logistics.cookie)).statusCode).toBe(204);
    await auto();
    expect(await missionOf(a)).toMatchObject({ driver_id: d.id, status: "proposed" });
    expect(await missionOf(b)).toBeUndefined();
    // the day of the other round is over
    env.clock.now += DAY;
    try {
      await env.q(
        "update core.orders set pickup_slot_start = $2, pickup_slot_end = $3 where id = $1",
        [b, startAt(), new Date(env.clock.now + HOUR).toISOString()],
      );
      await env.q(
        "update core.missions set status = 'finished', end_reason = 'withdrawn' where order_id = $1",
        [a],
      );
      await readyDriver(env.q, d.id, { seen: new Date(env.clock.now) });
      await auto();
      expect(await missionOf(b)).toMatchObject({ status: "proposed" });
    } finally {
      env.clock.now -= DAY;
    }
  });
});

describe("BO-15 A07 R303: a refused or expired app offer of an order that waits in a round", () => {
  /** The dispatcher offers it in the app while it waits in the round. */
  async function offered(orderId: string, driverId: string): Promise<string> {
    const res = await call(
      "POST",
      "/v1/dispatch/assignments",
      logistics.cookie,
      { order_id: orderId, driver_id: driverId, via: "app" },
      randomUUID(),
    );
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    return res.json().mission_id as string;
  }
  const refuse = async (d: { bearer: string }, mission: string) => {
    const res = await env.app.inject({
      method: "POST",
      url: `/v1/missions/${mission}/refuse`,
      remoteAddress: "10.26.0.1",
      payload: { reason: "trop loin" },
      headers: { authorization: `Bearer ${d.bearer}` },
    });
    expect(res.statusCode, res.body).toBe(200);
  };
  const timeouts = (s = 0) => runOfferTimeouts(worker, () => new Date(env.clock.now + s * 1000));
  const openMissions = (orderId: string) =>
    count("core.missions", "order_id = $1 and status = 'proposed' and end_reason is null", [
      orderId,
    ]);

  beforeEach(async () => {
    await env.q("update core.pricing_settings set mission_offer_seconds = 120");
    // the offers of the test before never expire in this one
    await env.q("update core.missions set expires_at = null where status = 'proposed'");
  });

  it("BO-15 R303: refused, it goes to the next driver; the next one accepts: the stop is gone and the round still gives its other stops", async () => {
    const [a, b] = [await waitingPickup(), await waitingPickup()];
    let round = await made([pick(a), pick(b)]);
    const first = await driver();
    const next = await driver();
    await refuse(first, await offered(a, first.id));
    expect(states(await read(round.id))).toEqual(["waiting", "waiting"]);
    await lead(600);
    expect((await queueItem(a))?.auto_dispatch).toBe("searching");
    expect((await queueItem(b))?.auto_dispatch).toBe("manual");
    await lead(null);
    expect(await timeouts()).toMatchObject({ reoffered: 1 });
    const m = (await missionOf(a))!;
    expect(m).toMatchObject({ driver_id: next.id, status: "proposed" });
    expect(await openMissions(b)).toBe(0);
    const res = await env.app.inject({
      method: "POST",
      url: `/v1/missions/${m.id as string}/accept`,
      remoteAddress: "10.26.0.1",
      headers: { authorization: `Bearer ${next.bearer}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    round = await read(round.id);
    expect(states(round)).toEqual(["gone", "waiting"]);
    const d = await driver();
    expect(states(await given(round, d.id))).toEqual(["gone", "accepted"]);
  });

  it("BO-15 R303: an offer that expires goes to the next driver as well", async () => {
    const a = await waitingPickup();
    await made([pick(a)]);
    const first = await driver();
    const next = await driver();
    await offered(a, first.id);
    expect(await timeouts(121)).toMatchObject({ expired: 1, reoffered: 1 });
    expect(await missionOf(a)).toMatchObject({ driver_id: next.id, status: "proposed" });
  });

  it("BO-15 R303: during a pause, an order its round lets go alerts ten minutes after that, not at once", async () => {
    await lead(600);
    const a = await waitingPickup();
    // of tomorrow: this test moves 40 minutes ahead, and late in the evening a round of today would be over by then
    const round = await made([pick(a)], { start_at: startAt(1) });
    const pause = await call("POST", "/v1/dispatch/pauses", logistics.cookie);
    expect(pause.statusCode).toBe(200);
    const pass = (s: number) =>
      runAutoDispatch(worker, () => new Date(env.clock.now + s * 1000)).then(() =>
        count("gestion.staff_alerts", "kind = 'noDriverFound' and entity_id = $1::text", [a]),
      );
    try {
      expect(await pass(0)).toBe(0);
      expect(await pass(1800)).toBe(0);
      expect((await call("DELETE", `/v1/rounds/${round.id}`, logistics.cookie)).statusCode).toBe(
        204,
      );
      expect(await pass(1801)).toBe(0);
      expect(await pass(2400)).toBe(0);
      expect(await pass(2401)).toBe(1);
    } finally {
      await env.q("delete from core.auto_dispatch_pauses");
      await lead(null);
    }
  });

  it("BO-15 R303: an order refused before it joined the round stays held", async () => {
    const a = await waitingPickup();
    const first = await driver();
    await refuse(first, await offered(a, first.id));
    await made([pick(a)]);
    await driver();
    expect(await timeouts()).toMatchObject({ reoffered: 0 });
    await lead(600);
    await auto();
    expect((await queueItem(a))?.auto_dispatch).toBe("manual");
    expect(await openMissions(a)).toBe(0);
  });

  it("BO-15 R303: an offer the dispatcher took back leaves the order held, and manual", async () => {
    const a = await waitingPickup();
    await made([pick(a)]);
    const first = await driver();
    await driver();
    const mission = await offered(a, first.id);
    const taken = await call(
      "DELETE",
      `/v1/dispatch/assignments?mission_id=${mission}&from=proposed`,
      logistics.cookie,
      undefined,
      randomUUID(),
    );
    expect(taken.statusCode).toBe(200);
    await lead(600);
    expect(await timeouts()).toMatchObject({ reoffered: 0 });
    await auto();
    expect((await queueItem(a))?.auto_dispatch).toBe("manual");
    expect(await openMissions(a)).toBe(0);
  });
});
