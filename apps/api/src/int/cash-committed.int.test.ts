/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import { runOfferTimeouts } from "../dispatch/offer-timeouts.ts";
import { type Env, ORIGIN, type Res, startDelivery } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";

// RA14 (#489), R304 D8 LIV-05 BO-06 (T14): the cash ceiling at the end of a pickup, and what the missions already given will bring in
// (`committed`). The ceilings are the provisional ones: B2B 1 000 000 millimes (a merchant order), B2C 500 000. Fake names, fake phones.

const GOOD = "4821";
let env: Env;
let worker: Db;
let boss: { id: string; cookie: string };
beforeAll(async () => {
  env = await startDelivery();
  worker = new Db(env.url("fastgo_worker"), 2);
  boss = await env.staff("logistics");
}, 240_000);
afterAll(async () => {
  await worker?.close();
  await env?.stop();
});

type D = { id: string; bearer: string };
type OrderOpts = { payment?: string; total?: number; cods?: number[]; merchant?: boolean };

async function ready(): Promise<D> {
  const d = await env.driver();
  await seen(d);
  return d;
}
const seen = (d: D) => readyDriver(env.q, d.id, { seen: new Date(env.clock.now) });
const nameOf = async (d: D) =>
  (await env.one("select full_name from core.accounts where id = $1", [d.id])).full_name as string;

/** The money of an order and a pickup slot (the dispatch queue lists only orders that have one). */
const money = (order: string, o: OrderOpts) =>
  env.q(
    `update core.orders set payment_mode = $2, total_millimes = $3, pickup_slot_start = $4, pickup_slot_end = $5 where id = $1`,
    [order, o.payment ?? "account", o.total ?? 10000, env.iso(3_600_000), env.iso(7_200_000)],
  );

/** A `confirmed` order with no mission, waiting for a pickup driver. */
async function confirmed(o: OrderOpts = {}): Promise<string> {
  const nobody = await env.driver();
  await env.q("update core.driver_duty set on_duty = false where driver_id = $1", [nobody.id]);
  const m = await env.delivery(nobody.id, {
    n: o.cods?.length ?? 1,
    cods: o.cods,
    merchant: o.merchant ?? true,
    orderStatus: "confirmed",
    parcelStatus: "to_collect",
  });
  await env.q("delete from core.missions where id = $1", [m.mission]);
  await money(m.order, o);
  return m.order;
}
/** A confirmed b2b order whose pickup collects `total` (cashPickup). */
const cashPickup = (total: number, merchant = true) =>
  confirmed({ payment: "cashPickup", total, merchant });

/** An `arrived` pickup mission of `d`. */
async function atPickup(d: D, o: OrderOpts = {}) {
  const m = await env.delivery(d.id, {
    n: o.cods?.length ?? 1,
    cods: o.cods,
    merchant: o.merchant ?? true,
    orderStatus: "assigned",
    parcelStatus: "to_collect",
    missionStatus: "arrived",
  });
  await env.q("update core.missions set kind = 'pickup' where id = $1", [m.mission]);
  await money(m.order, o);
  const barcodes = (
    await env.q("select barcode from core.parcels where order_id = $1 order by position", [m.order])
  ).rows.map((r) => r.barcode as string);
  return { ...m, barcodes };
}
const pickUp = (d: D, m: { mission: string; barcodes: string[] }, extra = {}) =>
  env.event(d, m.mission, { type: "pickedUp", parcels: m.barcodes, ...extra });

/** `d` holds `millimes` of b2b cash in his open session, collected at `at`. */
async function holds(d: D, millimes: number, at = env.iso()) {
  const nobody = await env.driver();
  await env.q("update core.driver_duty set on_duty = false where driver_id = $1", [nobody.id]);
  const old = await env.delivery(nobody.id, { n: 1, merchant: true, missionStatus: "proposed" });
  await env.q("delete from core.missions where id = $1", [old.mission]);
  const mission = (
    await env.one(
      `insert into core.missions (order_id, driver_id, kind, status, end_reason, offered_at, accepted_at, finished_at)
       values ($1, $2, 'pickup', 'finished', 'driverRemoved', $3, $3, $3) returning id`,
      [old.order, d.id, at],
    )
  ).id as string;
  const session = (
    await env.one(
      `insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', $2) returning id`,
      [d.id, at],
    )
  ).id as string;
  await env.q(
    `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, segment, kind, expected_millimes, collected_millimes, collected_at)
     values ($1, $2, $3, $4, 'b2b', 'freight', $5, $5, $6)`,
    [session, d.id, mission, old.order, millimes, at],
  );
}

const send = (
  method: "GET" | "POST" | "DELETE",
  url: string,
  payload?: unknown,
  who: { cookie: string } = boss,
): Promise<Res> =>
  env.app.inject({
    method,
    url,
    remoteAddress: "10.26.0.1",
    ...(payload === undefined ? {} : { payload: payload as object }),
    headers: {
      cookie: `session=${who.cookie}`,
      origin: ORIGIN,
      "idempotency-key": randomUUID(),
    },
  }) as unknown as Promise<Res>;
const assign = (order: string, d: D, extra: Record<string, unknown> = {}) =>
  send("POST", "/v1/dispatch/assignments", { order_id: order, driver_id: d.id, ...extra });
const answer = (res: Res) => [res.statusCode, res.json().error?.fields];
const OVER = [422, [{ name: "driver_id", reason: "cashCeiling" }]];
const queued = async (order: string) => {
  const res = await send("GET", "/v1/dispatch/queue?limit=50");
  expect([res.statusCode, res.json().error]).toEqual([200, undefined]);
  return (res.json().items as any[]).find((i) => i.order_id === order);
};
const driverRow = async (order: string, d: D) =>
  ((await send("GET", `/v1/dispatch/drivers?order_id=${order}`)).json().items as any[]).find(
    (i) => i.driver_id === d.id,
  );
const missionsOf = async (order: string, kind = "delivery") =>
  (
    await env.q(
      "select driver_id, status, end_reason from core.missions where order_id = $1 and kind = $2 order by offered_at",
      [order, kind],
    )
  ).rows;
const written = async (order: string) =>
  env.one(
    `select (select count(*) from core.missions where order_id = $1)::int as missions,
            (select count(*) from core.status_events where order_id = $1)::int as events,
            (select count(*) from gestion.cash_entries where order_id = $1)::int as entries`,
    [order],
  );
const pass = () => runOfferTimeouts(worker, () => new Date(env.clock.now));
const approval = (total: number) => ({
  cash_approval: { reason: "client régulier", total_millimes: total },
});

/** The pickup of a COD order finished by a driver who already holds the whole b2b ceiling. */
async function blockedPickup() {
  const d = await ready();
  await holds(d, 1_000_000);
  const m = await atPickup(d, { cods: [30_000] });
  const res = await pickUp(d, m);
  expect([res.statusCode, res.json().status, res.json().delivery_offered]).toEqual([
    200,
    "finished",
    false,
  ]);
  return { d, ...m };
}

describe("T14 R304 D8 LIV-05: the delivery is not offered to a pickup driver the cash rule blocks", () => {
  it("T14 R304 D8: at the ceiling with a COD order: delivery_offered false, no delivery mission, in the queue as delivery held_by him, the worker offers it to nobody, 422 for him, 201 for another driver", async () => {
    const { d, order } = await blockedPickup();
    expect(await missionsOf(order)).toEqual([]);
    const item = await queued(order);
    expect([item.leg, item.held_by]).toEqual([
      "delivery",
      { driver_id: d.id, name: await nameOf(d) },
    ]);
    await pass();
    expect(await missionsOf(order)).toEqual([]);
    await seen(d);
    expect(answer(await assign(order, d))).toEqual(OVER);
    expect(await missionsOf(order)).toEqual([]);
    const other = await ready();
    const given = await assign(order, other);
    expect(given.statusCode).toBe(201);
    expect((await env.accept(other, given.json().mission_id)).statusCode).toBe(200);
  });

  it("T14 R304 D8: logistics approves the same driver: he gets it, accepts, leaves, and neither a worker pass nor another pickup end takes it away", async () => {
    const { d, order } = await blockedPickup();
    await seen(d);
    const given = await assign(order, d, approval(1_030_000));
    expect([given.statusCode, given.json().cash_approved]).toEqual([201, true]);
    expect((await env.accept(d, given.json().mission_id)).statusCode).toBe(200);
    expect(
      (await env.q("select status from core.parcels where order_id = $1", [order])).rows,
    ).toContainEqual({ status: "in_transit" });
    await pass();
    const second = await atPickup(d, { cods: [20_000] });
    expect((await pickUp(d, second)).json().delivery_offered).toBe(false);
    expect(await missionsOf(order)).toEqual([
      { driver_id: d.id, status: "accepted", end_reason: null },
    ]);
  });

  it("T14 R304 D8: an approved over-ceiling cashPickup mission: at its end a delivery that collects no cash is offered to him", async () => {
    const d = await ready();
    const m = await atPickup(d, { payment: "cashPickup", total: 1_500_000 });
    const res = await pickUp(d, m);
    expect([res.statusCode, res.json().delivery_offered]).toEqual([200, true]);
    expect(await missionsOf(m.order)).toEqual([
      { driver_id: d.id, status: "proposed", end_reason: null },
    ]);
  });

  it("T14 R304: a late cash handover (cashNotRemitted) at the pickup end: the COD delivery is not offered", async () => {
    const d = await ready();
    await holds(d, 1_000, env.iso(-4 * 86_400_000));
    const m = await atPickup(d, { cods: [30_000] });
    expect((await pickUp(d, m)).json().delivery_offered).toBe(false);
    expect(await missionsOf(m.order)).toEqual([]);
  });

  it("T14 R304 LIV-05: under the ceiling, or a leg with no cash while at the ceiling: offered as today, delivery_offered true", async () => {
    const under = await ready();
    const a = await atPickup(under, { cods: [30_000] });
    expect((await pickUp(under, a)).json().delivery_offered).toBe(true);
    expect(await missionsOf(a.order)).toHaveLength(1);
    const full = await ready();
    await holds(full, 1_000_000);
    const b = await atPickup(full);
    expect((await pickUp(full, b)).json().delivery_offered).toBe(true);
    expect(await missionsOf(b.order)).toHaveLength(1);
  });

  it("T14 R304: the pickup's own cash (cashPickup) takes him over the ceiling and the COD delivery goes to dispatch", async () => {
    const d = await ready();
    const m = await atPickup(d, { payment: "cashPickup", total: 990_000, cods: [30_000] });
    expect((await pickUp(d, m)).json().delivery_offered).toBe(false);
    expect(await missionsOf(m.order)).toEqual([]);
    expect((await written(m.order)).entries).toBe(1);
  });

  it("T14 R304 LIV-10: the event sent again gives the same answer and writes nothing (offered or not)", async () => {
    for (const [held, offered] of [
      [1_000_000, false],
      [0, true],
    ] as const) {
      const d = await ready();
      if (held) await holds(d, held);
      const m = await atPickup(d, { cods: [30_000] });
      const body = {
        type: "pickedUp",
        parcels: m.barcodes,
        event_id: randomUUID(),
        occurred_at: env.iso(),
      };
      const first = await env.event(d, m.mission, body);
      const before = await written(m.order);
      const again = await env.event(d, m.mission, body);
      expect([first.statusCode, first.json().delivery_offered]).toEqual([200, offered]);
      expect([again.statusCode, again.json()]).toEqual([200, first.json()]);
      expect(await written(m.order)).toEqual(before);
    }
  });
});

describe("T14 R304 D8 BO-06: the cash of the missions already given counts (committed)", () => {
  /** A first pickup mission of 600 000 millimes, offered to a new driver, and a second order of the same amount. */
  async function two() {
    const d = await ready();
    const first = await assign(await cashPickup(600_000), d);
    expect(first.statusCode).toBe(201);
    return { d, mission: first.json().mission_id as string, second: await cashPickup(600_000) };
  }

  it("T14 R304 D8: two missions of 600 000: the second is 422 cashCeiling while the first is proposed, accepted and arrived; it passes after a refusal", async () => {
    const { d, mission, second } = await two();
    expect(answer(await assign(second, d))).toEqual(OVER);
    expect((await env.accept(d, mission)).statusCode).toBe(200);
    expect(answer(await assign(second, d))).toEqual(OVER);
    expect((await env.event(d, mission, { type: "arrived" })).statusCode).toBe(200);
    expect(answer(await assign(second, d))).toEqual(OVER);

    const r = await two();
    expect(answer(await assign(r.second, r.d))).toEqual(OVER);
    const refused = await env.app.inject({
      method: "POST",
      url: `/v1/missions/${r.mission}/refuse`,
      remoteAddress: "127.0.0.1",
      payload: { reason: "indisponible" },
      headers: { authorization: `Bearer ${r.d.bearer}` },
    });
    expect(refused.statusCode).toBe(200);
    expect((await assign(r.second, r.d)).statusCode).toBe(201);
  });

  it("T14 R304 R303: an offer past its end no longer counts, and a withdrawn one either", async () => {
    const e = await two();
    await env.q("update core.missions set offered_at = $2, expires_at = $3 where id = $1", [
      e.mission,
      env.iso(-600_000),
      env.iso(-1_000),
    ]);
    expect((await assign(e.second, e.d)).statusCode).toBe(201);

    const w = await two();
    expect(answer(await assign(w.second, w.d))).toEqual(OVER);
    const gone = await send(
      "DELETE",
      `/v1/dispatch/assignments?mission_id=${w.mission}&from=proposed`,
    );
    expect(gone.statusCode).toBeLessThan(300);
    expect((await assign(w.second, w.d)).statusCode).toBe(201);
  });

  it("T14 R304 D8: b2c missions do not count for b2b, and the exact ceiling passes while one millime more does not", async () => {
    const d = await ready();
    expect((await assign(await cashPickup(400_000, false), d)).statusCode).toBe(201);
    expect((await assign(await cashPickup(400_000), d)).statusCode).toBe(201);
    const over = await cashPickup(600_001);
    expect(answer(await assign(over, d))).toEqual(OVER);
    const exact = await cashPickup(600_000);
    expect((await driverRow(exact, d)).cash).toEqual({
      segment: "b2b",
      held_millimes: 0,
      committed_millimes: 400_000,
      to_collect_millimes: 600_000,
      ceiling_millimes: 1_000_000,
    });
    expect((await assign(exact, d)).statusCode).toBe(201);
  });

  it("T14 R304 FIN-06: a parcel handed over inside an unfinished mission counts exactly once, before and after its cash is recorded", async () => {
    const d = await ready();
    const m = await env.arrivedWithCodes(d, 2, { merchant: true, cods: [400_000, 200_000] });
    await money(m.order, {});
    for (const p of m.parcels) await env.setCode(p, GOOD);
    await seen(d);
    const probe = await cashPickup(1_000);
    const cash = async () => {
      const c = (await driverRow(probe, d)).cash;
      return [c.held_millimes, c.committed_millimes];
    };
    expect(await cash()).toEqual([0, 600_000]);
    expect((await env.proof(d, m.parcels[0]!, env.proofBody(GOOD))).statusCode).toBe(200);
    expect(await cash()).toEqual([0, 600_000]);
    expect((await env.proof(d, m.parcels[1]!, env.proofBody(GOOD))).statusCode).toBe(200);
    expect(await cash()).toEqual([600_000, 0]);
  });

  it("T14 R304: a recorded entry of an unfinished mission is in held and no longer in committed; a parcel left at the depot is not on the road", async () => {
    const d = await ready();
    const m = await env.arrivedWithCodes(d, 3, {
      merchant: true,
      cods: [400_000, 200_000, 100_000],
    });
    await money(m.order, {});
    await seen(d);
    await env.q("update core.parcels set status = 'handed_over' where id = $1", [m.parcels[0]]);
    const session = (
      await env.one(
        `insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', $2) returning id`,
        [d.id, env.iso()],
      )
    ).id as string;
    await env.q(
      `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, parcel_id, segment, kind, expected_millimes, collected_millimes, collected_at)
       values ($1, $2, $3, $4, $5, 'b2b', 'cod', 400000, 400000, $6)`,
      [session, d.id, m.mission, m.order, m.parcels[0], env.iso()],
    );
    await env.q("update core.parcels set status = 'at_depot' where id = $1", [m.parcels[2]]);
    const c = (await driverRow(await cashPickup(1_000), d)).cash;
    expect([c.held_millimes, c.committed_millimes]).toEqual([400_000, 200_000]);
  });

  it("T14 R304 R303: the worker skips a driver whose accepted missions take him over, and offers once they are gone", async () => {
    const d = await ready();
    const first = await assign(await cashPickup(600_000), d);
    expect((await env.accept(d, first.json().mission_id)).statusCode).toBe(200);
    const order = await cashPickup(600_000);
    const refuser = await env.driver();
    await env.q(
      `insert into core.missions (order_id, driver_id, kind, status, offered_at, expires_at, refusal_reason)
       values ($1, $2, 'pickup', 'refused', $3, $3, 'indisponible')`,
      [order, refuser.id, env.iso(-1_000)],
    );
    // this order is the only one the worker may offer again: the orders of the other tests are left alone
    await env.q("update core.missions set expires_at = null where order_id <> $1", [order]);
    await env.q("update core.driver_duty set on_duty = false where driver_id <> $1", [d.id]);
    await seen(d);
    await pass();
    expect(await missionsOf(order, "pickup")).toHaveLength(1);
    await env.q("update core.missions set end_reason = 'driverRemoved' where id = $1", [
      first.json().mission_id,
    ]);
    await pass();
    expect(await missionsOf(order, "pickup")).toContainEqual({
      driver_id: d.id,
      status: "proposed",
      end_reason: null,
    });
  });

  it("T14 R304 D8 DR08: an approval total that leaves the committed cash out is 422 cashApprovalOutdated, the full total is accepted and audited", async () => {
    const { d, second } = await two();
    expect(answer(await assign(second, d, approval(600_000)))).toEqual([
      422,
      [{ name: "cash_approval", reason: "cashApprovalOutdated" }],
    ]);
    expect(await missionsOf(second, "pickup")).toEqual([]);
    const ok = await assign(second, d, approval(1_200_000));
    expect([ok.statusCode, ok.json().cash_approved]).toEqual([201, true]);
    const audit = await env.one(
      "select details from gestion.audit_events where action = 'cashCeilingApproved' and details->>'order_id' = $1",
      [second],
    );
    expect(audit.details).toMatchObject({
      held_millimes: 0,
      committed_millimes: 600_000,
      to_collect_millimes: 600_000,
      total_millimes: 1_200_000,
    });
  });

  it("T14 R304 D8: two assignments to one driver at the same time (HTTP), each under the ceiling and together over: exactly one passes", async () => {
    const d = await ready();
    const orders = [await cashPickup(600_000), await cashPickup(600_000)];
    const out = await Promise.all(orders.map((o) => assign(o, d)));
    expect(out.map((r) => r.statusCode).sort()).toEqual([201, 422]);
  });

  it("T14 R304 D8: the second of two assignments waits for the first transaction, then sees its mission and is refused", async () => {
    const d = await ready();
    const orders = [await cashPickup(600_000), await cashPickup(600_000)];
    const clients = [0, 1].map(() => new pg.Client({ connectionString: env.url("fastgo_app") }));
    try {
      for (const c of clients) {
        await c.connect();
        await c.query("begin");
        await c.query(
          "select set_config('app.user_id', $1, true), set_config('app.company_id', '', true), set_config('app.role', 'logistics', true)",
          [boss.id],
        );
      }
      const call = (i: number) =>
        clients[i]!.query("select core.assign_mission($1, $2, 'confirmed', 'app', null, $3)", [
          orders[i],
          d.id,
          env.iso(),
        ]);
      await call(0);
      let done = false;
      const second = call(1).then(
        () => ((done = true), "assigned"),
        (e: { code?: string; hint?: string }) => ((done = true), `${e.code} ${e.hint}`),
      );
      await new Promise((r) => setTimeout(r, 500));
      expect(done).toBe(false);
      await clients[0]!.query("commit");
      expect(await second).toBe("DR304 cashCeiling");
    } finally {
      for (const c of clients) await c.end();
    }
  });
});

describe("R304 D8 (0118): who may call the new cash functions", () => {
  it("R304: cash_committed is for no login and no other writer; cash_blocked_leg is for the order writer and the driver writer only; both are the cash writer's", async () => {
    const roles = [
      "fastgo_app",
      "fastgo_worker",
      "fastgo_readonly",
      "fastgo_order_writer",
      "fastgo_driver_writer",
    ];
    const { rows } = await env.q(
      `select p.proname, pg_get_userbyid(p.proowner) as owner,
              array(select r from unnest($1::text[]) r where has_function_privilege(r, p.oid, 'execute') order by r) as callers,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public_
         from pg_proc p where p.pronamespace = 'gestion'::regnamespace and p.proname in ('cash_committed', 'cash_blocked_leg')
        order by p.proname`,
      [roles],
    );
    expect(rows).toEqual([
      {
        proname: "cash_blocked_leg",
        owner: "fastgo_cash_writer",
        callers: ["fastgo_driver_writer", "fastgo_order_writer"],
        public_: false,
      },
      { proname: "cash_committed", owner: "fastgo_cash_writer", callers: [], public_: false },
    ]);
  });
});
