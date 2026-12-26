import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import { runOfferTimeouts } from "../dispatch/offer-timeouts.ts";
import { PROVISIONAL } from "../provisional.ts";
import { type Env, type Res, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";

// #436 (a validated loss ends the delivery mission) and #437 (R501, R503: a waiting delivery is offered again). Fake names, fake phones.

let env: Env;
let workerDb: Db;
/** One pass of the worker at the API clock: the expiry, then each offer to make again in its own transaction. */
const workerPass = () => runOfferTimeouts(workerDb, () => new Date(env.iso()));

beforeAll(async () => {
  env = await startDelivery();
  workerDb = new Db(env.url("fastgo_worker"), 2);
}, 240_000);
afterAll(async () => {
  await workerDb?.close();
  await env?.stop();
});

type D = { id: string; bearer: string };
type S = { id: string; cookie: string };

const post = (s: S, url: string, payload: unknown): Promise<Res> =>
  env.app.inject({
    method: "POST",
    url,
    remoteAddress: "10.37.0.1",
    payload: payload as object,
    headers: { cookie: `session=${s.cookie}`, origin: ORIGIN, "idempotency-key": randomUUID() },
  }) as unknown as Promise<Res>;
const ok = <T extends Res>(res: T, status = 200): T => {
  expect(res.statusCode, JSON.stringify(res.json())).toBe(status);
  return res;
};
const mission = (id: string) =>
  env.one(
    "select status, end_reason, finished_at, kind, driver_id, accepted_at from core.missions where id = $1",
    [id],
  );
const parcel = (id: string) =>
  env.one("select status, attempts from core.parcels where id = $1", [id]);
const orderStatus = async (id: string) =>
  (await env.one("select status from core.orders where id = $1", [id])).status as string;

/** A loss declared by one Operations account and validated by another, through the API (R1). */
async function lose(parcelId: string, from: string) {
  const declarer = await env.staff("operations");
  const validator = await env.staff("operations");
  const declared = ok(
    await post(declarer, `/v1/parcels/${parcelId}/loss-declarations`, {
      from,
      reason: "Introuvable au dépôt",
    }),
    201,
  );
  ok(await post(validator, `/v1/loss-declarations/${declared.json().id}/validate`, { from }));
}
const offDuty = (d: D): Promise<Res> =>
  env.app.inject({
    method: "PUT",
    url: "/v1/driver/duty",
    remoteAddress: "127.0.0.1",
    payload: { on_duty: false },
    headers: { authorization: `Bearer ${d.bearer}` },
  }) as unknown as Promise<Res>;

/** An arrived delivery mission, `n` parcels `in_transit`. */
async function arrived(n: number, o: { merchant?: boolean; cods?: number[] } = {}) {
  const d = await env.driver();
  return { d, ...(await env.arrivedWithCodes(d, n, o)) };
}
/** The driver fails the delivery of these parcels (LIV-07). */
async function fail(d: D, m: string, parcels: string[]) {
  const entries = [];
  for (const parcel_id of parcels)
    entries.push({
      parcel_id,
      reason_code: "recipientAbsent",
      photo_id: await env.photo(d.id, m),
      offline_failed_attempts: 0,
    });
  return ok(await env.event(d, m, { type: "deliveryFailed", parcels: entries }));
}
/** A driver the dispatcher can offer a mission to, at the test clock. */
async function available(o: Parameters<typeof readyDriver>[2] = {}) {
  const d = await env.driver();
  await readyDriver(env.q, d.id, { seen: env.iso(), ...o });
  return d;
}
const retry = async (parcelId: string) =>
  ok(
    await post(await env.staff("operations"), `/v1/parcels/${parcelId}/retry`, {
      from: "delivery_failed",
    }),
  );
const assign = async (
  order: string,
  driver: D,
  extra: Record<string, unknown> = {},
  by?: Awaited<ReturnType<Env["staff"]>>,
) =>
  post(by ?? (await env.staff("logistics")), "/v1/dispatch/assignments", {
    order_id: order,
    driver_id: driver.id,
    ...extra,
  });
/** The driver arrives and hands the parcel over with the code now on the recipient link. */
async function handOver(d: D, m: string, parcelId: string, code: string) {
  env.clock.now += 10 * 60_000;
  ok(await env.event(d, m, { type: "arrived" }));
  return env.proof(d, parcelId, env.proofBody(code));
}

describe("#436 a validated loss ends the delivery mission that has nothing left to deliver", () => {
  it("#436 the only parcel lost: the mission is finished with one status event, and the driver can go off duty", async () => {
    const { d, mission: m, parcels } = await arrived(1);
    await lose(parcels[0]!, "in_transit");
    expect(await mission(m)).toMatchObject({ status: "finished", end_reason: null });
    expect((await mission(m)).finished_at).not.toBeNull();
    const events = await env.q(
      `select from_status, to_status from core.status_events where subject_type = 'mission' and subject_id = $1 and to_status = 'finished'`,
      [m],
    );
    expect(events.rows).toEqual([{ from_status: "arrived", to_status: "finished" }]);
    ok(await offDuty(d));
  });

  it("#436 one parcel of two lost, the other still in_transit: the mission stays arrived", async () => {
    const { mission: m, parcels } = await arrived(2);
    await lose(parcels[0]!, "in_transit");
    expect(await mission(m)).toMatchObject({ status: "arrived", finished_at: null });
  });
});

describe("#437 R501 R503 a failed delivery gets its second try", () => {
  it("#437 T12 failed, retried, assigned again, accepted and handed over with the NEW code: the order is delivered", async () => {
    const { d, mission: m, order, parcels } = await arrived(1);
    const p = parcels[0]!;
    const salt = async () =>
      (await env.one("select offline_salt from core.delivery_codes where parcel_id = $1", [p]))
        .offline_salt as Buffer;
    const first = await salt();
    await fail(d, m, [p]);
    await retry(p);
    const next = await available();
    const assigned = ok(await assign(order, next), 201);
    expect(assigned.json()).toMatchObject({ kind: "delivery", status: "proposed" });
    const m2 = assigned.json().mission_id as string;
    ok(await env.accept(next, m2));
    expect((await salt()).equals(first)).toBe(false);
    const [code] = await env.codesOf(order);
    ok(await handOver(next, m2, p, code!));
    expect(await parcel(p)).toMatchObject({ status: "handed_over" });
    expect(await orderStatus(order)).toBe("delivered");
    expect(await mission(m2)).toMatchObject({ status: "finished" });
  });
});

// ---- helpers for the rest of the matrix --------------------------------------------------------------------------------------------------

const GOOD = "4821";
/** The other drivers of earlier tests go off duty, so a ranking only sees the drivers this test made. */
const onlyNewDrivers = () => env.q("update core.driver_duty set on_duty = false where on_duty");
/** The delivery zone (the recipient's) and the pickup zone of an order. */
const zonesOf = (order: string) =>
  env.one(
    `select pz.id as pickup, pz.name as pickup_name, dz.id as arrival, dz.name as arrival_name
       from core.orders o join core.addresses pa on pa.id = o.pickup_address_id join core.zones pz on pz.id = pa.zone_id
       join core.recipients r on r.id = o.recipient_id join core.addresses da on da.id = r.address_id join core.zones dz on dz.id = da.zone_id
      where o.id = $1`,
    [order],
  );
const rows = async (text: string, values: unknown[] = []) => (await env.q(text, values)).rows;
const cashEntries = (order: string) =>
  rows(
    `select mission_id, driver_id, parcel_id, kind, collected_millimes::int as millimes from gestion.cash_entries where order_id = $1
      order by kind, collected_millimes`,
    [order],
  );
const payCashDelivery = (order: string, total = 12_000) =>
  env.q("update core.orders set payment_mode = 'cashDelivery', total_millimes = $2 where id = $1", [
    order,
    total,
  ]);
/** A pickup window on the order: the queue only shows orders that have one. */
const slotted = (order: string) =>
  env.q(
    `update core.orders set pickup_slot_start = '2026-11-20T08:00:00Z', pickup_slot_end = '2026-11-20T10:00:00Z' where id = $1`,
    [order],
  );
type Item = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
async function queue(query = "?limit=100") {
  return ok(
    await env.staffGet(await env.staff("logistics"), `/v1/dispatch/queue${query}`),
  ).json() as {
    items: Item[];
    next_cursor: string | null;
    counts: { waiting: number };
  };
}
const queued = async (order: string) => (await queue()).items.find((i) => i.order_id === order);
const driversFor = async (order: string) =>
  env.staffGet(await env.staff("logistics"), `/v1/dispatch/drivers?order_id=${order}`);
const get = (d: D, url: string): Promise<Res> =>
  env.app.inject({
    method: "GET",
    url,
    remoteAddress: "127.0.0.1",
    headers: { authorization: `Bearer ${d.bearer}` },
  }) as unknown as Promise<Res>;
const refuse = (d: D, m: string): Promise<Res> =>
  env.app.inject({
    method: "POST",
    url: `/v1/missions/${m}/refuse`,
    remoteAddress: "127.0.0.1",
    payload: { reason: "indisponible" },
    headers: { authorization: `Bearer ${d.bearer}` },
  }) as unknown as Promise<Res>;
const reasonsOf = (res: Res) => [
  res.statusCode,
  res.json().error?.fields?.[0]?.name,
  res.json().error?.fields?.[0]?.reason,
];
/** An order whose only parcel failed once and was retried: it waits for its second delivery. */
async function waiting() {
  const first = await arrived(1);
  await slotted(first.order);
  await fail(first.d, first.mission, first.parcels);
  await retry(first.parcels[0]!);
  return first;
}
const active = async (order: string) =>
  rows(
    "select id, driver_id, status from core.missions where order_id = $1 and kind = 'delivery' and status in ('proposed', 'accepted', 'arrived') and end_reason is null",
    [order],
  );

describe("#436 T27 the cash already in the driver's hand when staff end the mission", () => {
  it("#436 T27 one parcel handed over with its COD, then the other lost: the COD and the cashDelivery freight are in the session exactly once", async () => {
    const {
      d,
      mission: m,
      order,
      parcels,
    } = await arrived(2, {
      merchant: true,
      cods: [30_000, 20_000],
    });
    await payCashDelivery(order);
    for (const p of parcels) await env.setCode(p, GOOD);
    ok(await env.proof(d, parcels[0]!, env.proofBody(GOOD)));
    expect(await cashEntries(order)).toEqual([]);
    await lose(parcels[1]!, "in_transit");
    expect(await mission(m)).toMatchObject({ status: "finished", end_reason: null });
    expect(await cashEntries(order)).toEqual([
      { mission_id: m, driver_id: d.id, parcel_id: parcels[0], kind: "cod", millimes: 30_000 },
      { mission_id: m, driver_id: d.id, parcel_id: null, kind: "freight", millimes: 12_000 },
    ]);
    const session = ok(await get(d, "/v1/cash-sessions")).json().items[0];
    expect(session.expected.total_millimes).toBe(42_000);
    expect(await orderStatus(order)).toBe("partially_delivered");
  });

  it("R607 T14 the second mission of a partly delivered cashDelivery order: one parcel, its COD only, no freight to collect again", async () => {
    const {
      d,
      mission: m,
      order,
      parcels,
    } = await arrived(2, {
      merchant: true,
      cods: [30_000, 20_000],
    });
    await payCashDelivery(order);
    for (const p of parcels) await env.setCode(p, GOOD);
    ok(await env.proof(d, parcels[0]!, env.proofBody(GOOD)));
    await fail(d, m, [parcels[1]!]);
    await retry(parcels[1]!);
    const next = await available();
    const m2 = ok(await assign(order, next), 201).json().mission_id as string;
    const offer = ok(await get(next, "/v1/missions")).json().items[0];
    expect([offer.id, offer.parcels.count, offer.cash_to_collect_millimes]).toEqual([
      m2,
      1,
      20_000,
    ]);
    const accepted = ok(await env.accept(next, m2)).json();
    expect([accepted.parcels.count, accepted.cash_to_collect_millimes]).toEqual([1, 20_000]);
    expect(accepted.parcels.items.map((i: Item) => i.parcel_id)).toEqual([parcels[1]]);
    await env.setCode(parcels[1]!, GOOD);
    ok(await handOver(next, m2, parcels[1]!, GOOD));
    expect((await cashEntries(order)).map((e) => [e.mission_id, e.kind, e.millimes])).toEqual([
      [m2, "cod", 20_000],
      [m, "cod", 30_000],
      [m, "freight", 12_000],
    ]);
  });
});

describe("#436 the internal cash and mission functions", () => {
  it("#436 nobody but the order writer may record a driver's cash for them, and no login may end a mission directly", async () => {
    const r = await env.one(
      `select has_function_privilege('fastgo_order_writer', 'gestion.record_cash_apply(uuid,uuid,timestamptz,jsonb)', 'execute') as writer,
              has_function_privilege('fastgo_app', 'gestion.record_cash_apply(uuid,uuid,timestamptz,jsonb)', 'execute') as app,
              has_function_privilege('fastgo_driver_writer', 'gestion.record_cash_apply(uuid,uuid,timestamptz,jsonb)', 'execute') as driver,
              has_function_privilege('fastgo_app', 'core.close_empty_delivery(uuid,timestamptz,uuid)', 'execute') as close_app,
              has_function_privilege('fastgo_worker', 'core.close_empty_delivery(uuid,timestamptz,uuid)', 'execute') as close_worker`,
    );
    expect(r).toEqual({
      writer: true,
      app: false,
      driver: false,
      close_app: false,
      close_worker: false,
    });
  });
});

describe("#436 a delivery offer with nothing left to take is withdrawn", () => {
  it("#436 a proposed delivery: it stays while one parcel is ready, and is withdrawn when the last one is lost", async () => {
    const d = await env.driver();
    const o = await env.delivery(d.id, { n: 2 });
    await lose(o.parcels[0]!, "taken");
    expect(await mission(o.mission)).toMatchObject({ status: "proposed", end_reason: null });
    await lose(o.parcels[1]!, "taken");
    expect(await mission(o.mission)).toMatchObject({ status: "finished", end_reason: "withdrawn" });
    expect(await cashEntries(o.order)).toEqual([]);
  });

  it("#436 T42 a proposed delivery whose last parcel is returned is withdrawn; the order keeps no waiting delivery", async () => {
    const { order, parcels } = await waiting();
    const m2 = ok(await assign(order, await available()), 201).json().mission_id as string;
    ok(
      await post(await env.staff("operations"), `/v1/parcels/${parcels[0]}/return`, {
        from: "at_depot",
        reason: "Refusé par le destinataire",
      }),
    );
    expect(await mission(m2)).toMatchObject({ status: "finished", end_reason: "withdrawn" });
    expect(await queued(order)).toBeUndefined();
  });
});

describe("R501 T18 no third attempt", () => {
  const alertsOf = (order: string) =>
    rows(
      `select kind, rule, recipient_role, details, dedupe_key from gestion.staff_alerts where entity_id = $1 and kind = 'attemptsExhausted'`,
      [order],
    );

  it("R501 the maximum is the order's column: no function of the database still reads a fixed one", async () => {
    const r = await env.one(
      "select count(*)::int as n from pg_proc where prosrc like '%delivery_attempts_max()%' or proname = 'delivery_attempts_max'",
    );
    expect(r.n).toBe(0);
  });

  it("R501 T18 failed twice: one attemptsExhausted alert, retry 422, assignment and drivers list 409", async () => {
    const { order, parcels } = await waiting();
    const p = parcels[0]!;
    expect(await alertsOf(order)).toEqual([]);
    const next = await available();
    const m2 = ok(await assign(order, next), 201).json().mission_id as string;
    ok(await env.accept(next, m2));
    env.clock.now += 10 * 60_000;
    ok(await env.event(next, m2, { type: "arrived" }));
    await fail(next, m2, [p]);
    expect(await alertsOf(order)).toEqual([
      {
        kind: "attemptsExhausted",
        rule: "R501",
        recipient_role: "agent",
        details: { parcel_id: p, attempts: 2 },
        dedupe_key: `R501:parcel:${p}`,
      },
    ]);
    const again = await post(await env.staff("operations"), `/v1/parcels/${p}/retry`, {
      from: "delivery_failed",
    });
    expect(again.statusCode).toBe(422);
    const other = await available();
    expect(reasonsOf(await assign(order, other))).toEqual([409, "order", "notAssignable"]);
    expect(reasonsOf(await driversFor(order))).toEqual([409, "order", "notAssignable"]);
    expect(await queued(order)).toBeUndefined();
  });

  it("R501 a parcel lost and found after two failures is at the depot with no attempt left: 409", async () => {
    const { d, mission: m, order, parcels } = await arrived(2);
    const [p1] = parcels as [string, string];
    await fail(d, m, parcels);
    await retry(p1);
    const next = await available();
    const m2 = ok(await assign(order, next), 201).json().mission_id as string;
    ok(await env.accept(next, m2));
    env.clock.now += 10 * 60_000;
    ok(await env.event(next, m2, { type: "arrived" }));
    await fail(next, m2, [p1]);
    await lose(p1, "delivery_failed");
    ok(await post(await env.staff("operations"), `/v1/parcels/${p1}/found`, { from: "lost" }));
    expect(await parcel(p1)).toEqual({ status: "at_depot", attempts: 2 });
    expect(reasonsOf(await assign(order, await available()))).toEqual([
      409,
      "order",
      "notAssignable",
    ]);
  });

  it("H4 a parcel found on a lost order is not assignable: a final order stays final", async () => {
    const { order, parcels } = await arrived(1);
    await lose(parcels[0]!, "in_transit");
    ok(
      await post(await env.staff("operations"), `/v1/parcels/${parcels[0]}/found`, {
        from: "lost",
      }),
    );
    expect(await orderStatus(order)).toBe("lost");
    expect(reasonsOf(await assign(order, await available()))).toEqual([
      409,
      "order",
      "notAssignable",
    ]);
  });
});

describe("R303 R503 T12 offers of a waiting delivery", () => {
  it("#437 the driver refuses the first delivery offer: the order is queued for delivery, another driver takes it and delivers", async () => {
    const d = await env.driver();
    const o = await env.delivery(d.id, { n: 1 });
    await slotted(o.order);
    ok(await refuse(d, o.mission));
    const item = await queued(o.order);
    expect(item).toMatchObject({
      leg: "delivery",
      delivery_slot: null,
      parcel_count: 1,
      refusals: 1,
      departure: { zone_name: (await zonesOf(o.order)).pickup_name },
      arrival: { zone_name: (await zonesOf(o.order)).arrival_name },
    });
    const next = await available();
    expect(
      ok(await driversFor(o.order))
        .json()
        .items.map((i: Item) => i.driver_id),
    ).toContain(next.id);
    const m2 = ok(await assign(o.order, next), 201).json().mission_id as string;
    expect(await queued(o.order)).toBeUndefined();
    expect(reasonsOf(await driversFor(o.order))).toEqual([409, "order", "alreadyAssigned"]);
    expect(reasonsOf(await assign(o.order, await available()))).toEqual([
      409,
      "order",
      "alreadyAssigned",
    ]);
    ok(await env.accept(next, m2));
    const [code] = await env.codesOf(o.order);
    ok(await handOver(next, m2, o.parcels[0]!, code!));
    expect(await orderStatus(o.order)).toBe("delivered");
  });

  it("R303 an app offer of a delivery expires: it goes to the next driver, never back to the one who let it end", async () => {
    await onlyNewDrivers();
    const { order } = await waiting();
    const a = await available();
    const first = ok(await assign(order, a), 201).json();
    const b = await available();
    env.clock.now += 121_000;
    await workerPass();
    expect((await mission(first.mission_id)).status).toBe("expired");
    expect(await active(order)).toMatchObject([{ driver_id: b.id, status: "proposed" }]);
    // b lets it end too: nobody is left, the order goes back to the queue with its two refusals
    env.clock.now += 121_000;
    await workerPass();
    expect(await active(order)).toEqual([]);
    expect(await queued(order)).toMatchObject({ leg: "delivery", refusals: 2 });
  });

  it("R303 three refused delivery offers raise one missionRefusals alert for this series", async () => {
    await onlyNewDrivers();
    const { order } = await waiting();
    for (let i = 0; i < 3; i++) {
      const d = await available();
      const m = ok(await assign(order, d), 201).json().mission_id as string;
      ok(await refuse(d, m));
      await onlyNewDrivers();
    }
    await workerPass();
    await workerPass();
    expect(
      await rows(
        "select dedupe_key, details from gestion.staff_alerts where entity_id = $1 and kind = 'missionRefusals'",
        [order],
      ),
    ).toEqual([{ dedupe_key: `R303:${order}:delivery:1`, details: { refusals: 3 } }]);
  });

  it("R301 two assignments of one waiting delivery at once: one mission", async () => {
    const { order } = await waiting();
    const [a, b] = [await available(), await available()];
    // #679: made before, on the test's one connection: only the two assignments are sent at once
    const [one, two] = [await env.staff("logistics"), await env.staff("logistics")];
    const both = await Promise.all([assign(order, a, {}, one), assign(order, b, {}, two)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(await active(order)).toHaveLength(1);
  });

  it("T12 assigned by phone: accepted, in transit at once, codes made, and the hand-over with the code works", async () => {
    const { order, parcels } = await waiting();
    const next = await available({ live: null });
    const res = ok(await assign(order, next, { via: "phone" }), 201);
    expect(res.json()).toMatchObject({
      kind: "delivery",
      status: "accepted",
      via: "phone",
      expires_at: null,
    });
    const m2 = res.json().mission_id as string;
    expect((await mission(m2)).accepted_at).not.toBeNull();
    expect((await parcel(parcels[0]!)).status).toBe("in_transit");
    expect(await orderStatus(order)).toBe("in_transit");
    expect(
      await rows(
        "select via, from_status, to_status from core.status_events where order_id = $1 and subject_type = 'parcel' and via = 'phone'",
        [order],
      ),
    ).toEqual([{ via: "phone", from_status: "at_depot", to_status: "in_transit" }]);
    const [code] = await env.codesOf(order);
    expect(code).toMatch(/^[0-9]{4}$/);
    ok(await handOver(next, m2, parcels[0]!, code!));
    expect(await orderStatus(order)).toBe("delivered");
  });

  it("R302 the zone of a delivery is the recipient's: a driver of the pickup zone only is zoneNotCovered", async () => {
    const { order } = await waiting();
    const zones = await zonesOf(order);
    expect(zones.pickup).not.toBe(zones.arrival);
    const pickupOnly = await available({ zones: [zones.pickup as string] });
    expect(reasonsOf(await assign(order, pickupOnly))).toEqual([
      422,
      "driver_id",
      "zoneNotCovered",
    ]);
    const arrival = await available({ zones: [zones.arrival as string] });
    ok(await assign(order, arrival), 201);
  });

  it("R304 a driver whom the COD would take over the ceiling is refused: cashCeiling", async () => {
    const ceiling = Number((await env.one("select gestion.cash_ceiling('b2b') as n")).n);
    const {
      d,
      mission: m,
      order,
      parcels,
    } = await arrived(1, {
      merchant: true,
      cods: [ceiling + 1],
    });
    await slotted(order);
    await fail(d, m, parcels);
    await retry(parcels[0]!);
    expect(reasonsOf(await assign(order, await available()))).toEqual([
      422,
      "driver_id",
      "cashCeiling",
    ]);
    expect(await active(order)).toEqual([]);
  });

  it.each(["code", "photo"] as const)(
    "R401 R402 T16 a wrong code checked offline on the first try does not close the second one: proved by %s",
    async (kind) => {
      const { d, mission: m, order, parcels } = await arrived(1);
      const p = parcels[0]!;
      await env.setCode(p, "4821");
      const wrong = env.proofBody("1111", { proof: { checked_offline: true } });
      expect(ok(await env.proof(d, p, wrong)).json()).toMatchObject({
        proof_status: "rejected",
        reason: "codeInvalid",
      });
      // the first try stays closed (R401)
      expect((await env.proof(d, p, env.proofBody("4821"))).statusCode).toBe(422);
      await fail(d, m, [p]);
      await retry(p);
      const next = await available();
      const m2 = ok(await assign(order, next), 201).json().mission_id as string;
      const accepted = ok(await env.accept(next, m2)).json();
      expect(accepted.parcels.items[0].offline_check).not.toBeNull();
      env.clock.now += 10 * 60_000;
      ok(await env.event(next, m2, { type: "arrived" }));
      const body =
        kind === "code"
          ? env.proofBody((await env.codesOf(order))[0]!)
          : {
              event_id: randomUUID(),
              occurred_at: env.iso(),
              client_sent_at: env.iso(),
              position: { lat: 36.8066, lng: 10.1816, accuracy_m: 10 },
              proof: { kind: "photo", photo_id: await env.photo(next.id, m2) },
            };
      expect(ok(await env.proof(next, p, body)).json().proof_status).toBe("verified");
      expect(await orderStatus(order)).toBe("delivered");
    },
  );

  it.each([false, true])(
    "R401 R404 wrong codes on both tries alert the agent for each driver (checked offline: %s)",
    async (offline) => {
      const { d, mission: m, order, parcels } = await arrived(1);
      const p = parcels[0]!;
      const wrongCodes = async (who: D) => {
        await env.setCode(p, "4821");
        for (let i = 0; i < (offline ? 1 : PROVISIONAL.proofCodeLimit); i += 1) {
          env.clock.now += 1000;
          await env.proof(who, p, env.proofBody("1111", { proof: { checked_offline: offline } }));
        }
      };
      await wrongCodes(d);
      await fail(d, m, [p]);
      await retry(p);
      const next = await available();
      const m2 = ok(await assign(order, next), 201).json().mission_id as string;
      ok(await env.accept(next, m2));
      env.clock.now += 10 * 60_000;
      ok(await env.event(next, m2, { type: "arrived" }));
      await wrongCodes(next);
      const alerted = await rows(
        "select driver_id from gestion.staff_alerts where entity_id = $1 and kind = 'proofCodeRepeated' order by created_at",
        [p],
      );
      expect(alerted.map((a) => a.driver_id)).toEqual([d.id, next.id]);
    },
  );

  it("R402 T16 one driver on both tries: a proof of the first try sent again or late never touches the second one", async () => {
    const { d, mission: m, order, parcels } = await arrived(1);
    const p = parcels[0]!;
    await env.setCode(p, "4821");
    const wrong = env.proofBody("1111", { proof: { checked_offline: true } });
    ok(await env.proof(d, p, wrong));
    env.clock.now += 1000;
    const late = env.proofBody("4821", { proof: { checked_offline: true } });
    env.clock.now += 1000;
    await fail(d, m, [p]);
    await retry(p);
    await readyDriver(env.q, d.id, { seen: env.iso() });
    const m2 = ok(await assign(order, d), 201).json().mission_id as string;
    env.clock.now += 60_000;
    ok(await env.accept(d, m2));
    expect(ok(await env.proof(d, p, wrong)).json()).toMatchObject({ reason: "codeInvalid" });
    expect(ok(await env.proof(d, p, late)).json()).toMatchObject({ proof_status: "rejected" });
    expect((await parcel(p)).status).toBe("in_transit");
    ok(await handOver(d, m2, p, (await env.codesOf(order))[0]!));
    expect(await orderStatus(order)).toBe("delivered");
  });

  it("R304 R501 a parcel at the depot with no try left counts nothing against the ceiling", async () => {
    const ceiling = Number((await env.one("select gestion.cash_ceiling('b2b') as n")).n);
    const {
      d,
      mission: m,
      order,
      parcels,
    } = await arrived(2, { merchant: true, cods: [10_000, ceiling + 1] });
    await fail(d, m, parcels);
    await retry(parcels[0]!);
    await retry(parcels[1]!);
    await env.q("update core.parcels set attempts = 2 where id = $1", [parcels[1]]);
    ok(await assign(order, await available()), 201);
  });

  it("R304 #437 a failed parcel that stays behind counts neither against the ceiling nor on the mission, even when it is retried meanwhile", async () => {
    const ceiling = Number((await env.one("select gestion.cash_ceiling('b2b') as n")).n);
    const {
      d,
      mission: m,
      order,
      parcels,
    } = await arrived(2, { merchant: true, cods: [10_000, ceiling + 1] });
    await slotted(order);
    await fail(d, m, parcels);
    await retry(parcels[0]!);
    const next = await available();
    const m2 = ok(await assign(order, next), 201).json().mission_id as string;
    const leg = async () => {
      const seen = ok(await get(next, "/v1/missions")).json();
      const mine = seen.items.find((x: { id: string }) => x.id === m2);
      return [mine.parcels.count, mine.cash_to_collect_millimes];
    };
    expect(await leg()).toEqual([1, 10_000]);
    ok(await env.accept(next, m2));
    expect(await leg()).toEqual([1, 10_000]);
    await retry(parcels[1]!);
    expect(await leg()).toEqual([1, 10_000]);
  });

  it("T12 R503 the window the recipient picked after the latest failure is the delivery_slot, and the new driver sees it", async () => {
    const { d, mission: m, order, parcels } = await arrived(1);
    await slotted(order);
    await fail(d, m, parcels);
    const failure = (
      await env.one("select id from core.mission_failures where parcel_id = $1", [parcels[0]])
    ).id as string;
    await env.q(
      `insert into core.recipient_slot_choices (parcel_id, failure_id, start_at, end_at, chosen_at)
       values ($1, $2, '2026-11-25T08:00:00Z', '2026-11-25T10:00:00Z', now())`,
      [parcels[0], failure],
    );
    await retry(parcels[0]!);
    expect((await queued(order))!.delivery_slot).toEqual({
      start_at: "2026-11-25T08:00:00.000Z",
      end_at: "2026-11-25T10:00:00.000Z",
    });
    // the driver of the new try sees the same window, on the offer and once accepted
    const next = await available();
    const m2 = ok(await assign(order, next), 201).json().mission_id as string;
    const window = { start_at: "2026-11-25T08:00:00.000Z", end_at: "2026-11-25T10:00:00.000Z" };
    expect(ok(await get(next, "/v1/missions")).json().items[0].delivery.window).toEqual(window);
    expect(ok(await env.accept(next, m2)).json().delivery.window).toEqual(window);
  });

  it("T12 R503 a window picked for an earlier failure no longer counts", async () => {
    const { d, mission: m, order, parcels } = await arrived(1);
    await slotted(order);
    await fail(d, m, parcels);
    const failure = (
      await env.one("select id from core.mission_failures where parcel_id = $1", [parcels[0]])
    ).id as string;
    await env.q(
      `insert into core.recipient_slot_choices (parcel_id, failure_id, start_at, end_at, chosen_at)
       values ($1, $2, '2026-11-25T08:00:00Z', '2026-11-25T10:00:00Z', now())`,
      [parcels[0], failure],
    );
    await retry(parcels[0]!);
    expect((await queued(order))!.delivery_slot).not.toBeNull();
    await env.q(
      `insert into core.mission_failures
       select (jsonb_populate_record(f, jsonb_build_object('id', gen_random_uuid(), 'client_event_id', gen_random_uuid(), 'photo_id', $2::uuid,
                                                          'occurred_at', f.occurred_at + interval '1 second'))).*
         from core.mission_failures f where f.id = $1`,
      [failure, await env.photo(d.id, m)],
    );
    expect((await queued(order))!.delivery_slot).toBeNull();
  });

  it("BO-06 the queue cursor walks pickups and deliveries with no gap or repeat, and the counts have both", async () => {
    const d = await env.driver();
    for (let i = 0; i < 2; i++) {
      await waiting();
      const o = await env.delivery(d.id, { n: 1 });
      await slotted(o.order);
      await env.q("delete from core.missions where id = $1", [o.mission]);
      await env.q(
        "update core.orders set status = 'confirmed', arrival_zone_id = $2 where id = $1",
        [o.order, (await zonesOf(o.order)).arrival],
      );
    }
    const all = await queue();
    expect(new Set(all.items.map((i) => i.leg))).toEqual(new Set(["pickup", "delivery"]));
    expect(all.counts.waiting).toBe(all.items.length);
    const walked: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof queue>> = await queue(
        `?limit=1${cursor ? `&cursor=${cursor}` : ""}`,
      );
      walked.push(...page.items.map((i) => i.order_id as string));
      cursor = page.next_cursor;
    } while (cursor && walked.length <= all.items.length);
    expect(walked).toEqual(all.items.map((i) => i.order_id));
    // the zone filter is the zone the driver must cover: the arrival one for a delivery, the departure one for a pickup
    const zones = await zonesOf(all.items[0]!.order_id as string);
    const covered = (await queue(`?limit=100&zone=${zones.arrival}`)).items;
    expect(covered.map((i) => i.leg)).not.toContain("pickup");
    expect(covered.length).toBeGreaterThan(0);
  });
});
