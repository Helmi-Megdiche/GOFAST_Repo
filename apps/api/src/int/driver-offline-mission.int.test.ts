import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryFileStore } from "../files/file-store.ts";
import { type Env, ORIGIN, type Res, startDelivery } from "./driver-delivery-setup.ts";

// QC1 (LIV-10, R402, T16): the phone was offline and sends a whole mission late, in order, and twice. Accept is online (before the phone
// goes offline); everything after it is stamped with the phone's time, about two hours before the server receives it. Fake names and phones.

const GOOD = "4821";
const HOUR = 3_600_000;
let env: Env;
beforeAll(async () => {
  // `files` mounts the order routes (the staff cancel of case 6); the idempotency store is the real one (the cash entry replays by key).
  env = await startDelivery({ files: new MemoryFileStore(), sharedIdempotency: true });
}, 240_000);
afterAll(async () => {
  await env?.stop();
});

type D = { id: string; bearer: string };

/** An order with a proposed pickup or delivery mission, accepted online; then three hours without network. */
async function acceptedThenOffline(kind: "pickup" | "delivery", n = 2) {
  const d: D = await env.driver();
  const m = await env.delivery(
    d.id,
    kind === "pickup" ? { n, orderStatus: "confirmed", parcelStatus: "to_collect" } : { n },
  );
  await env.q("update core.missions set kind = $2 where id = $1", [m.mission, kind]);
  await env.q("update core.orders set payment_mode = $2 where id = $1", [
    m.order,
    kind === "pickup" ? "cashPickup" : "cashDelivery",
  ]);
  expect((await env.accept(d, m.mission)).statusCode).toBe(200);
  if (kind === "delivery") for (const p of m.parcels) await env.setCode(p, GOOD);
  const barcodes = (
    await env.q("select barcode from core.parcels where order_id = $1 order by position", [m.order])
  ).rows.map((r) => r.barcode as string);
  env.clock.now += 3 * HOUR;
  // What the phone recorded, about two hours ago.
  const at = {
    arrived: env.iso(-2 * HOUR),
    first: env.iso(-2 * HOUR + 5 * 60_000),
    second: env.iso(-2 * HOUR + 6 * 60_000),
  };
  return { d, ...m, barcodes, at };
}
type M = Awaited<ReturnType<typeof acceptedThenOffline>>;

/** The queued bodies keep their event id and phone time; `client_sent_at` is the moment of the send. */
const arrival = (m: M) => ({ type: "arrived", event_id: randomUUID(), occurred_at: m.at.arrived });
const pickedUp = (m: M) => ({
  type: "pickedUp",
  parcels: m.barcodes,
  event_id: randomUUID(),
  occurred_at: m.at.first,
});
const failed = (m: M, photoId: string) => ({
  type: "pickupFailed",
  reason_code: "recipientAbsent",
  photo_id: photoId,
  event_id: randomUUID(),
  occurred_at: m.at.first,
});
const offlineProof = (occurredAt: string) =>
  env.proofBody(GOOD, { occurred_at: occurredAt, proof: { checked_offline: true } });
const send = (m: M, body: Record<string, unknown>) =>
  env.event(m.d, m.mission, { ...body, client_sent_at: env.iso() });
const prove = (m: M, i: number, body: Record<string, unknown>) =>
  env.proof(m.d, m.parcels[i]!, { ...body, client_sent_at: env.iso() });
/** `POST /v1/missions/{id}/cash`: AL12's "received as expected". The body has no time: the phone's moment cannot be sent. */
const cash = (m: M, key: string): Promise<Res> =>
  env.app.inject({
    method: "POST",
    url: `/v1/missions/${m.mission}/cash`,
    remoteAddress: "127.0.0.1",
    payload: { collected_millimes: null },
    headers: { authorization: `Bearer ${m.d.bearer}`, "idempotency-key": key },
  }) as unknown as Promise<Res>;

const answer = (r: Res) => [r.statusCode, r.json().error?.code, r.json().error?.fields];
const conflict = (name: string, reason: string) => [409, "STATE_CONFLICT", [{ name, reason }]];
const iso = (v: Date | null) => v?.toISOString() ?? null;
const missionRow = async (id: string) => {
  const r = await env.one(
    "select status, end_reason, arrived_at, finished_at from core.missions where id = $1",
    [id],
  );
  return { ...r, arrived_at: iso(r.arrived_at), finished_at: iso(r.finished_at) };
};
/** The history rows the phone's events made (from the arrival on), with the phone's time and the reception time. */
const history = async (order: string) =>
  (
    await env.q(
      `select subject_type || ':' || to_status as what, occurred_at, received_at from core.status_events
        where order_id = $1 and to_status in ('arrived', 'finished', 'proposed', 'taken', 'picked_up', 'pickup_failed', 'handed_over', 'delivered')
        order by seq`,
      [order],
    )
  ).rows.map((r) => [r.what as string, iso(r.occurred_at), iso(r.received_at)]);
const cashCollectedAt = async (mission: string) =>
  (
    await env.q("select collected_at from gestion.cash_entries where mission_id = $1", [mission])
  ).rows.map((r) => iso(r.collected_at));
/** Everything a send could write twice, or a refusal could write at all. */
const written = async (order: string) =>
  env.one(
    `select (select status from core.orders where id = $1) as "order",
       (select array_agg(status order by position) from core.parcels where order_id = $1) as parcels,
       (select array_agg(kind || ':' || status order by kind) from core.missions where order_id = $1) as missions,
       (select count(*)::int from core.status_events where order_id = $1) as events,
       (select count(*)::int from core.proofs x join core.parcels p on p.id = x.parcel_id where p.order_id = $1) as proofs,
       (select count(*)::int from core.proof_attempts x join core.parcels p on p.id = x.parcel_id where p.order_id = $1) as attempts,
       (select count(*)::int from core.mission_failures where order_id = $1) as failures,
       (select count(*)::int from gestion.cash_entries e join core.missions m on m.id = e.mission_id where m.order_id = $1) as cash_lines,
       (select count(*)::int from gestion.mission_cash_entries e join core.missions m on m.id = e.mission_id where m.order_id = $1) as cash_entered`,
    [order],
  );

describe("LIV-10 R402 a whole mission sent late, in order, and twice", () => {
  it("LIV-10 T16 pickup: arrival, pickedUp and the cash arrive two hours late and are taken in order with the phone's time; sent again they write nothing", async () => {
    const m = await acceptedThenOffline("pickup");
    const received = env.iso();
    const a = arrival(m);
    const p = pickedUp(m);
    const key = randomUUID();

    const first = await send(m, a);
    expect([first.statusCode, first.json().status, first.json().arrived_at]).toEqual([
      200,
      "arrived",
      m.at.arrived,
    ]);
    const second = await send(m, p);
    expect([second.statusCode, second.json().status, second.json().delivery_offered]).toEqual([
      200,
      "finished",
      true,
    ]);
    const third = await cash(m, key);
    expect([third.statusCode, third.json().mission_id, third.json().entered_at]).toEqual([
      200,
      m.mission,
      received, // the server's time: the request has no field for the phone's
    ]);

    expect(await missionRow(m.mission)).toEqual({
      status: "finished",
      end_reason: null,
      arrived_at: m.at.arrived,
      finished_at: m.at.first,
    });
    expect(await history(m.order)).toEqual([
      ["mission:arrived", m.at.arrived, received],
      ["mission:finished", m.at.first, received],
      ["parcel:taken", m.at.first, received],
      ["parcel:taken", m.at.first, received],
      ["order:picked_up", m.at.first, received],
      ["mission:proposed", m.at.first, received],
    ]);
    const before = await written(m.order);
    expect(before).toMatchObject({
      order: "picked_up",
      missions: ["delivery:proposed", "pickup:finished"],
      cash_lines: 1,
      cash_entered: 1,
    });
    expect(await cashCollectedAt(m.mission)).toEqual([m.at.first]);

    // The same three again, later: the phone never got the answers.
    env.clock.now += 60_000;
    const againA = await send(m, a);
    const againP = await send(m, p);
    const againC = await cash(m, key);
    expect([againA.statusCode, againA.json().status]).toEqual([200, "finished"]);
    expect([againP.statusCode, againP.json()]).toEqual([200, second.json()]);
    expect([againC.statusCode, againC.json()]).toEqual([200, third.json()]);
    // A queue that lost its key and made a new one does not write a second entry either.
    expect(answer(await cash(m, randomUUID()))).toEqual(conflict("mission_id", "alreadyEntered"));
    expect(await written(m.order)).toEqual(before);
  });

  it("LIV-10 R502 failed pickup: the photo uploaded now, the arrival and pickupFailed dated two hours ago are accepted; the retry is a replay", async () => {
    const m = await acceptedThenOffline("pickup");
    const received = env.iso();
    const a = arrival(m);
    expect((await send(m, a)).statusCode).toBe(200);
    // The row the upload route writes (driver-photos.int.test.ts covers the route itself).
    const f = failed(m, await env.photo(m.d.id, m.mission));
    const res = await send(m, f);
    expect([res.statusCode, res.json().status]).toEqual([200, "finished"]);
    expect(await missionRow(m.mission)).toEqual({
      status: "finished",
      end_reason: "pickupFailed",
      arrived_at: m.at.arrived,
      finished_at: m.at.first,
    });
    expect(await history(m.order)).toEqual([
      ["mission:arrived", m.at.arrived, received],
      ["mission:finished", m.at.first, received],
      ["order:pickup_failed", m.at.first, received],
    ]);
    const before = await written(m.order);
    expect(before).toMatchObject({ order: "pickup_failed", failures: 1, cash_lines: 0 });
    env.clock.now += 60_000;
    expect((await send(m, a)).statusCode).toBe(200);
    const again = await send(m, f);
    expect([again.statusCode, again.json()]).toEqual([200, res.json()]);
    expect(await written(m.order)).toEqual(before);
  });

  it("LIV-10 R402 T16 delivery: the arrival, each parcel's proof and the cash arrive late, in order: the mission is finished once; sent again they write nothing", async () => {
    const m = await acceptedThenOffline("delivery");
    const received = env.iso();
    const a = arrival(m);
    const p1 = offlineProof(m.at.first);
    const p2 = offlineProof(m.at.second);
    const key = randomUUID();

    expect((await send(m, a)).statusCode).toBe(200);
    const r1 = await prove(m, 0, p1);
    const r2 = await prove(m, 1, p2);
    expect([r1.statusCode, r1.json().proof_status, r1.json().mission_status]).toEqual([
      200,
      "verified",
      "arrived",
    ]);
    expect([r2.statusCode, r2.json().proof_status, r2.json().mission_status]).toEqual([
      200,
      "verified",
      "finished",
    ]);
    const c = await cash(m, key);
    expect(c.statusCode).toBe(200);

    expect(await missionRow(m.mission)).toEqual({
      status: "finished",
      end_reason: null,
      arrived_at: m.at.arrived,
      finished_at: m.at.second,
    });
    expect(await history(m.order)).toEqual([
      ["mission:arrived", m.at.arrived, received],
      ["parcel:handed_over", m.at.first, received],
      ["parcel:handed_over", m.at.second, received],
      ["mission:finished", m.at.second, received],
      ["order:delivered", m.at.second, received],
    ]);
    const before = await written(m.order);
    expect(before).toMatchObject({
      order: "delivered",
      parcels: ["handed_over", "handed_over"],
      proofs: 2,
      cash_lines: 1,
      cash_entered: 1,
    });
    expect(await cashCollectedAt(m.mission)).toEqual([m.at.second]);

    env.clock.now += 60_000;
    expect((await send(m, a)).statusCode).toBe(200);
    const again1 = await prove(m, 0, p1);
    const again2 = await prove(m, 1, p2);
    const againC = await cash(m, key);
    expect([again1.statusCode, again1.json().proof_status]).toEqual([200, "verified"]);
    expect([again2.statusCode, again2.json()]).toEqual([200, r2.json()]);
    expect([againC.statusCode, againC.json()]).toEqual([200, c.json()]);
    expect(await written(m.order)).toEqual(before);
  });
});

describe("LIV-10 out of order: what depends on the arrival is refused and passes later with the same id", () => {
  it("LIV-10 pickedUp and the cash before the arrival: 409, nothing written; the same event id and key pass once the arrival is in", async () => {
    const m = await acceptedThenOffline("pickup");
    const p = pickedUp(m);
    const key = randomUUID();
    const before = await written(m.order);
    expect(answer(await send(m, p))).toEqual(conflict("status", "illegalMove"));
    expect(answer(await cash(m, key))).toEqual(conflict("status", "notFinished"));
    expect(await written(m.order)).toEqual(before);
    expect((await send(m, arrival(m))).statusCode).toBe(200);
    expect((await send(m, p)).statusCode).toBe(200);
    expect((await cash(m, key)).statusCode).toBe(200);
  });

  it("LIV-10 R402 a proof before the arrival: 409, nothing written; the same event id is verified once the arrival is in", async () => {
    const m = await acceptedThenOffline("delivery", 1);
    const p = offlineProof(m.at.first);
    const before = await written(m.order);
    expect(answer(await prove(m, 0, p))).toEqual(conflict("status", "illegalMove"));
    expect(await written(m.order)).toEqual(before);
    expect((await send(m, arrival(m))).statusCode).toBe(200);
    const res = await prove(m, 0, p);
    expect([res.statusCode, res.json().proof_status, res.json().mission_status]).toEqual([
      200,
      "verified",
      "finished",
    ]);
  });
});

describe("LIV-10 staff acted while the phone was offline", () => {
  /** After the driver's (unsent) work on the phone, before the phone is back. */
  const cancel = async (order: string) =>
    env.staffPost(await env.staff("operations"), `/v1/orders/${order}/cancel`, {
      accepted_fee: "none",
    });
  const takeBack = async (mission: string): Promise<Res> => {
    const s = await env.staff("operations");
    return env.app.inject({
      method: "DELETE",
      url: `/v1/dispatch/assignments?mission_id=${mission}&from=accepted`,
      remoteAddress: "10.26.0.1",
      headers: {
        cookie: `session=${s.cookie}`,
        origin: ORIGIN,
        "idempotency-key": randomUUID(),
      },
    }) as unknown as Promise<Res>;
  };

  for (const [name, act, endReason, orderStatus] of [
    ["the order is canceled", (m: M) => cancel(m.order), "orderCanceled", "canceled"],
    ["the pickup is taken back", (m: M) => takeBack(m.mission), "driverRemoved", "confirmed"],
  ] as const) {
    it(`LIV-10 ${name}: the late arrival, pickedUp, cash and proof are refused and write nothing`, async () => {
      const m = await acceptedThenOffline("pickup");
      const acted = await act(m);
      expect(acted.statusCode, JSON.stringify(acted.json())).toBe(200);
      expect(await missionRow(m.mission)).toMatchObject({
        status: "finished",
        end_reason: endReason,
        arrived_at: null,
      });
      const before = await written(m.order);
      expect(before.order).toBe(orderStatus);

      expect(answer(await send(m, arrival(m)))).toEqual(conflict("status", "illegalMove"));
      expect(answer(await send(m, pickedUp(m)))).toEqual(conflict("status", "illegalMove"));
      expect(answer(await cash(m, randomUUID()))).toEqual(conflict("status", "notFinished"));
      // A pickup order has no delivery mission of this driver: its parcel is not found.
      const proof = await prove(m, 0, offlineProof(m.at.first));
      expect([proof.statusCode, proof.json().error.code]).toEqual([404, "NOT_FOUND"]);
      expect(await written(m.order)).toEqual(before);
    });
  }

  it("LIV-10 a delivery the driver accepted can be neither canceled nor taken back, so its late arrival and proof pass", async () => {
    const m = await acceptedThenOffline("delivery", 1);
    const before = await written(m.order);
    expect(answer(await cancel(m.order))).toEqual(conflict("status", "claimOnly"));
    expect(answer(await takeBack(m.mission))).toEqual(conflict("mission", "notUnassignable"));
    expect(await written(m.order)).toEqual(before);
    expect((await send(m, arrival(m))).statusCode).toBe(200);
    const res = await prove(m, 0, offlineProof(m.at.first));
    expect([res.statusCode, res.json().proof_status]).toEqual([200, "verified"]);
  });
});
