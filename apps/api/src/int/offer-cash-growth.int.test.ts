/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import { runOfferTimeouts } from "../dispatch/offer-timeouts.ts";
import { type Env, ORIGIN, type Res, startDelivery } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";

// #493, R304 D8 (T14): a delivery offer is judged on the cash ready when it is made; a parcel staff bring back to the depot afterwards
// (retry, or found) adds to it. The B2B ceiling is the provisional one, 1 000 000 millimes. Fake names, fake phones.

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

const send = (
  method: "GET" | "POST" | "PUT",
  url: string,
  payload?: unknown,
  who: { cookie: string } = boss,
): Promise<Res> =>
  env.app.inject({
    method,
    url,
    remoteAddress: "10.26.0.1",
    ...(payload === undefined ? {} : { payload: payload as object }),
    headers: { cookie: `session=${who.cookie}`, origin: ORIGIN, "idempotency-key": randomUUID() },
  }) as unknown as Promise<Res>;
const ok = <T extends Res>(res: T, status = 200): T => {
  expect(res.statusCode, JSON.stringify(res.json())).toBe(status);
  return res;
};
const answer = (res: Res) => [res.statusCode, res.json().error?.fields];
const refused = (status: number, name: string, reason: string) => [status, [{ name, reason }]];

async function ready(): Promise<D> {
  const d = await env.driver();
  await readyDriver(env.q, d.id, { seen: env.iso() });
  return d;
}
const offDuty = (d: D) =>
  env.q("update core.driver_duty set on_duty = false where driver_id = $1", [d.id]);

/** `d` holds `millimes` of b2b cash in his open session, collected at `at`. */
async function holds(d: D, millimes: number, at = env.iso()) {
  const nobody = await env.driver();
  await offDuty(nobody);
  const old = await env.delivery(nobody.id, { n: 1, merchant: true });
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

/** A b2b order whose parcels (one per COD) all failed their first delivery: `delivery_failed`, no active mission. */
async function failedOrder(cods: number[]) {
  const first = await env.driver();
  const m = await env.arrivedWithCodes(first, cods.length, { merchant: true, cods });
  const entries = [];
  for (const parcel_id of m.parcels)
    entries.push({
      parcel_id,
      reason_code: "recipientAbsent",
      photo_id: await env.photo(first.id, m.mission),
      offline_failed_attempts: 0,
    });
  ok(await env.event(first, m.mission, { type: "deliveryFailed", parcels: entries }));
  await offDuty(first);
  // the dispatch queue lists only orders with a pickup slot
  await env.q("update core.orders set pickup_slot_start = $2, pickup_slot_end = $3 where id = $1", [
    m.order,
    env.iso(3_600_000),
    env.iso(7_200_000),
  ]);
  return { order: m.order, parcels: m.parcels };
}
const retry = (parcel: string) =>
  send("POST", `/v1/parcels/${parcel}/retry`, { from: "delivery_failed" });
const assign = (order: string, d: D, extra: Record<string, unknown> = {}) =>
  send("POST", "/v1/dispatch/assignments", { order_id: order, driver_id: d.id, ...extra });
const approval = (total: number) => ({
  cash_approval: { reason: "client régulier", total_millimes: total },
});
async function offer(order: string, d: D, extra: Record<string, unknown> = {}) {
  return ok(await assign(order, d, extra), 201).json().mission_id as string;
}
const mission = (id: string) =>
  env.one("select status, end_reason from core.missions where id = $1", [id]);
const missionEvents = async (id: string) =>
  (
    await env.q(
      "select from_status, to_status from core.status_events where subject_type = 'mission' and subject_id = $1 and to_status = 'finished'",
      [id],
    )
  ).rows;
const statuses = async (order: string) =>
  (
    await env.q("select status from core.parcels where order_id = $1 order by position", [order])
  ).rows.map((r) => r.status as string);
const queued = async (order: string) => {
  const res = ok(await send("GET", "/v1/dispatch/queue?limit=50"));
  return (res.json().items as any[]).find((i) => i.order_id === order);
};
const WITHDRAWN = { status: "finished", end_reason: "withdrawn" };
const OFFERED = { status: "proposed", end_reason: null };
const ONE_EVENT = [{ from_status: "proposed", to_status: "finished" }];
const NOT_OFFERED = refused(409, "status", "notOffered");

/** Parcel 1 retried and offered to a driver who holds `held`; parcel 2 still `delivery_failed`. */
async function offered(cods: [number, number], held: number, extra: Record<string, unknown> = {}) {
  const o = await failedOrder(cods);
  ok(await retry(o.parcels[0]!));
  const d = await ready();
  if (held) await holds(d, held);
  const id = await offer(o.order, d, extra);
  return { ...o, d, id };
}

describe("T14 R304 D8 (#493): an offer whose cash grows past the ceiling is withdrawn", () => {
  it("T14 R304 D8: the second parcel retried takes the offer over: withdrawn with one event, accept 409 notOffered, the order waits in the queue, the worker offers it to nobody, 422 for him, 201 for another driver", async () => {
    const o = await offered([1_000, 900_000], 500_000);
    ok(await retry(o.parcels[1]!));
    expect(await mission(o.id)).toEqual(WITHDRAWN);
    expect(await missionEvents(o.id)).toEqual(ONE_EVENT);
    expect(answer(await env.accept(o.d, o.id))).toEqual(NOT_OFFERED);
    expect(await statuses(o.order)).toEqual(["at_depot", "at_depot"]);
    expect((await queued(o.order))?.leg).toBe("delivery");
    const count = () =>
      env.one("select count(*)::int as n from core.missions where order_id = $1", [o.order]);
    // on duty before the pass: the worker has a driver it could offer the order to
    const other = await ready();
    const before = await count();
    await runOfferTimeouts(worker, () => new Date(env.clock.now));
    expect(await count()).toEqual(before);
    expect(answer(await assign(o.order, o.d))).toEqual(refused(422, "driver_id", "cashCeiling"));
    ok(await env.accept(other, await offer(o.order, other)));
    expect(await statuses(o.order)).toEqual(["in_transit", "in_transit"]);
  });

  it("T14 R304 D8: an offer the logistics manager approved for the smaller total is withdrawn too; the old total is outdated, the new one passes", async () => {
    const o = await offered([1_000, 900_000], 999_500, approval(1_000_500));
    ok(await retry(o.parcels[1]!));
    expect(await mission(o.id)).toEqual(WITHDRAWN);
    expect(await missionEvents(o.id)).toEqual(ONE_EVENT);
    expect(answer(await assign(o.order, o.d, approval(1_000_500)))).toEqual(
      refused(422, "cash_approval", "cashApprovalOutdated"),
    );
    ok(await env.accept(o.d, await offer(o.order, o.d, approval(1_900_500))));
    expect(await statuses(o.order)).toEqual(["in_transit", "in_transit"]);
  });

  it("T14 R304: a gain that lands exactly on the ceiling keeps the offer; one millime more withdraws it", async () => {
    const exact = await offered([1_000, 499_000], 500_000);
    ok(await retry(exact.parcels[1]!));
    expect(await mission(exact.id)).toEqual(OFFERED);
    expect(await missionEvents(exact.id)).toEqual([]);
    ok(await env.accept(exact.d, exact.id));
    expect(await statuses(exact.order)).toEqual(["in_transit", "in_transit"]);

    const over = await offered([1_000, 499_001], 500_000);
    ok(await retry(over.parcels[1]!));
    expect(await mission(over.id)).toEqual(WITHDRAWN);
  });

  it("T14 R304 D8: an approved over-ceiling offer stays when the retried parcel adds no cash", async () => {
    const o = await offered([1_000, 0], 1_000_000, approval(1_001_000));
    ok(await retry(o.parcels[1]!));
    expect(await mission(o.id)).toEqual(OFFERED);
    ok(await env.accept(o.d, o.id));
    expect(await statuses(o.order)).toEqual(["in_transit", "in_transit"]);
  });

  it("T14 R304 R303: an offer past its end but still proposed is withdrawn too", async () => {
    const o = await offered([1_000, 900_000], 500_000);
    await env.q("update core.missions set offered_at = $2, expires_at = $3 where id = $1", [
      o.id,
      env.iso(-600_000),
      env.iso(-1_000),
    ]);
    ok(await retry(o.parcels[1]!));
    expect(await mission(o.id)).toEqual(WITHDRAWN);
  });

  it("T14 R304 D8: a lost parcel with COD that is found again withdraws the offer the same way", async () => {
    const o = await offered([1_000, 900_000], 500_000);
    const declared = ok(
      await send(
        "POST",
        `/v1/parcels/${o.parcels[1]}/loss-declarations`,
        { from: "delivery_failed", reason: "Introuvable au dépôt" },
        await env.staff("operations"),
      ),
      201,
    );
    ok(
      await send(
        "POST",
        `/v1/loss-declarations/${declared.json().id}/validate`,
        { from: "delivery_failed" },
        await env.staff("operations"),
      ),
    );
    expect(await mission(o.id)).toEqual(OFFERED);
    ok(await send("POST", `/v1/parcels/${o.parcels[1]}/found`, { from: "lost" }));
    expect(await mission(o.id)).toEqual(WITHDRAWN);
    expect(await missionEvents(o.id)).toEqual(ONE_EVENT);
    expect(answer(await env.accept(o.d, o.id))).toEqual(NOT_OFFERED);
  });

  it("T14 R304: a driver late with his cash (cashNotRemitted) loses an offer with no cash when a COD parcel joins it", async () => {
    const o = await offered([0, 30_000], 0);
    await holds(o.d, 1_000, env.iso(-4 * 86_400_000));
    ok(await retry(o.parcels[1]!));
    expect(await mission(o.id)).toEqual(WITHDRAWN);
    expect(await missionEvents(o.id)).toEqual(ONE_EVENT);
    expect(answer(await assign(o.order, o.d))).toEqual(
      refused(422, "driver_id", "cashNotRemitted"),
    );
  });

  it("T14 R304 D8: accept and retry at the same time never leave both parcels on the road over the ceiling", async () => {
    for (let i = 0; i < 5; i++) {
      const o = await offered([1_000, 900_000], 500_000);
      const [accepted, retried] = await Promise.all([env.accept(o.d, o.id), retry(o.parcels[1]!)]);
      expect(retried.statusCode).toBe(200);
      expect([accepted.statusCode, await statuses(o.order), await mission(o.id)]).toEqual(
        accepted.statusCode === 200
          ? [200, ["in_transit", "at_depot"], { status: "accepted", end_reason: null }]
          : [409, ["at_depot", "at_depot"], WITHDRAWN],
      );
    }
  });
});
