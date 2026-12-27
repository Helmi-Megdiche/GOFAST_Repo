/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Env, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";

// FIN-06 LIV-08 R304 R607 R701 (T14, T27, T45, 0052): the cash is recorded when a mission finishes, through the real routes (the proof of the
// last parcel, the pickup event, the failed delivery) and read back through GET /v1/cash-sessions as the driver. Fake names, fake phones.
// The ceilings are the provisional ones (B2C 500 000 millimes, warning at 80 %): no setting is lowered.

const GOOD = "4821";
let env: Env;
beforeAll(async () => {
  env = await startDelivery();
}, 240_000);
afterAll(async () => {
  await env?.stop();
});

type D = { id: string; bearer: string };
type Cash = { payment?: string; total?: number; cods?: number[]; merchant?: boolean };

/** An `arrived` delivery mission of a fresh driver (or of `d`), the order set to `payment`, `total` and one COD amount per parcel. */
async function arrived(c: Cash = {}, d?: D) {
  const driver: D = d ?? (await env.driver());
  const cods = c.cods ?? [0];
  const m = await env.arrivedWithCodes(driver, cods.length, { merchant: c.merchant, cods });
  await env.q("update core.orders set payment_mode = $2, total_millimes = $3 where id = $1", [
    m.order,
    c.payment ?? "account",
    c.total ?? 10000,
  ]);
  for (const p of m.parcels) await env.setCode(p, GOOD);
  return { d: driver, ...m };
}
/** Hands every parcel over with the code, by the proof route; returns the answers. */
async function handOver(d: D, parcels: string[]) {
  const out = [];
  for (const p of parcels) out.push(await env.proof(d, p, env.proofBody(GOOD)));
  return out;
}
const get = (d: D, url: string) =>
  env.app.inject({
    method: "GET",
    url,
    remoteAddress: "127.0.0.1",
    headers: { authorization: `Bearer ${d.bearer}` },
  }) as unknown as Promise<{ statusCode: number; json: () => any }>;
/** The driver's own sessions, then the detail of the first one. */
async function sessions(d: D) {
  const list = await get(d, "/v1/cash-sessions");
  expect(list.statusCode).toBe(200);
  const items = list.json().items as any[];
  const detail = items.length ? (await get(d, `/v1/cash-sessions/${items[0].id}`)).json() : null;
  return { items, detail };
}
const alerts = (d: D) =>
  env
    .q(
      "select kind, rule, recipient_role from gestion.staff_alerts where entity_id in (select id::text from gestion.cash_sessions where driver_id = $1) or entity_id = $1::text order by kind",
      [d.id],
    )
    .then((r) => r.rows);
const entryCount = async (mission: string) =>
  Number(
    (
      await env.one("select count(*) as n from gestion.cash_entries where mission_id = $1", [
        mission,
      ])
    ).n,
  );

describe("T27 FIN-06 R607: the cash is recorded when the last parcel is handed over", () => {
  it("T27 a merchant cashDelivery order with COD parcels: the driver's session shows the expected freight and COD, the entries carry the mission, a replayed proof adds nothing", async () => {
    const { d, mission, order, parcels } = await arrived({
      payment: "cashDelivery",
      total: 12000,
      cods: [30000, 20000, 10000],
      merchant: true,
    });
    const first = await handOver(d, parcels.slice(0, 2));
    expect(first.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(await entryCount(mission)).toBe(0); // the mission is not finished: nothing is recorded yet
    const body = env.proofBody(GOOD);
    const last = await env.proof(d, parcels[2]!, body);
    expect(last.json()).toMatchObject({ mission_status: "finished" });

    const { items, detail } = await sessions(d);
    expect(items).toHaveLength(1);
    expect(detail).toMatchObject({
      status: "open",
      expected: {
        total_millimes: 72000,
        freight_millimes: 12000,
        cod_millimes: 60000,
        b2b_millimes: 72000,
        b2c_millimes: 0,
      },
    });
    expect(detail.entries).toHaveLength(4);
    expect(detail.entries.every((e: any) => e.mission_id === mission)).toBe(true);
    expect(
      detail.entries.map((e: any) => [e.kind, e.expected_millimes, e.collected_millimes]).sort(),
    ).toEqual([
      ["cod", 10000, 10000],
      ["cod", 20000, 20000],
      ["cod", 30000, 30000],
      ["freight", 12000, 12000],
    ]);
    const finishedAt = (
      await env.one("select finished_at from core.missions where id = $1", [mission])
    ).finished_at as Date;
    const at = await env.q(
      "select distinct collected_at from gestion.cash_entries where order_id = $1",
      [order],
    );
    expect(at.rows.map((r) => new Date(r.collected_at).getTime())).toEqual([finishedAt.getTime()]);

    // the same proof sent again (same event id): the route answers the first answer, and nothing more is recorded
    const again = await env.proof(d, parcels[2]!, body);
    expect(again.statusCode).toBe(200);
    expect(await entryCount(mission)).toBe(4);
    expect((await sessions(d)).items).toHaveLength(1);
  });

  it("T27 a cashPickup order picked up: the freight is on the session at the pickup; its delivery adds no freight again", async () => {
    const d: D = await env.driver();
    const m = await env.delivery(d.id, {
      n: 2,
      orderStatus: "assigned",
      parcelStatus: "to_collect",
      missionStatus: "arrived",
    });
    await env.q("update core.missions set kind = 'pickup' where id = $1", [m.mission]);
    await env.q(
      "update core.orders set payment_mode = 'cashPickup', total_millimes = 10000 where id = $1",
      [m.order],
    );
    const barcodes = (
      await env.q("select barcode from core.parcels where order_id = $1 order by position", [
        m.order,
      ])
    ).rows.map((r) => r.barcode as string);
    const picked = await env.event(d, m.mission, { type: "pickedUp", parcels: barcodes });
    expect(picked.statusCode).toBe(200);

    const atPickup = await sessions(d);
    expect(atPickup.detail).toMatchObject({
      expected: { total_millimes: 10000, freight_millimes: 10000, cod_millimes: 0 },
    });
    expect(atPickup.detail.entries.map((e: any) => [e.kind, e.mission_id])).toEqual([
      ["freight", m.mission],
    ]);

    // the delivery leg of the same order: accepted, arrived, handed over
    const del = (
      await env.one("select id from core.missions where order_id = $1 and kind = 'delivery'", [
        m.order,
      ])
    ).id as string;
    expect((await env.accept(d, del)).statusCode).toBe(200);
    env.clock.now += 30 * 60_000;
    expect((await env.event(d, del, { type: "arrived" })).statusCode).toBe(200);
    for (const p of m.parcels) await env.setCode(p, GOOD);
    const done = await handOver(d, m.parcels);
    expect(done[1]!.json()).toMatchObject({ mission_status: "finished" });
    expect(await entryCount(del)).toBe(0);
    const after = await sessions(d);
    expect(after.detail.expected.total_millimes).toBe(10000);
    expect(after.detail.entries).toHaveLength(1);
  });

  it("T27 a delivery failed for every parcel records nothing and opens no session; an account order with no COD records nothing either", async () => {
    const failedRun = await arrived({
      payment: "cashDelivery",
      total: 12000,
      cods: [30000, 20000],
      merchant: true,
    });
    const reasons = [];
    for (const p of failedRun.parcels)
      reasons.push({
        parcel_id: p,
        reason_code: "recipientAbsent",
        photo_id: await env.photo(failedRun.d.id, failedRun.mission),
        offline_failed_attempts: 0,
      });
    const res = await env.event(failedRun.d, failedRun.mission, {
      type: "deliveryFailed",
      parcels: reasons,
    });
    expect(res.statusCode).toBe(200);
    expect(
      await env.one("select status, end_reason from core.missions where id = $1", [
        failedRun.mission,
      ]),
    ).toEqual({ status: "finished", end_reason: null });
    expect(await entryCount(failedRun.mission)).toBe(0);
    expect((await sessions(failedRun.d)).items).toEqual([]);

    const account = await arrived({ payment: "account", total: 12000, cods: [0] });
    expect((await handOver(account.d, account.parcels))[0]!.json()).toMatchObject({
      mission_status: "finished",
    });
    expect(await entryCount(account.mission)).toBe(0);
    expect((await sessions(account.d)).items).toEqual([]);
  });

  it("T27 FIN-06 a partial delivery: one parcel handed over, one failed: the driver's session counts the freight and the COD of the delivered parcel only", async () => {
    const { d, mission, parcels } = await arrived({
      payment: "cashDelivery",
      total: 12000,
      cods: [30000, 20000],
      merchant: true,
    });
    expect((await env.proof(d, parcels[0]!, env.proofBody(GOOD))).statusCode).toBe(200);
    expect(await entryCount(mission)).toBe(0); // the second parcel is still in transit
    const failed = await env.event(d, mission, {
      type: "deliveryFailed",
      parcels: [
        {
          parcel_id: parcels[1]!,
          reason_code: "recipientAbsent",
          photo_id: await env.photo(d.id, mission),
          offline_failed_attempts: 0,
        },
      ],
    });
    expect(failed.statusCode).toBe(200);
    // What the phone reads to open AL12: the mission total, failed parcel included, and who was handed over.
    expect(failed.json()).toMatchObject({ status: "finished", cash_to_collect_millimes: 62000 });
    expect(
      failed
        .json()
        .parcels.items.map((i: any) => i.outcome)
        .sort(),
    ).toEqual(["delivered", "failed"]);

    const { items, detail } = await sessions(d);
    expect(items).toHaveLength(1);
    expect(detail).toMatchObject({
      status: "open",
      expected: { total_millimes: 42000, freight_millimes: 12000, cod_millimes: 30000 },
    });
    expect(
      detail.entries.map((e: any) => [e.kind, e.expected_millimes, e.mission_id]).sort(),
    ).toEqual([
      ["cod", 30000, mission],
      ["freight", 12000, mission],
    ]);
    // AL12: the amount the driver types is taken against what is due, not the mission total.
    const entered = await env.app.inject({
      method: "POST",
      url: `/v1/missions/${mission}/cash`,
      remoteAddress: "127.0.0.1",
      headers: {
        authorization: `Bearer ${d.bearer}`,
        origin: ORIGIN,
        "idempotency-key": randomUUID(),
      },
      payload: { collected_millimes: 40000, reason: "paidLess" },
    });
    expect(entered.statusCode).toBe(200);
    expect(entered.json()).toMatchObject({ expected_millimes: 42000, collected_millimes: 40000 });
  });

  it("T27 a finish by someone other than the mission's driver (another account signed in) records nothing and does not fail", async () => {
    const { d, mission } = await arrived({ payment: "cashDelivery", total: 12000 });
    const other = await env.driver();
    await env.q(
      "update core.parcels set status = 'handed_over' where order_id = (select order_id from core.missions where id = $1)",
      [mission],
    );
    // another account is signed in (a staff move, another driver): the finish goes through, the cash is not recorded (0052)
    await env.q(
      `begin;
       select set_config('app.user_id', '${other.id}', true);
       update core.missions set status = 'finished', finished_at = now() where id = '${mission}';
       commit;`,
    );
    expect(
      (await env.one("select status from core.missions where id = $1", [mission])).status,
    ).toBe("finished");
    expect(await entryCount(mission)).toBe(0);
    expect((await sessions(d)).items).toEqual([]);
    expect((await sessions(other)).items).toEqual([]);
  });
});

describe("T45 R701: the warning at 80 % of the ceiling", () => {
  it("T45 deliveries that bring the B2C cash to 80 % of 500 000: the ceiling state is warn and logistics gets one ceilingWarn, not one per delivery", async () => {
    const d: D = await env.driver();
    const one = await arrived({ payment: "cashDelivery", total: 255000 }, d);
    await handOver(d, one.parcels);
    expect((await sessions(d)).detail.ceilings.b2c).toMatchObject({
      held_millimes: 255000,
      state: "ok",
    });
    expect(await alerts(d)).toEqual([]);

    const two = await arrived({ payment: "cashDelivery", total: 155000 }, d);
    await handOver(d, two.parcels);
    const { items, detail } = await sessions(d);
    expect(items).toHaveLength(1);
    expect(detail.ceilings.b2c).toMatchObject({
      held_millimes: 410000,
      ceiling_millimes: 500000,
      state: "warn",
    });
    expect(await alerts(d)).toEqual([
      { kind: "ceilingWarn", rule: "R701", recipient_role: "logistics" },
    ]);

    const three = await arrived({ payment: "cashDelivery", total: 10000 }, d);
    await handOver(d, three.parcels);
    expect((await sessions(d)).detail.ceilings.b2c.state).toBe("warn");
    expect(await alerts(d)).toHaveLength(1);
  });
});

describe("T14 R304 with real session data: a driver at the ceiling takes no more cash", () => {
  it("T14 deliveries that bring the B2C cash to the ceiling raise one cashCeiling alert; a new cashPickup order for that driver is 422 cashCeiling and nothing is written; an account order is still 201", async () => {
    const d: D = await env.driver();
    await readyDriver(env.q, d.id);
    const a = await arrived({ payment: "cashDelivery", total: 300000 }, d);
    await handOver(d, a.parcels);
    const b = await arrived({ payment: "cashDelivery", total: 200000 }, d);
    await handOver(d, b.parcels);
    expect((await sessions(d)).detail.ceilings.b2c).toMatchObject({
      held_millimes: 500000,
      state: "reached",
    });
    // 300 000 is below the warning (400 000): the second delivery goes from ok straight to the ceiling, one alert
    expect(await alerts(d)).toEqual([
      { kind: "cashCeiling", rule: "R304", recipient_role: "logistics" },
    ]);

    // two confirmed orders waiting for a driver (no mission): the fixture creates a mission, removed here
    const confirmed = async (payment: string) => {
      const x = await env.delivery(d.id, {
        n: 1,
        parcelStatus: "to_collect",
        orderStatus: "confirmed",
      });
      await env.q("delete from core.missions where id = $1", [x.mission]);
      await env.q(
        "update core.orders set payment_mode = $2, total_millimes = 10000, departure_zone_id = (select id from core.zones order by name limit 1) where id = $1",
        [x.order, payment],
      );
      return x.order;
    };
    const ops = await env.staff("operations");
    const assign = (order: string) =>
      env.app.inject({
        method: "POST",
        url: "/v1/dispatch/assignments",
        remoteAddress: "10.26.0.1",
        payload: { order_id: order, driver_id: d.id },
        headers: {
          cookie: `session=${ops.cookie}`,
          origin: "https://gofast.example",
          "idempotency-key": randomUUID(),
        },
      }) as unknown as Promise<{ statusCode: number; json: () => any }>;
    const written = (order: string) =>
      env.one(
        "select (select count(*) from core.missions where order_id = $1)::int as missions, (select status from core.orders where id = $1) as status",
        [order],
      );

    // LIVE3 (0061): the phone's live channel open at the API clock (moved ahead by the deliveries), so only the cash rule refuses the app offer
    await env.q(
      "update core.driver_devices set live_seen_at = $2 where driver_id = $1 and removed_at is null",
      [d.id, new Date(env.clock.now).toISOString()],
    );
    const cashOrder = await confirmed("cashPickup");
    const refused = await assign(cashOrder);
    expect([refused.statusCode, refused.json().error.code, refused.json().error.fields]).toEqual([
      422,
      "RULE_REFUSED",
      [{ name: "driver_id", reason: "cashCeiling" }],
    ]);
    expect(await written(cashOrder)).toEqual({ missions: 0, status: "confirmed" });

    const accountOrder = await confirmed("account");
    expect((await assign(accountOrder)).statusCode).toBe(201);
  });
});

describe("T14 T27 R304 D8: the approval covers one mission only, end to end", () => {
  it("T14 R304 D8: the approved offer is accepted and picked up, the cash is recorded, and the next cash mission of this driver is refused cashCeiling", async () => {
    const d: D = await env.driver();
    const boss = await env.staff("logistics");
    const assign = (body: Record<string, unknown>) =>
      env.app.inject({
        method: "POST",
        url: "/v1/dispatch/assignments",
        remoteAddress: "10.26.0.1",
        payload: body,
        headers: {
          cookie: `session=${boss.cookie}`,
          origin: ORIGIN,
          "idempotency-key": randomUUID(),
        },
      }) as unknown as Promise<{ statusCode: number; json: () => any }>;
    /** A confirmed merchant cashPickup order waiting for a driver. */
    const waiting = async (total: number) => {
      const m = await env.delivery(d.id, {
        n: 1,
        merchant: true,
        orderStatus: "confirmed",
        parcelStatus: "to_collect",
      });
      await env.q("delete from core.missions where id = $1", [m.mission]);
      await env.q(
        "update core.orders set payment_mode = 'cashPickup', total_millimes = $2 where id = $1",
        [m.order, total],
      );
      return m.order;
    };
    const seen = () => readyDriver(env.q, d.id, { seen: new Date(env.clock.now) });

    const order = await waiting(1_500_000);
    await seen();
    const res = await assign({
      order_id: order,
      driver_id: d.id,
      cash_approval: { reason: "client régulier", total_millimes: 1_500_000 },
    });
    expect([res.statusCode, res.json().cash_approved]).toEqual([201, true]);
    const mission = res.json().mission_id as string;
    expect((await env.accept(d, mission)).statusCode).toBe(200);
    env.clock.now += 30 * 60_000;
    expect((await env.event(d, mission, { type: "arrived" })).statusCode).toBe(200);
    const barcodes = (
      await env.q("select barcode from core.parcels where order_id = $1", [order])
    ).rows.map((r) => r.barcode as string);
    const picked = await env.event(d, mission, { type: "pickedUp", parcels: barcodes });
    expect(picked.statusCode).toBe(200);
    expect(await entryCount(mission)).toBe(1);

    const next = await waiting(5000);
    await seen();
    const refused = await assign({ order_id: next, driver_id: d.id });
    expect([refused.statusCode, refused.json().error.fields]).toEqual([
      422,
      [{ name: "driver_id", reason: "cashCeiling" }],
    ]);
  });
});
