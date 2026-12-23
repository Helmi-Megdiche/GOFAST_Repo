/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROVISIONAL } from "../provisional.ts";
import { type Env, startDelivery } from "./driver-delivery-setup.ts";

// GH-230 slice 4 (LIV-06, BO-09, R501, R502, T18, DR09, 0049): `deliveryFailed` on POST /v1/missions/{id}/events and the staff queue
// GET /v1/parcels?status=. The recette ids are in the titles: T18 (a failed delivery keeps its reason, its photo and its count; two failures
// close the retry, R501), DR09 (who reads the parcel queue). Every test says what it protects.

const GOOD = "4821";
const LIMIT = PROVISIONAL.proofCodeLimit;
let env: Env;
beforeAll(async () => {
  env = await startDelivery();
}, 240_000);
afterAll(async () => {
  await env?.stop();
});

type D = { id: string; bearer: string };
/** An arrived delivery mission with `n` parcels in transit whose code is GOOD. */
async function ready(n = 2) {
  const d: D = await env.driver();
  const m = await env.arrivedWithCodes(d, n);
  for (const p of m.parcels) await env.setCode(p, GOOD);
  return { d, ...m };
}
/** The entry of `parcels` for one parcel, with a fresh photo of the mission. */
async function failure(d: D, mission: string, parcel: string, o: Record<string, unknown> = {}) {
  return {
    parcel_id: parcel,
    reason_code: "recipientAbsent",
    photo_id: await env.photo(d.id, mission),
    offline_failed_attempts: 0,
    ...o,
  };
}
const failed = (d: D, mission: string, parcels: unknown[], extra: Record<string, unknown> = {}) =>
  env.event(d, mission, { type: "deliveryFailed", parcels, ...extra });
const parcelRow = (id: string) =>
  env.one("select status, attempts from core.parcels where id = $1", [id]);
const mission = async (id: string) =>
  await env.one("select status, end_reason, finished_at from core.missions where id = $1", [id]);
const failures = (m: string) =>
  env
    .q(
      "select parcel_id, reason_code, reason_note, photo_id from core.mission_failures where mission_id = $1 order by occurred_at, parcel_id",
      [m],
    )
    .then((r) => r.rows);
const written = async (m: string, order: string) => ({
  failures: (await failures(m)).length,
  events: (
    await env.one("select count(*)::int as n from core.status_events where order_id = $1", [order])
  ).n,
  used: (
    await env.one(
      "select count(*)::int as n from core.mission_photos where mission_id = $1 and used_at is not null",
      [m],
    )
  ).n,
});

describe("T18 R501 R502 a failed delivery keeps its reason, its photo and its count", () => {
  it("T18 one parcel of two fails: it is delivery_failed with attempts 1, the failure keeps the reason, the note and the photo (used), the mission stays arrived, the order stays in_transit", async () => {
    const { d, mission: m, order, parcels } = await ready(2);
    const f = await failure(d, m, parcels[0]!, {
      reason_code: "other",
      reason_note: "  Portail fermé ",
    });
    const res = await failed(d, m, [f]);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    expect(res.json()).toMatchObject({ id: m, kind: "delivery", status: "arrived" });
    expect(await parcelRow(parcels[0]!)).toEqual({ status: "delivery_failed", attempts: 1 });
    expect(await parcelRow(parcels[1]!)).toEqual({ status: "in_transit", attempts: 0 });
    expect(await failures(m)).toEqual([
      {
        parcel_id: parcels[0],
        reason_code: "other",
        reason_note: "Portail fermé",
        photo_id: f.photo_id,
      },
    ]);
    expect(
      (await env.one("select used_at from core.mission_photos where id = $1", [f.photo_id]))
        .used_at,
    ).not.toBeNull();
    expect((await mission(m)).status).toBe("arrived");
    // delivery_failed is not a final parcel state: the order does not move (R501)
    expect((await env.one("select status from core.orders where id = $1", [order])).status).toBe(
      "in_transit",
    );
    const event = await env.one(
      `select from_status, to_status, reason_code, actor_id from core.status_events
        where subject_type = 'parcel' and subject_id = $1 and to_status = 'delivery_failed'`,
      [parcels[0]],
    );
    expect(event).toEqual({
      from_status: "in_transit",
      to_status: "delivery_failed",
      reason_code: "other",
      actor_id: d.id,
    });
  });

  it("T18 every parcel failed (each with its own photo): the mission is finished, its history says so, the order is still in_transit", async () => {
    const { d, mission: m, order, parcels } = await ready(2);
    const res = await failed(d, m, [
      await failure(d, m, parcels[0]!, { reason_code: "phoneUnreachable" }),
      await failure(d, m, parcels[1]!, { reason_code: "recipientRefused" }),
    ]);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    expect(res.json().status).toBe("finished");
    const row = await mission(m);
    expect(row.status).toBe("finished");
    expect(row.finished_at).not.toBeNull();
    expect((await failures(m)).map((r) => r.reason_code).sort()).toEqual([
      "phoneUnreachable",
      "recipientRefused",
    ]);
    expect(
      (
        await env.one(
          `select count(*)::int as n from core.status_events where subject_type = 'mission' and subject_id = $1 and to_status = 'finished'`,
          [m],
        )
      ).n,
    ).toBe(1);
    expect((await env.one("select status from core.orders where id = $1", [order])).status).toBe(
      "in_transit",
    );
  });

  it("T18 a verified proof for one parcel and a failure for the other finish the mission, in either order; the order is delivered in part only when a parcel is final, so it stays in_transit", async () => {
    const a = await ready(2);
    expect((await env.proof(a.d, a.parcels[0]!, env.proofBody(GOOD))).json().proof_status).toBe(
      "verified",
    );
    expect((await mission(a.mission)).status).toBe("arrived");
    const first = await failed(a.d, a.mission, [await failure(a.d, a.mission, a.parcels[1]!)]);
    expect(first.json().status).toBe("finished");
    expect((await env.one("select status from core.orders where id = $1", [a.order])).status).toBe(
      "in_transit",
    );
    const b = await ready(2);
    expect(
      (await failed(b.d, b.mission, [await failure(b.d, b.mission, b.parcels[0]!)])).statusCode,
    ).toBe(200);
    const last = await env.proof(b.d, b.parcels[1]!, env.proofBody(GOOD));
    expect(last.json()).toMatchObject({ proof_status: "verified", mission_status: "finished" });
  });

  it("T18 the position is kept on each parcel change, and the phone's clock is marked untrusted past the skew", async () => {
    const { d, mission: m, parcels } = await ready(1);
    const res = await failed(d, m, [await failure(d, m, parcels[0]!)], {
      position: { lat: 36.8065, lng: 10.1815, accuracy_m: 12.5 },
      client_sent_at: env.iso(-3_600_000),
    });
    expect(res.statusCode).toBe(200);
    const rows = (
      await env.q(
        `select accuracy_m, clock_untrusted, location is not null as has_position from core.status_events
          where subject_id = any($1) and to_status in ('delivery_failed', 'finished')`,
        [[parcels[0], m]],
      )
    ).rows;
    expect(rows.length).toBe(2);
    for (const r of rows) {
      expect(r).toMatchObject({ clock_untrusted: true, has_position: true });
      expect(Number(r.accuracy_m)).toBe(12.5);
    }
  });

  it("T18 R401 offline_failed_attempts is added to the parcel's wrong-code count, capped at the limit (as a proof does)", async () => {
    const { d, mission: m, parcels } = await ready(2);
    const code = (p: string) =>
      env.one("select failed_attempts from core.delivery_codes where parcel_id = $1", [p]);
    const res = await failed(d, m, [
      await failure(d, m, parcels[0]!, { offline_failed_attempts: 2 }),
      await failure(d, m, parcels[1]!, { offline_failed_attempts: LIMIT + 7 }),
    ]);
    expect(res.statusCode).toBe(200);
    expect((await code(parcels[0]!)).failed_attempts).toBe(Math.min(2, LIMIT));
    expect((await code(parcels[1]!)).failed_attempts).toBe(LIMIT);
  });

  it("T18 the replay of the same event answers 200 with the mission and changes nothing, even though its photo is used and the mission has finished", async () => {
    const { d, mission: m, order, parcels } = await ready(1);
    const body = {
      event_id: randomUUID(),
      occurred_at: env.iso(),
      parcels: [await failure(d, m, parcels[0]!)],
    };
    const first = await failed(d, m, body.parcels, {
      event_id: body.event_id,
      occurred_at: body.occurred_at,
    });
    expect(first.json().status).toBe("finished");
    const before = await written(m, order);
    const again = await failed(d, m, body.parcels, {
      event_id: body.event_id,
      occurred_at: body.occurred_at,
    });
    expect([again.statusCode, again.json().status]).toEqual([200, "finished"]);
    expect(await written(m, order)).toEqual(before);
    expect(await parcelRow(parcels[0]!)).toEqual({ status: "delivery_failed", attempts: 1 });
  });
});

describe("T18 LIV-06 the answer order of the contract for deliveryFailed", () => {
  it("1. a body that is wrong is 400 on its field and writes nothing", async () => {
    const { d, mission: m, order, parcels } = await ready(2);
    const ok = await failure(d, m, parcels[0]!);
    const other = await failure(d, m, parcels[1]!);
    const cases: [string, unknown][] = [
      ["parcels", undefined],
      ["parcels", []],
      ["parcels", "x"],
      ["parcels[0]", "x"],
      ["parcels[0].parcel_id", [{ ...ok, parcel_id: "nope" }]],
      ["parcels[0].reason_code", [{ ...ok, reason_code: "badWeather" }]],
      ["parcels[0].reason_note", [{ ...ok, reason_code: "other" }]],
      ["parcels[0].reason_note", [{ ...ok, reason_code: "other", reason_note: "   " }]],
      ["parcels[0].reason_note", [{ ...ok, reason_note: "x".repeat(2001) }]],
      ["parcels[0].photo_id", [{ ...ok, photo_id: "nope" }]],
      ["parcels[0].photo_id", [{ ...ok, photo_id: undefined }]],
      ["parcels[0].reason_code", [{ ...ok, reason_code: undefined }]],
      ["parcels[0].offline_failed_attempts", [{ ...ok, offline_failed_attempts: -1 }]],
      ["parcels[0].offline_failed_attempts", [{ ...ok, offline_failed_attempts: 1.5 }]],
      ["parcels[0].offline_failed_attempts", [{ ...ok, offline_failed_attempts: undefined }]],
      ["parcels", [ok, { ...other, parcel_id: ok.parcel_id }]],
      ["position.lat", [ok]],
    ];
    for (const [field, parcelsBody] of cases) {
      const extra =
        field === "position.lat" ? { position: { lat: 99, lng: 1, accuracy_m: 1 } } : {};
      const res = await env.event(d, m, {
        type: "deliveryFailed",
        ...(parcelsBody === undefined ? {} : { parcels: parcelsBody }),
        ...extra,
      });
      // the contract guard answers first for a body that is not of the schema (it names `type`); the service names the field otherwise
      expect(res.statusCode, field).toBe(400);
      expect(res.json().error.code, field).toBe("VALIDATION_FAILED");
    }
    expect(await written(m, order)).toMatchObject({ failures: 0, used: 0 });
    expect((await parcelRow(parcels[0]!)).status).toBe("in_transit");
  });

  it("1. an occurred_at ahead of the skew or before the acceptance is 400 on occurred_at", async () => {
    const { d, mission: m, parcels } = await ready(1);
    const f = await failure(d, m, parcels[0]!);
    for (const at of [env.iso(10 * 60_000), env.iso(-3 * 3_600_000)]) {
      const res = await failed(d, m, [f], { occurred_at: at });
      expect([res.statusCode, res.json().error.fields[0].name]).toEqual([400, "occurred_at"]);
    }
    expect((await parcelRow(parcels[0]!)).status).toBe("in_transit");
  });

  it("2. 404 for an unknown mission and for the mission of another driver (no leak)", async () => {
    const { d, mission: m, parcels } = await ready(1);
    const other: D = await env.driver();
    const f = await failure(d, m, parcels[0]!);
    expect((await failed(other, m, [f])).statusCode).toBe(404);
    expect((await failed(d, randomUUID(), [f])).statusCode).toBe(404);
    expect((await parcelRow(parcels[0]!)).status).toBe("in_transit");
  });

  it("3. a pickup mission, an accepted delivery and a proposed one are 409 illegalMove on status, with nothing written", async () => {
    const d: D = await env.driver();
    const fake = (parcel: string) => ({
      parcel_id: parcel,
      reason_code: "recipientAbsent",
      photo_id: randomUUID(),
      offline_failed_attempts: 0,
    });
    const proposed = await env.delivery(d.id, { n: 1 });
    const accepted = await env.delivery(d.id, { n: 1 });
    expect((await env.accept(d, accepted.mission)).statusCode).toBe(200);
    const pickup = await env.delivery(d.id, {
      n: 1,
      missionStatus: "arrived",
      orderStatus: "assigned",
      parcelStatus: "to_collect",
    });
    await env.q("update core.missions set kind = 'pickup' where id = $1", [pickup.mission]);
    for (const [name, m] of [
      ["proposed", proposed],
      ["accepted", accepted],
      ["pickup arrived", pickup],
    ] as const) {
      const res = await failed(d, m.mission, [fake(m.parcels[0]!)]);
      expect([name, res.statusCode, res.json().error.fields]).toEqual([
        name,
        409,
        [{ name: "status", reason: "illegalMove" }],
      ]);
      expect(await failures(m.mission)).toEqual([]);
    }
  });

  it("4. the same event id for another mission or another time is 409 eventReused, with nothing written; the event ids are per driver", async () => {
    const a = await ready(2);
    const b = await ready(1);
    const id = randomUUID();
    const f = await failure(a.d, a.mission, a.parcels[0]!);
    expect((await failed(a.d, a.mission, [f], { event_id: id })).statusCode).toBe(200);
    const g = await failure(a.d, a.mission, a.parcels[1]!);
    const sameMissionOtherTime = await failed(a.d, a.mission, [g], {
      event_id: id,
      occurred_at: env.iso(-1000),
    });
    expect([sameMissionOtherTime.statusCode, sameMissionOtherTime.json().error.fields]).toEqual([
      409,
      [{ name: "event_id", reason: "eventReused" }],
    ]);
    const asPickedUp = await env.event(a.d, a.mission, { type: "arrived", event_id: id });
    expect(asPickedUp.statusCode).toBe(409);
    // the id of a pickupFailed on a pickup mission, replayed as a deliveryFailed on that mission at the same time, is another event
    const pk = await env.delivery(a.d.id, {
      n: 1,
      missionStatus: "arrived",
      orderStatus: "assigned",
      parcelStatus: "to_collect",
    });
    await env.q("update core.missions set kind = 'pickup' where id = $1", [pk.mission]);
    const pkId = randomUUID();
    const pkAt = env.iso(-1000);
    const pf = await env.event(a.d, pk.mission, {
      type: "pickupFailed",
      event_id: pkId,
      occurred_at: pkAt,
      reason_code: "recipientAbsent",
      photo_id: await env.photo(a.d.id, pk.mission),
    });
    expect(pf.statusCode).toBe(200);
    const beforePk = await written(pk.mission, pk.order);
    const reused = await failed(a.d, pk.mission, [await failure(a.d, pk.mission, pk.parcels[0]!)], {
      event_id: pkId,
      occurred_at: pkAt,
    });
    expect([reused.statusCode, reused.json().error.fields]).toEqual([
      409,
      [{ name: "event_id", reason: "eventReused" }],
    ]);
    expect(await written(pk.mission, pk.order)).toEqual(beforePk);
    // the id of another driver's mission is his own
    const h = await failure(b.d, b.mission, b.parcels[0]!);
    expect((await failed(b.d, b.mission, [h], { event_id: id })).statusCode).toBe(200);
    expect((await parcelRow(a.parcels[1]!)).status).toBe("in_transit");
  });

  it("5. a parcel that is not of the mission is 400 unknownParcel on parcels[i].parcel_id, a photo that is unknown, another mission's or used is 400 on photo_id; everything is rolled back", async () => {
    const a = await ready(2);
    const other = await ready(1);
    const f0 = await failure(a.d, a.mission, a.parcels[0]!);
    const before = await written(a.mission, a.order);

    const foreignParcel = await failed(a.d, a.mission, [
      f0,
      await failure(a.d, a.mission, other.parcels[0]!),
    ]);
    expect([foreignParcel.statusCode, foreignParcel.json().error.fields]).toEqual([
      400,
      [{ name: "parcels[1].parcel_id", reason: "unknownParcel" }],
    ]);
    const unknownPhoto = await failed(a.d, a.mission, [{ ...f0, photo_id: randomUUID() }]);
    expect([unknownPhoto.statusCode, unknownPhoto.json().error.fields]).toEqual([
      400,
      [{ name: "parcels[0].photo_id", reason: "unknownPhoto" }],
    ]);
    const otherMissionPhoto = await failed(a.d, a.mission, [
      { ...f0, photo_id: await env.photo(a.d.id, other.mission) },
    ]);
    expect(otherMissionPhoto.json().error.fields).toEqual([
      { name: "parcels[0].photo_id", reason: "unknownPhoto" },
    ]);
    const otherDriverPhoto = await failed(a.d, a.mission, [
      { ...f0, photo_id: await env.photo(other.d.id, a.mission) },
    ]);
    expect(otherDriverPhoto.json().error.fields).toEqual([
      { name: "parcels[0].photo_id", reason: "unknownPhoto" },
    ]);
    // one photo for two parcels: the second finds it used, and the first is rolled back too
    const twice = await failed(a.d, a.mission, [
      f0,
      { ...(await failure(a.d, a.mission, a.parcels[1]!)), photo_id: f0.photo_id },
    ]);
    expect([twice.statusCode, twice.json().error.fields]).toEqual([
      400,
      [{ name: "parcels[1].photo_id", reason: "photoUsed" }],
    ]);
    expect(await written(a.mission, a.order)).toEqual(before);
    expect((await parcelRow(a.parcels[0]!)).status).toBe("in_transit");
    // a photo used by an earlier failure cannot be used again
    expect((await failed(a.d, a.mission, [f0])).statusCode).toBe(200);
    const reuse = await failed(a.d, a.mission, [
      { ...(await failure(a.d, a.mission, a.parcels[1]!)), photo_id: f0.photo_id },
    ]);
    expect([reuse.statusCode, reuse.json().error.fields]).toEqual([
      400,
      [{ name: "parcels[0].photo_id", reason: "photoUsed" }],
    ]);
  });

  it("6. a parcel that is not in_transit is 409 illegalMove on parcels[i].status (a handed over one, one already failed), and the other parcels are not touched", async () => {
    const { d, mission: m, order, parcels } = await ready(3);
    expect((await env.proof(d, parcels[0]!, env.proofBody(GOOD))).statusCode).toBe(200);
    expect((await failed(d, m, [await failure(d, m, parcels[1]!)])).statusCode).toBe(200);
    const before = await written(m, order);
    const handed = await failed(d, m, [
      await failure(d, m, parcels[2]!),
      await failure(d, m, parcels[0]!),
    ]);
    expect([handed.statusCode, handed.json().error.fields]).toEqual([
      409,
      [{ name: "parcels[1].status", reason: "illegalMove" }],
    ]);
    const again = await failed(d, m, [await failure(d, m, parcels[1]!)]);
    expect([again.statusCode, again.json().error.fields]).toEqual([
      409,
      [{ name: "parcels[0].status", reason: "illegalMove" }],
    ]);
    expect(await written(m, order)).toEqual(before);
    expect((await parcelRow(parcels[2]!)).status).toBe("in_transit");
  });

  it("6. a parcel with a rejected or agentRequired proof is still in_transit, so the driver may fail it", async () => {
    const { d, mission: m, parcels } = await ready(1);
    for (let i = 0; i < LIMIT; i++) await env.proof(d, parcels[0]!, env.proofBody("0000"));
    expect((await parcelRow(parcels[0]!)).status).toBe("in_transit");
    const res = await failed(d, m, [await failure(d, m, parcels[0]!)]);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    expect(res.json().status).toBe("finished");
  });
});

/** LIV-06 (#480): the outcome of each parcel a mission answer lists. */
const listed = (body: any): Record<string, string | null> =>
  Object.fromEntries(body.parcels.items.map((i: any) => [i.parcel_id, i.outcome]));
/** The same, of a live mission, by the driver's list (which has no finished mission). */
async function outcomes(d: D, missionId: string): Promise<Record<string, string | null>> {
  const res = await env.list(d, "?limit=100");
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  return listed(res.json().items.find((m: any) => m.id === missionId));
}

describe("LIV-06 the outcome of a parcel on a mission", () => {
  it("LIV-06: nothing while still to do, delivered once its proof is verified, failed once this mission recorded the failure", async () => {
    const { d, mission: m, parcels } = await ready(2);
    const [a, b] = [parcels[0]!, parcels[1]!];
    expect(await outcomes(d, m)).toEqual({ [a]: null, [b]: null });
    const wrong = await env.proof(d, a, env.proofBody("0000"));
    expect(wrong.json().proof_status).not.toBe("verified");
    expect(await outcomes(d, m)).toEqual({ [a]: null, [b]: null });
    expect((await env.proof(d, a, env.proofBody(GOOD))).json().proof_status).toBe("verified");
    expect(await outcomes(d, m)).toEqual({ [a]: "delivered", [b]: null });
    const res = await failed(d, m, [await failure(d, m, b)]);
    expect(res.json().status).toBe("finished");
    expect(listed(res.json())).toEqual({ [a]: "delivered", [b]: "failed" });
  });

  it("LIV-06: a second try starts with no outcome, and each mission keeps its own", async () => {
    const { d, mission: first, order, parcels } = await ready(1);
    const p = parcels[0]!;
    const event = { event_id: randomUUID(), occurred_at: env.iso() };
    const entry = await failure(d, first, p);
    expect(listed((await failed(d, first, [entry], event)).json())).toEqual({ [p]: "failed" });
    const ops = await env.staff("operations");
    expect(
      (await env.staffPost(ops, `/v1/parcels/${p}/retry`, { from: "delivery_failed" })).statusCode,
    ).toBe(200);
    const second = (
      await env.one(
        `insert into core.missions (order_id, driver_id, kind, status, offered_at) values ($1, $2, 'delivery', 'proposed', now()) returning id`,
        [order, d.id],
      )
    ).id as string;
    expect((await env.accept(d, second)).statusCode).toBe(200);
    expect(await outcomes(d, second)).toEqual({ [p]: null });
    env.clock.now += 30 * 60_000;
    expect((await env.event(d, second, { type: "arrived" })).statusCode).toBe(200);
    await env.setCode(p, GOOD);
    expect((await env.proof(d, p, env.proofBody(GOOD))).json().proof_status).toBe("verified");
    // the first try replayed answers its mission as it is read now: its failure, not the second try's delivery
    expect(listed((await failed(d, first, [entry], event)).json())).toEqual({ [p]: "failed" });
  });

  it("LIV-06: a pickup mission has no outcome", async () => {
    const d: D = await env.driver();
    const m = await env.delivery(d.id, {
      n: 1,
      orderStatus: "assigned",
      parcelStatus: "to_collect",
      missionStatus: "arrived",
    });
    await env.q("update core.missions set kind = 'pickup' where id = $1", [m.mission]);
    expect(await outcomes(d, m.mission)).toEqual({ [m.parcels[0]!]: null });
  });
});

describe("T18 R501 two failed attempts close the retry; the return is the way on", () => {
  it("T18 R501 the second deliveryFailed makes attempts 2: retryParcel is then 422 attemptsExhausted and returnParcel is 200 returning (one R501 attemptsExhausted alert, #437)", async () => {
    const { d, mission: m, order, parcels } = await ready(1);
    const p = parcels[0]!;
    expect((await failed(d, m, [await failure(d, m, p)])).json().status).toBe("finished");
    expect(await parcelRow(p)).toEqual({ status: "delivery_failed", attempts: 1 });

    const ops = await env.staff("operations");
    const retry = await env.staffPost(ops, `/v1/parcels/${p}/retry`, { from: "delivery_failed" });
    expect([retry.statusCode, retry.json().status, retry.json().attempts]).toEqual([
      200,
      "at_depot",
      1,
    ]);

    // a second delivery mission of the same order for the same driver: accepting it is the departure
    const m2 = (
      await env.one(
        `insert into core.missions (order_id, driver_id, kind, status, offered_at) values ($1, $2, 'delivery', 'proposed', now()) returning id`,
        [order, d.id],
      )
    ).id as string;
    expect((await env.accept(d, m2)).statusCode).toBe(200);
    expect((await parcelRow(p)).status).toBe("in_transit");
    env.clock.now += 30 * 60_000;
    expect((await env.event(d, m2, { type: "arrived" })).statusCode).toBe(200);
    const alertsBefore = (await env.one("select count(*)::int as n from gestion.staff_alerts")).n;
    const second = await failed(d, m2, [
      await failure(d, m2, p, { reason_code: "addressIncorrect" }),
    ]);
    expect(second.statusCode, JSON.stringify(second.json())).toBe(200);
    expect(await parcelRow(p)).toEqual({ status: "delivery_failed", attempts: 2 });
    expect((await env.one("select count(*)::int as n from gestion.staff_alerts")).n).toBe(
      alertsBefore + 1,
    );
    expect(
      await env.one(
        "select rule, recipient_role from gestion.staff_alerts where kind = 'attemptsExhausted' and entity_id = $1",
        [order],
      ),
    ).toEqual({ rule: "R501", recipient_role: "agent" });

    const refused = await env.staffPost(ops, `/v1/parcels/${p}/retry`, { from: "delivery_failed" });
    expect([
      refused.statusCode,
      refused.json().error.code,
      refused.json().error.fields[0].reason,
    ]).toEqual([422, "RULE_REFUSED", "attemptsExhausted"]);
    const queue = await env.staffGet(ops, "/v1/parcels?status=delivery_failed");
    expect(queue.json().items.find((i: any) => i.parcel_id === p)).toMatchObject({
      attempts: 2,
      last_failure: { reason_code: "addressIncorrect" },
    });
    const ret = await env.staffPost(ops, `/v1/parcels/${p}/return`, {
      from: "delivery_failed",
      reason: "deux tentatives",
    });
    expect([ret.statusCode, ret.json().status]).toEqual([200, "returning"]);
  });
});

describe("DR09 BO-09 GET /v1/parcels: the queue of the undelivered parcels", () => {
  /** A parcel that failed once (a failed event of its own mission), `ago` ms before the clock now. */
  async function failedParcel(
    ago: number,
    o: { reason?: string; note?: string | null; on?: Awaited<ReturnType<typeof ready>> } = {},
  ) {
    const { d, mission: m, order, parcels } = o.on ?? (await ready(1));
    const f = await failure(d, m, parcels[0]!, {
      reason_code: o.reason ?? "recipientAbsent",
      ...(o.note ? { reason_note: o.note } : {}),
    });
    const res = await failed(d, m, [f], { occurred_at: env.iso(-ago) });
    if (res.statusCode !== 200)
      throw new Error(`failed: ${res.statusCode} ${JSON.stringify(res.json())}`);
    return { order, parcel: parcels[0]!, photo: f.photo_id as string };
  }

  it("DR09 Ops, Agt, Log, SC and Adm get 200; Dir, Cpt, Cai and a customer get 403; no cookie 401", async () => {
    await failedParcel(1000);
    for (const role of ["operations", "agent", "logistics", "customer_service", "admin"]) {
      const res = await env.staffGet(await env.staff(role), "/v1/parcels?status=delivery_failed");
      expect([role, res.statusCode]).toEqual([role, 200]);
    }
    for (const role of ["management", "accountant", "cashier", "individual"]) {
      const res = await env.staffGet(await env.staff(role), "/v1/parcels?status=delivery_failed");
      expect([role, res.statusCode]).toEqual([role, 403]);
    }
    // the driver role is refused by the rights matrix (rights-matrix.int.test.ts, DR09 row)
    const anon = await env.app.inject({ method: "GET", url: "/v1/parcels?status=delivery_failed" });
    expect(anon.statusCode).toBe(401);
  });

  it("DR09 the query is checked: status is required and from the parcel states (400), a bad cursor or limit is 400", async () => {
    const ops = await env.staff("operations");
    for (const url of [
      "/v1/parcels",
      "/v1/parcels?status=nope",
      "/v1/parcels?status=delivery_failed&status=nope",
      "/v1/parcels?status=delivery_failed&cursor=garbage",
      "/v1/parcels?status=delivery_failed&limit=0",
    ]) {
      const res = await env.staffGet(ops, url);
      expect([url, res.statusCode]).toEqual([url, 400]);
    }
  });

  it("DR09 the item: attempts, the last failure with its reason, note, time and photo; a parcel that never failed has attempts 0 and no last_failure; the status is repeatable", async () => {
    const f = await failedParcel(5000, { reason: "other", note: "Immeuble sans numéro" });
    const quiet = await ready(1);
    const ops = await env.staff("agent");
    const res = await env.staffGet(ops, "/v1/parcels?status=delivery_failed&status=in_transit");
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    const items = res.json().items as any[];
    const mine = items.find((i) => i.parcel_id === f.parcel);
    expect(mine).toMatchObject({
      order_id: f.order,
      status: "delivery_failed",
      attempts: 1,
      last_failure: {
        reason_code: "other",
        reason_note: "Immeuble sans numéro",
        photo_id: f.photo,
      },
    });
    expect(typeof mine.barcode).toBe("string");
    expect(typeof mine.tracking_number).toBe("string");
    expect(Number.isNaN(Date.parse(mine.last_failure.at))).toBe(false);
    const never = items.find((i) => i.parcel_id === quiet.parcels[0]);
    expect(never).toMatchObject({ status: "in_transit", attempts: 0, last_failure: null });
    // only delivery_failed: the parcel in transit is not there
    const only = (await env.staffGet(ops, "/v1/parcels?status=delivery_failed")).json()
      .items as any[];
    expect(only.every((i) => i.status === "delivery_failed")).toBe(true);
    expect(only.some((i) => i.parcel_id === quiet.parcels[0])).toBe(false);
  });

  it("DR09 the newest failure first, then the parcels that never failed (newest order first); cursor pages walk every parcel once, in the same order", async () => {
    // the missions first (each arrival moves the clock), then the failures at known distances before the final clock
    const missions = [await ready(1), await ready(1), await ready(1)];
    const old = await failedParcel(3 * 60_000, { on: missions[0]! });
    const recent = await failedParcel(60_000, { on: missions[1]! });
    const middle = await failedParcel(2 * 60_000, { on: missions[2]! });
    const ops = await env.staff("operations");
    const all: any[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url: string = `/v1/parcels?status=delivery_failed&status=in_transit&limit=2${cursor ? `&cursor=${cursor}` : ""}`;
      const res = await env.staffGet(ops, url);
      expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
      all.push(...res.json().items);
      cursor = res.json().next_cursor;
      pages += 1;
      expect(res.json().items.length).toBeLessThanOrEqual(2);
    } while (cursor);
    expect(pages).toBeGreaterThan(1);
    expect(new Set(all.map((i) => i.parcel_id)).size).toBe(all.length);
    const withFailure = all.filter((i) => i.last_failure !== null);
    const ats = withFailure.map((i) => Date.parse(i.last_failure.at));
    expect([...ats].sort((a, b) => b - a)).toEqual(ats);
    const position = (p: string) => all.findIndex((i) => i.parcel_id === p);
    expect(position(recent.parcel)).toBeLessThan(position(middle.parcel));
    expect(position(middle.parcel)).toBeLessThan(position(old.parcel));
    // the ones with a failure come before the ones without
    const firstQuiet = all.findIndex((i) => i.last_failure === null);
    if (firstQuiet >= 0)
      expect(all.slice(firstQuiet).every((i) => i.last_failure === null)).toBe(true);
  });

  it("DR09 the last failure is the newest one: after a retry and a second failure the item shows the second reason and attempts 2", async () => {
    const { d, mission: m, order, parcels } = await ready(1);
    const p = parcels[0]!;
    await failed(d, m, [await failure(d, m, p, { reason_code: "recipientAbsent" })]);
    const ops = await env.staff("operations");
    await env.staffPost(ops, `/v1/parcels/${p}/retry`, { from: "delivery_failed" });
    const m2 = (
      await env.one(
        `insert into core.missions (order_id, driver_id, kind, status, offered_at) values ($1, $2, 'delivery', 'proposed', now()) returning id`,
        [order, d.id],
      )
    ).id as string;
    await env.accept(d, m2);
    env.clock.now += 30 * 60_000;
    await env.event(d, m2, { type: "arrived" });
    env.clock.now += 60_000;
    await failed(d, m2, [await failure(d, m2, p, { reason_code: "recipientRefused" })]);
    const items = (await env.staffGet(ops, "/v1/parcels?status=delivery_failed")).json()
      .items as any[];
    expect(items.find((i) => i.parcel_id === p)).toMatchObject({
      attempts: 2,
      last_failure: { reason_code: "recipientRefused" },
    });
  });
});
