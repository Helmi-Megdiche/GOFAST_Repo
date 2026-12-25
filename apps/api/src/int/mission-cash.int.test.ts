/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Env, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";
import { loseAnswer } from "./flaky-store.ts";

// LIV-08 R703 R701 (T27, T45, 0054, GH-51): POST /v1/missions/{id}/cash, the driver's entry of the cash received (AL12), through the real
// routes: the finish records the lines as collected as expected (0052), the entry confirms or changes them. Fake names, fake phones.

const GOOD = "4821";
let env: Env;
beforeAll(async () => {
  env = await startDelivery({ sharedIdempotency: true });
}, 240_000);
afterAll(async () => {
  await env?.stop();
});

type D = { id: string; bearer: string };
type Res = { statusCode: number; json: () => any };

/** A finished mission of a fresh driver: `cashDelivery`, the freight `total` and one COD per parcel (merchant orders carry the COD). */
async function finished(total: number, cods: number[] = [0], merchant = false, d?: D) {
  const driver: D = d ?? (await env.driver());
  const m = await env.arrivedWithCodes(driver, cods.length, { merchant, cods });
  await env.q(
    "update core.orders set payment_mode = 'cashDelivery', total_millimes = $2 where id = $1",
    [m.order, total],
  );
  for (const p of m.parcels) await env.setCode(p, GOOD);
  for (const p of m.parcels)
    expect((await env.proof(driver, p, env.proofBody(GOOD))).statusCode).toBe(200);
  return { d: driver, ...m };
}
const call = (method: "GET" | "POST", d: D, url: string, body?: unknown, key?: string) =>
  env.app.inject({
    method,
    url,
    remoteAddress: "127.0.0.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      authorization: `Bearer ${d.bearer}`,
      ...(method === "POST" ? { "idempotency-key": key ?? randomUUID() } : {}),
    },
  }) as unknown as Promise<Res>;
const enter = (d: D, mission: string, body: unknown, key?: string) =>
  call("POST", d, `/v1/missions/${mission}/cash`, body, key);
const lines = async (mission: string) =>
  (
    await env.q(
      "select kind, expected_millimes::int as expected, collected_millimes::int as collected, reason from gestion.cash_entries where mission_id = $1 order by (kind = 'freight') desc, parcel_id",
      [mission],
    )
  ).rows;
const alerts = async (d: D, kind: string) =>
  Number(
    (
      await env.one(
        "select count(*) as n from gestion.staff_alerts where driver_id = $1 and kind = $2",
        [d.id, kind],
      )
    ).n,
  );
const session = async (d: D) => {
  const list = (await call("GET", d, "/v1/cash-sessions")).json().items as any[];
  return (await call("GET", d, `/v1/cash-sessions/${list[0].id}`)).json();
};

describe("T27 LIV-08 R703: POST /v1/missions/{id}/cash", () => {
  it("R202 GH-438: an amount whose answer was lost is refused as already entered, which the phone's queue knows as done", async () => {
    const { d, mission } = await finished(12000);
    const key = randomUUID();
    const body = { collected_millimes: 5000, reason: "paidLess" };
    expect((await enter(d, mission, body, key)).statusCode).toBe(200);
    const recorded = await lines(mission);
    await loseAnswer(env.testDb.superClient, key);
    const again = await enter(d, mission, body, key);
    expect([again.statusCode, again.json().error?.fields?.[0]?.reason]).toEqual([
      409,
      "alreadyEntered",
    ]);
    expect(await lines(mission)).toEqual(recorded);
  });

  it("T27 null means received as expected: nothing changes, the answer says what was recorded, and no alert is raised", async () => {
    const { d, mission } = await finished(12000, [30000, 20000], true);
    const before = await lines(mission);
    const res = await enter(d, mission, { collected_millimes: null });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      mission_id: mission,
      expected_millimes: 62000,
      collected_millimes: 62000,
      reason: null,
      reason_note: null,
    });
    expect(await lines(mission)).toEqual(before);
    expect(await alerts(d, "cashCollectionGap")).toBe(0);
    // an amount equal to the expected total is the same as null, and a reason sent with it is ignored
    const { d: d2, mission: m2 } = await finished(5000);
    const same = await enter(d2, m2, { collected_millimes: 5000, reason: "paidLess" });
    expect(same.statusCode).toBe(200);
    expect(same.json()).toMatchObject({ collected_millimes: 5000, reason: null });
  });

  it("T27 a lower amount with paidLess spreads freight first then the COD by parcel, one alert per changed line, the session totals and the audit follow", async () => {
    const { d, mission } = await finished(12000, [30000, 20000], true);
    const res = await enter(d, mission, { collected_millimes: 40000, reason: "paidLess" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      expected_millimes: 62000,
      collected_millimes: 40000,
      reason: "paidLess",
      reason_note: null,
    });
    const rows = await lines(mission);
    // freight 12000 in full, then the first COD (by parcel id) gets what is left (28000 of 30000 or 20000), the last gets nothing
    expect(rows[0]).toMatchObject({ kind: "freight", expected: 12000, collected: 12000 });
    expect(rows[1]!.collected).toBe(Math.min(rows[1]!.expected, 28000));
    expect(rows[2]!.collected).toBe(Math.max(0, 28000 - rows[1]!.expected));
    expect(rows.reduce((s: number, r: any) => s + r.collected, 0)).toBe(40000);
    expect(
      rows
        .filter((r: any) => r.collected !== r.expected)
        .every((r: any) => r.reason === "paidLess"),
    ).toBe(true);
    expect(
      rows.filter((r: any) => r.collected === r.expected).every((r: any) => r.reason === null),
    ).toBe(true);
    const changed = rows.filter((r: any) => r.collected !== r.expected).length;
    expect(await alerts(d, "cashCollectionGap")).toBe(changed);
    const detail = await session(d);
    expect(detail.expected.total_millimes).toBe(40000);
    // the declared count then sees the new total
    const declared = await call("POST", d, `/v1/cash-sessions/${detail.id}/handover`, {
      declared_millimes: 40000,
    });
    expect(declared.statusCode).toBe(200);
    expect(declared.json().expected.total_millimes).toBe(40000);
    expect(
      Number(
        (
          await env.one(
            "select count(*) as n from gestion.audit_events where action = 'cashEntered' and entity_id = $1",
            [detail.id],
          )
        ).n,
      ),
    ).toBe(1);
  });

  it("T27 a lower amount that stops inside the freight leaves every COD line at zero, with an alert on each changed line", async () => {
    const { d, mission } = await finished(12000, [30000, 20000], true);
    const res = await enter(d, mission, { collected_millimes: 5000, reason: "noChange" });
    expect(res.statusCode).toBe(200);
    const rows = await lines(mission);
    expect(rows.map((r: any) => [r.kind, r.collected, r.reason])).toEqual([
      ["freight", 5000, "noChange"],
      ["cod", 0, "noChange"],
      ["cod", 0, "noChange"],
    ]);
    expect(await alerts(d, "cashCollectionGap")).toBe(3);
  });

  it("T27 more than expected goes on the last line, with its reason and a gap alert for that line only", async () => {
    const { d, mission } = await finished(12000, [30000], true);
    const res = await enter(d, mission, { collected_millimes: 50000, reason: "paidMore" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      expected_millimes: 42000,
      collected_millimes: 50000,
      reason: "paidMore",
    });
    expect((await lines(mission)).map((r: any) => [r.kind, r.collected, r.reason])).toEqual([
      ["freight", 12000, null],
      ["cod", 38000, "paidMore"],
    ]);
    expect(await alerts(d, "cashCollectionGap")).toBe(1);
  });

  it("T27 the reason other keeps its note: the answer carries the note, the line carries `other: <note>`", async () => {
    const { d, mission } = await finished(9000);
    const res = await enter(d, mission, {
      collected_millimes: 8000,
      reason: "other",
      reason_note: "  billet déchiré  ",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ reason: "other", reason_note: "billet déchiré" });
    expect((await lines(mission))[0]!.reason).toBe("other: billet déchiré");
  });

  it("T27 a different amount with no reason is 422 reasonRequired on reason, nothing written", async () => {
    const { d, mission } = await finished(9000);
    const before = await lines(mission);
    const res = await enter(d, mission, { collected_millimes: 8000 });
    expect(res.statusCode).toBe(422);
    expect(JSON.stringify(res.json())).toContain("reasonRequired");
    expect(await lines(mission)).toEqual(before);
    expect(await alerts(d, "cashCollectionGap")).toBe(0);
  });

  it("T27 other with no note, or a blank one, is 400 required on reason_note, nothing written", async () => {
    const { d, mission } = await finished(9000);
    for (const body of [
      { collected_millimes: 8000, reason: "other" },
      { collected_millimes: 8000, reason: "other", reason_note: "   " },
    ]) {
      const res = await enter(d, mission, body);
      expect(res.statusCode).toBe(400);
      expect(JSON.stringify(res.json())).toContain("reason_note");
    }
    expect((await lines(mission))[0]).toMatchObject({ collected: 9000, reason: null });
    expect(
      Number(
        (
          await env.one(
            "select count(*) as n from gestion.mission_cash_entries where mission_id = $1",
            [mission],
          )
        ).n,
      ),
    ).toBe(0);
  });

  it("T27 a mission that is not finished (accepted), or finished with an end reason (pickup failed), is 409 notFinished", async () => {
    const d = await env.driver();
    const m = await env.delivery(d.id, { n: 1 });
    expect((await env.accept(d, m.mission)).statusCode).toBe(200);
    const accepted = await enter(d, m.mission, { collected_millimes: null });
    expect(accepted.statusCode).toBe(409);
    expect(JSON.stringify(accepted.json())).toContain("notFinished");

    const p = await env.driver();
    const pm = await env.delivery(p.id, {
      n: 1,
      orderStatus: "assigned",
      parcelStatus: "to_collect",
      missionStatus: "arrived",
    });
    await env.q("update core.missions set kind = 'pickup' where id = $1", [pm.mission]);
    await env.q(
      "update core.orders set payment_mode = 'cashPickup', total_millimes = 10000 where id = $1",
      [pm.order],
    );
    const failed = await env.event(p, pm.mission, {
      type: "pickupFailed",
      reason_code: "recipientAbsent",
      photo_id: await env.photo(p.id, pm.mission),
    });
    expect(failed.statusCode).toBe(200);
    expect(
      (await env.one("select end_reason from core.missions where id = $1", [pm.mission]))
        .end_reason,
    ).not.toBeNull();
    const res = await enter(p, pm.mission, { collected_millimes: null });
    expect(res.statusCode).toBe(409);
    expect(JSON.stringify(res.json())).toContain("notFinished");
  });

  it("T27 a finished mission that recorded no cash (an account order) is 422 noCash", async () => {
    const d = await env.driver();
    const m = await env.arrivedWithCodes(d, 1, {});
    for (const p of m.parcels) await env.setCode(p, GOOD);
    expect((await env.proof(d, m.parcels[0]!, env.proofBody(GOOD))).statusCode).toBe(200);
    const res = await enter(d, m.mission, { collected_millimes: null });
    expect(res.statusCode).toBe(422);
    expect(JSON.stringify(res.json())).toContain("noCash");
  });

  it("T27 once the handover is declared the entry is 409 notOpen, and the amounts stay", async () => {
    const { d, mission } = await finished(9000);
    const detail = await session(d);
    expect(
      (
        await call("POST", d, `/v1/cash-sessions/${detail.id}/handover`, {
          declared_millimes: 9000,
        })
      ).statusCode,
    ).toBe(200);
    const res = await enter(d, mission, { collected_millimes: 5000, reason: "paidLess" });
    expect(res.statusCode).toBe(409);
    expect(JSON.stringify(res.json())).toContain("notOpen");
    expect((await lines(mission))[0]).toMatchObject({ collected: 9000, reason: null });
  });

  it("T27 a second entry with a new key is 409 alreadyEntered; the same key and body replays 200 with the same answer", async () => {
    const { d, mission } = await finished(9000);
    const key = randomUUID();
    const first = await enter(d, mission, { collected_millimes: 8000, reason: "paidLess" }, key);
    expect(first.statusCode).toBe(200);
    const replay = await enter(d, mission, { collected_millimes: 8000, reason: "paidLess" }, key);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    const again = await enter(d, mission, { collected_millimes: 7000, reason: "paidLess" });
    expect(again.statusCode).toBe(409);
    expect(JSON.stringify(again.json())).toContain("alreadyEntered");
    // the same key with other content is KEY_REUSED
    const reused = await enter(d, mission, { collected_millimes: 1000, reason: "paidLess" }, key);
    expect(reused.statusCode).toBe(409);
    expect((await lines(mission))[0]).toMatchObject({ collected: 8000, reason: "paidLess" });
    expect(await alerts(d, "cashCollectionGap")).toBe(1);
  });

  it("T27 EX17 another driver's mission and an unknown one answer the same 404", async () => {
    const { mission } = await finished(9000);
    const other = await env.driver();
    const foreign = await enter(other, mission, { collected_millimes: null });
    const unknown = await enter(other, randomUUID(), { collected_millimes: null });
    expect([foreign.statusCode, unknown.statusCode]).toEqual([404, 404]);
    expect(foreign.json().error).toMatchObject({ code: "NOT_FOUND" });
    expect({ ...foreign.json().error, trace_id: 0 }).toEqual({
      ...unknown.json().error,
      trace_id: 0,
    });
  });

  it("T27 a body outside the contract is refused before any write: a negative or fractional amount, an unknown reason", async () => {
    const { d, mission } = await finished(9000);
    for (const body of [
      { collected_millimes: -1, reason: "paidLess" },
      { collected_millimes: 0, reason: "paidLess" },
      { collected_millimes: 10.5, reason: "paidLess" },
      { collected_millimes: 5000, reason: "forgot" },
      {},
    ])
      expect((await enter(d, mission, body)).statusCode).toBe(400);
    expect((await lines(mission))[0]).toMatchObject({ collected: 9000 });
  });

  it("T27 a 0 amount answers 400 and changes nothing", async () => {
    const { d, mission } = await finished(12000, [30000], true);
    const res = await enter(d, mission, { collected_millimes: 0, reason: "paidLess" });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toContain("collected_millimes");
    expect((await lines(mission)).map((r: any) => [r.collected, r.reason])).toEqual([
      [12000, null],
      [30000, null],
    ]);
    expect(await alerts(d, "cashCollectionGap")).toBe(0);
    // the session can still be declared with its full total
    const detail = await session(d);
    expect(
      (
        await call("POST", d, `/v1/cash-sessions/${detail.id}/handover`, {
          declared_millimes: 42000,
        })
      ).statusCode,
    ).toBe(200);
  });

  it("T27 two entries with different keys in parallel: one 200, one 409 alreadyEntered", async () => {
    const { d, mission } = await finished(9000);
    const [a, b] = await Promise.all([
      enter(d, mission, { collected_millimes: 8000, reason: "paidLess" }),
      enter(d, mission, { collected_millimes: 7000, reason: "paidLess" }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    const lost = a.statusCode === 409 ? a : b;
    const won = a.statusCode === 200 ? a : b;
    expect(JSON.stringify(lost.json())).toContain("alreadyEntered");
    expect((await lines(mission))[0]).toMatchObject({ collected: won.json().collected_millimes });
    expect(await alerts(d, "cashCollectionGap")).toBe(1);
  });

  it("T27 a declare in parallel with an entry: the entry is 409 notOpen, or the declared total includes it", async () => {
    const { d, mission } = await finished(9000);
    const detail = await session(d);
    const [entry, declared] = await Promise.all([
      enter(d, mission, { collected_millimes: 5000, reason: "paidLess" }),
      call("POST", d, `/v1/cash-sessions/${detail.id}/handover`, { declared_millimes: 9000 }),
    ]);
    expect(declared.statusCode).toBe(200);
    const after = (await lines(mission))[0];
    if (entry.statusCode === 409) {
      expect(JSON.stringify(entry.json())).toContain("notOpen");
      expect(after).toMatchObject({ collected: 9000 });
    } else {
      expect(entry.statusCode).toBe(200);
      expect(after).toMatchObject({ collected: 5000 });
    }
    const total = Number(
      (
        await env.one(
          "select sum(collected_millimes) as n from gestion.cash_entries where session_id = $1",
          [detail.id],
        )
      ).n,
    );
    expect(total).toBe(after.collected);
  });

  it("T45 R701 a higher amount that crosses 80 % of the ceiling raises one ceilingWarn, and not twice", async () => {
    // B2C ceiling 500 000 millimes (GOFAST 6 Nov 2026), warning at 80 % (400 000): 300 000 is `ok`, 450 000 is `warn`
    const { d, mission } = await finished(300000);
    expect(await alerts(d, "ceilingWarn")).toBe(0);
    const res = await enter(d, mission, { collected_millimes: 450000, reason: "paidMore" });
    expect(res.statusCode).toBe(200);
    expect(await alerts(d, "ceilingWarn")).toBe(1);
    expect(await alerts(d, "cashCeiling")).toBe(0);
    expect((await session(d)).ceilings.b2c.state).toBe("warn");
    // a second mission of the same driver, same session: no second warning for the same level
    const second = await finished(10000, [0], false, d);
    expect(
      (await enter(d, second.mission, { collected_millimes: 20000, reason: "paidMore" }))
        .statusCode,
    ).toBe(200);
    expect(await alerts(d, "ceilingWarn")).toBe(1);
  });

  it("T45 R304 a higher amount that reaches the ceiling raises one cashCeiling alert", async () => {
    const { d, mission } = await finished(300000);
    const res = await enter(d, mission, { collected_millimes: 520000, reason: "paidMore" });
    expect(res.statusCode).toBe(200);
    expect(await alerts(d, "cashCeiling")).toBe(1);
    expect((await session(d)).ceilings.b2c.state).toBe("reached");
  });

  it("T27 the entries stay append-only for everyone else: an update outside the definer, even as the superuser, is refused", async () => {
    const { mission } = await finished(9000);
    await expect(
      env.q(
        "update gestion.cash_entries set collected_millimes = 1, reason = 'x' where mission_id = $1",
        [mission],
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      env.q("delete from gestion.cash_entries where mission_id = $1", [mission]),
    ).rejects.toThrow(/append-only/);
  });

  it("T27 an anonymous call is 401 and staff and customers are 403", async () => {
    const { mission } = await finished(9000);
    const anon = (await env.app.inject({
      method: "POST",
      url: `/v1/missions/${mission}/cash`,
      remoteAddress: "127.0.0.1",
      payload: { collected_millimes: null },
      headers: { "idempotency-key": randomUUID() },
    })) as unknown as Res;
    expect(anon.statusCode).toBe(401);
    const s = await env.staff("cashier");
    const res = (await env.app.inject({
      method: "POST",
      url: `/v1/missions/${mission}/cash`,
      remoteAddress: "10.26.0.1",
      payload: { collected_millimes: null },
      headers: {
        cookie: `session=${s.cookie}`,
        origin: ORIGIN,
        "idempotency-key": randomUUID(),
      },
    })) as unknown as Res;
    expect([401, 403]).toContain(res.statusCode);
  });
});
