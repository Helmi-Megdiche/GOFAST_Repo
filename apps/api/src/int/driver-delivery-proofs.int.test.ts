/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROVISIONAL } from "../provisional.ts";
import { type Env, startDelivery } from "./driver-delivery-setup.ts";

// GH-230 slice 3 (LIV-06, R401, R402, T15, T16, T53, 0047): POST /v1/parcels/{id}/proofs, by code. The recette ids are in the titles: T15
// (a parcel is handed over only with its proof, R401), T16 (the code offline, then the server checks it again, R402), T53 (parallel wrong codes
// are counted under a lock; the recette row is the R102 phone version, the same shape for the delivery code).

const GOOD = "4821";
const BAD = "0000";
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
const parcelRow = (id: string) => env.one("select status from core.parcels where id = $1", [id]);
const count = async (parcel: string) =>
  (await env.one("select failed_attempts from core.delivery_codes where parcel_id = $1", [parcel]))
    .failed_attempts as number;
const proofs = (parcel: string) =>
  env
    .q("select code_verified from core.proofs where parcel_id = $1 order by created_at", [parcel])
    .then((r) => r.rows);
const alerts = (parcel: string) =>
  env
    .q(
      "select kind, rule, recipient_role from gestion.staff_alerts where entity_id = $1 order by kind",
      [parcel],
    )
    .then((r) => r.rows);
const offline = (code: string, o: Record<string, unknown> = {}) =>
  env.proofBody(code, { ...o, proof: { checked_offline: true, ...((o.proof as object) ?? {}) } });
const body = (r: { json: () => any }) => r.json();

describe("T15 R401 a parcel is handed over only with its proof", () => {
  it("T15 the right code online: verified, the parcel is handed over, the proof stored; the mission and the order finish with the last parcel", async () => {
    const { d, mission, order, parcels } = await ready(2);
    const first = await env.proof(d, parcels[0]!, env.proofBody(GOOD));
    expect([first.statusCode, body(first)]).toEqual([
      200,
      { parcel_id: parcels[0], proof_status: "verified", reason: null, mission_status: "arrived" },
    ]);
    expect((await parcelRow(parcels[0]!)).status).toBe("handed_over");
    expect(await proofs(parcels[0]!)).toEqual([{ code_verified: true }]);
    expect(
      (await env.one("select status from core.missions where id = $1", [mission])).status,
    ).toBe("arrived");
    expect((await env.one("select status from core.orders where id = $1", [order])).status).toBe(
      "in_transit",
    );
    const last = await env.proof(d, parcels[1]!, env.proofBody(GOOD));
    expect(body(last)).toMatchObject({ proof_status: "verified", mission_status: "finished" });
    expect(
      (await env.one("select status, finished_at from core.missions where id = $1", [mission]))
        .status,
    ).toBe("finished");
    expect((await env.one("select status from core.orders where id = $1", [order])).status).toBe(
      "delivered",
    );
    const history = (
      await env.q(
        "select subject_type, to_status from core.status_events where order_id = $1 and to_status in ('handed_over','finished','delivered') order by seq",
        [order],
      )
    ).rows.map((r) => `${r.subject_type}:${r.to_status}`);
    expect(history).toEqual([
      "parcel:handed_over",
      "parcel:handed_over",
      "mission:finished",
      "order:delivered",
    ]);
  });

  it("T15 the order is delivered in part when another parcel is already lost", async () => {
    const { d, order, parcels } = await ready(2);
    await env.q("update core.parcels set status = 'lost' where id = $1", [parcels[1]]);
    const res = await env.proof(d, parcels[0]!, env.proofBody(GOOD));
    expect(body(res)).toMatchObject({ proof_status: "verified", mission_status: "finished" });
    expect((await env.one("select status from core.orders where id = $1", [order])).status).toBe(
      "partially_delivered",
    );
  });

  it("T15 a proof without a code is refused (400) and moves nothing; so is any other kind", async () => {
    const { d, parcels } = await ready(1);
    const noCode = await env.proof(d, parcels[0]!, {
      event_id: randomUUID(),
      occurred_at: env.iso(),
      client_sent_at: env.iso(),
      proof: { kind: "code", checked_offline: false, offline_failed_attempts: 0 },
    });
    expect(noCode.statusCode).toBe(400);
    for (const proof of [
      { kind: "photo", code: GOOD, checked_offline: false, offline_failed_attempts: 0 },
      { kind: "code", code: "48", checked_offline: false, offline_failed_attempts: 0 },
      { kind: "code", code: "abcd", checked_offline: false, offline_failed_attempts: 0 },
    ]) {
      const res = await env.proof(d, parcels[0]!, {
        event_id: randomUUID(),
        occurred_at: env.iso(),
        client_sent_at: env.iso(),
        proof,
      });
      expect(res.statusCode).toBe(400);
    }
    expect((await parcelRow(parcels[0]!)).status).toBe("in_transit");
    expect(await proofs(parcels[0]!)).toEqual([]);
    expect(await count(parcels[0]!)).toBe(0);
  });

  it("T15 no other route moves a parcel to handed_over: the events route refuses a delivery type, the accept and refuse routes touch no parcel", async () => {
    const { d, mission, parcels } = await ready(2);
    for (const type of ["handedOver", "delivered", "proof", "deliveryProof", "deliveryFailed"]) {
      const res = await env.event(d, mission, {
        type,
        parcels: parcels.map((p) => ({ parcel_id: p, reason_code: "recipientAbsent" })),
      });
      expect(res.statusCode, type).toBeGreaterThanOrEqual(400);
    }
    // the code itself is not a way in either: a code sent to the events route is no route
    const viaEvent = await env.event(d, mission, { type: "arrived", code: GOOD });
    expect(viaEvent.statusCode).toBeGreaterThanOrEqual(400);
    const statuses = (
      await env.q("select status from core.parcels where id = any($1)", [parcels])
    ).rows.map((r) => r.status);
    expect(statuses).toEqual(["in_transit", "in_transit"]);
    expect(
      (
        await env.q("select count(*)::int as n from core.proofs where parcel_id = any($1)", [
          parcels,
        ])
      ).rows[0].n,
    ).toBe(0);
  });

  it("T15 a wrong code online: 422 RULE_REFUSED on proof.code, codeInvalid, attempts_left; no proof stored; the count goes up", async () => {
    const { d, parcels } = await ready(1);
    const res = await env.proof(d, parcels[0]!, env.proofBody(BAD));
    expect(res.statusCode).toBe(422);
    expect(body(res).error.code).toBe("RULE_REFUSED");
    expect(body(res).error.fields).toEqual([
      { name: "proof.code", reason: "codeInvalid", details: { attempts_left: LIMIT - 1 } },
    ]);
    expect(await proofs(parcels[0]!)).toEqual([]);
    expect(await count(parcels[0]!)).toBe(1);
    expect((await parcelRow(parcels[0]!)).status).toBe("in_transit");
  });

  it("T15 the replay of a wrong code answers the same 422 and does not count the failure twice", async () => {
    const { d, parcels } = await ready(1);
    const b = env.proofBody(BAD);
    const first = await env.proof(d, parcels[0]!, b);
    const again = await env.proof(d, parcels[0]!, b);
    expect([again.statusCode, body(again).error.fields]).toEqual([422, body(first).error.fields]);
    expect(await count(parcels[0]!)).toBe(1);
  });

  it("T15 R401 the limit: the last wrong code answers 422 agentRequired, then even the right code does (nothing stored), and an agent is alerted", async () => {
    const { d, parcels } = await ready(1);
    const p = parcels[0]!;
    for (let i = 1; i < LIMIT; i++) {
      const res = await env.proof(d, p, env.proofBody(BAD));
      expect(body(res).error.fields[0].details.attempts_left).toBe(LIMIT - i);
    }
    const last = await env.proof(d, p, env.proofBody(BAD));
    expect([last.statusCode, body(last).error.fields]).toEqual([
      422,
      [{ name: "proof.code", reason: "agentRequired" }],
    ]);
    const good = await env.proof(d, p, env.proofBody(GOOD));
    expect([good.statusCode, body(good).error.fields]).toEqual([
      422,
      [{ name: "proof.code", reason: "agentRequired" }],
    ]);
    const offlineTry = await env.proof(d, p, offline(GOOD));
    expect(offlineTry.statusCode).toBe(422);
    expect((await parcelRow(p)).status).toBe("in_transit");
    expect(await proofs(p)).toEqual([]);
    expect(await count(p)).toBe(LIMIT);
    expect(await alerts(p)).toEqual([
      { kind: "proofCodeRepeated", rule: "R401", recipient_role: "agent" },
    ]);
    // the gate wrote nothing for the two refused sends: LIMIT attempts only
    expect(
      (
        await env.one("select count(*)::int as n from core.proof_attempts where parcel_id = $1", [
          p,
        ])
      ).n,
    ).toBe(LIMIT);
  });

  it("T15 every parcel has its own code: the code of one parcel does not open another", async () => {
    const d: D = await env.driver();
    const m = await env.arrivedWithCodes(d, 2);
    await env.setCode(m.parcels[0]!, "1111");
    await env.setCode(m.parcels[1]!, "2222");
    expect((await env.proof(d, m.parcels[1]!, env.proofBody("1111"))).statusCode).toBe(422);
    expect(body(await env.proof(d, m.parcels[1]!, env.proofBody("2222"))).proof_status).toBe(
      "verified",
    );
    expect(body(await env.proof(d, m.parcels[0]!, env.proofBody("1111"))).proof_status).toBe(
      "verified",
    );
  });
});

describe("T16 R402 the code offline, then the server checks it again", () => {
  it("T16 the right code offline, after one wrong try on the phone: verified, the phone's try is counted", async () => {
    const { d, parcels } = await ready(1);
    const res = await env.proof(
      d,
      parcels[0]!,
      offline(GOOD, { proof: { offline_failed_attempts: 1 } }),
    );
    expect([res.statusCode, body(res).proof_status, body(res).reason]).toEqual([
      200,
      "verified",
      null,
    ]);
    expect((await parcelRow(parcels[0]!)).status).toBe("handed_over");
    expect(await proofs(parcels[0]!)).toEqual([{ code_verified: true }]);
    expect(await count(parcels[0]!)).toBe(1);
  });

  it("T16 a wrong code offline: 200 rejected codeInvalid, stored with code_verified false, the parcel stays in transit, an agent is alerted; the next proof is 422 agentRequired and offline_check is gone", async () => {
    const { d, mission, parcels } = await ready(1);
    const res = await env.proof(d, parcels[0]!, offline(BAD));
    expect([res.statusCode, body(res)]).toEqual([
      200,
      {
        parcel_id: parcels[0],
        proof_status: "rejected",
        reason: "codeInvalid",
        mission_status: "arrived",
      },
    ]);
    expect((await parcelRow(parcels[0]!)).status).toBe("in_transit");
    expect(await proofs(parcels[0]!)).toEqual([{ code_verified: false }]);
    expect(await count(parcels[0]!)).toBe(1);
    expect(await alerts(parcels[0]!)).toEqual([
      { kind: "proofCodeRepeated", rule: "R401", recipient_role: "agent" },
    ]);
    const next = await env.proof(d, parcels[0]!, env.proofBody(GOOD));
    expect([next.statusCode, body(next).error.fields]).toEqual([
      422,
      [{ name: "proof.code", reason: "agentRequired" }],
    ]);
    const read = ((await env.list(d)).json().items as any[]).find((x) => x.id === mission);
    expect(read.parcels.items[0].offline_check).toBeNull();
  });

  it("T16 a time check that fails does not compare the code: a right and a wrong code give the same answer, and neither closes the gate nor counts for R401", async () => {
    const { d, parcels } = await ready(2);
    const early = env.iso(-20 * 60_000); // after the acceptance, before the arrival
    const right = await env.proof(d, parcels[0]!, offline(GOOD, { occurred_at: early }));
    const wrong = await env.proof(d, parcels[1]!, offline(BAD, { occurred_at: early }));
    for (const res of [right, wrong])
      expect([res.statusCode, body(res).proof_status, body(res).reason]).toEqual([
        200,
        "rejected",
        "timeOutOfWindow",
      ]);
    expect(await count(parcels[0]!)).toBe(0);
    expect(await count(parcels[1]!)).toBe(0);
    expect((await proofs(parcels[0]!))[0]).toEqual({ code_verified: false });
    // the online retry stays open
    expect(body(await env.proof(d, parcels[0]!, env.proofBody(GOOD))).proof_status).toBe(
      "verified",
    );
  });

  it("T16 a phone clock off by more than the skew is clockUntrusted, with no compare and no count; the online retry stays open", async () => {
    const { d, parcels } = await ready(1);
    const res = await env.proof(
      d,
      parcels[0]!,
      offline(GOOD, { client_sent_at: env.iso(-3_600_000) }),
    );
    expect([res.statusCode, body(res).proof_status, body(res).reason]).toEqual([
      200,
      "rejected",
      "clockUntrusted",
    ]);
    expect(await count(parcels[0]!)).toBe(0);
    expect(body(await env.proof(d, parcels[0]!, env.proofBody(GOOD))).proof_status).toBe(
      "verified",
    );
  });

  it("T16 a code that has expired is not accepted offline (timeOutOfWindow), and an expired code is for an agent online", async () => {
    const { d, parcels } = await ready(2);
    await env.q("update core.delivery_codes set expires_at = $2 where parcel_id = $1", [
      parcels[0],
      env.iso(-60_000),
    ]);
    const res = await env.proof(d, parcels[0]!, offline(GOOD));
    expect([body(res).proof_status, body(res).reason]).toEqual(["rejected", "timeOutOfWindow"]);
    await env.q("update core.delivery_codes set expires_at = $2 where parcel_id = $1", [
      parcels[1],
      env.iso(-60_000),
    ]);
    const online = await env.proof(d, parcels[1]!, env.proofBody(GOOD));
    expect([online.statusCode, body(online).error.fields[0].reason]).toEqual([
      422,
      "agentRequired",
    ]);
  });

  it("T16 offline_failed_attempts at or over what the server has left: the rejected path with a tampered-app alert for operations (R404)", async () => {
    const { d, parcels } = await ready(1);
    await env.q("update core.delivery_codes set failed_attempts = 2 where parcel_id = $1", [
      parcels[0],
    ]);
    const res = await env.proof(
      d,
      parcels[0]!,
      offline(GOOD, { proof: { offline_failed_attempts: LIMIT - 2 } }),
    );
    expect([res.statusCode, body(res).proof_status, body(res).reason]).toEqual([
      200,
      "rejected",
      "codeInvalid",
    ]);
    expect((await parcelRow(parcels[0]!)).status).toBe("in_transit");
    expect(await proofs(parcels[0]!)).toEqual([{ code_verified: false }]);
    expect((await alerts(parcels[0]!)).map((a) => a.kind)).toEqual([
      "proofCodeRepeated",
      "proofTampered",
    ]);
    expect((await alerts(parcels[0]!)).find((a) => a.kind === "proofTampered")).toMatchObject({
      rule: "R404",
      recipient_role: "operations",
    });
    // one try fewer than the server has left is not tampering
    const { d: d2, parcels: p2 } = await ready(1);
    await env.q("update core.delivery_codes set failed_attempts = 2 where parcel_id = $1", [p2[0]]);
    const ok = await env.proof(
      d2,
      p2[0]!,
      offline(GOOD, { proof: { offline_failed_attempts: LIMIT - 3 } }),
    );
    expect(body(ok).proof_status).toBe("verified");
  });

  it("T16 R404 offline_failed_attempts over what a database integer holds: the same rejected path, never a 500", async () => {
    for (const huge of [2_147_483_648, 18_446_744_073_709_551_616]) {
      const { d, parcels } = await ready(1);
      const res = await env.proof(
        d,
        parcels[0]!,
        offline(GOOD, { proof: { offline_failed_attempts: huge } }),
      );
      expect([res.statusCode, body(res).proof_status, body(res).reason]).toEqual([
        200,
        "rejected",
        "codeInvalid",
      ]);
      expect((await alerts(parcels[0]!)).map((a) => a.kind)).toContain("proofTampered");
    }
  });

  it("T16 a queued proof captured after the parcel left in transit: missionEnded, no compare, no count, stored false", async () => {
    const { d, parcels, order } = await ready(2);
    await env.q("update core.parcels set status = 'delivery_failed' where id = $1", [parcels[0]]);
    await env.q(
      `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, occurred_at) values ($1, 'parcel', $2, 'in_transit', 'delivery_failed', $3)`,
      [order, parcels[0], env.iso(-10 * 60_000)],
    );
    const res = await env.proof(d, parcels[0]!, offline(GOOD));
    expect([res.statusCode, body(res).proof_status, body(res).reason]).toEqual([
      200,
      "rejected",
      "missionEnded",
    ]);
    expect((await parcelRow(parcels[0]!)).status).toBe("delivery_failed");
    expect(await proofs(parcels[0]!)).toEqual([{ code_verified: false }]);
    expect(await count(parcels[0]!)).toBe(0);
    // online, the same state is a refusal
    const online = await env.proof(d, parcels[0]!, env.proofBody(GOOD));
    expect([online.statusCode, body(online).error.fields]).toEqual([
      409,
      [{ name: "status", reason: "illegalMove" }],
    ]);
  });

  it("T16 a proof captured before the parcel left in transit but received after: compared and stored, nothing moves, stateChanged, an R407 alert, no count", async () => {
    const { d, parcels, order } = await ready(2);
    await env.q("update core.parcels set status = 'lost' where id = $1", [parcels[0]]);
    await env.q(
      `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, occurred_at, reason_note) values ($1, 'parcel', $2, 'in_transit', 'lost', $3, 'declared lost')`,
      [order, parcels[0], env.iso(2 * 3_600_000)],
    );
    const res = await env.proof(d, parcels[0]!, offline(GOOD));
    expect([res.statusCode, body(res).proof_status, body(res).reason]).toEqual([
      200,
      "rejected",
      "stateChanged",
    ]);
    expect((await parcelRow(parcels[0]!)).status).toBe("lost");
    expect(await proofs(parcels[0]!)).toEqual([{ code_verified: true }]);
    expect(await count(parcels[0]!)).toBe(0);
    expect(await alerts(parcels[0]!)).toEqual([
      { kind: "proofStateChanged", rule: "R407", recipient_role: "agent" },
    ]);
    // a wrong code in the same state is stored false, and counts for nothing
    const wrong = await env.proof(d, parcels[0]!, offline(BAD));
    expect(body(wrong).reason).toBe("stateChanged");
    expect(await proofs(parcels[0]!)).toEqual([{ code_verified: true }, { code_verified: false }]);
    expect(await count(parcels[0]!)).toBe(0);
  });

  it("T16 an offline proof on a canceled order, captured after the cancel, is missionEnded", async () => {
    const { d, parcels, order } = await ready(1);
    await env.q("update core.orders set status = 'canceled' where id = $1", [order]);
    await env.q("update core.orders set ended_at = $2 where id = $1", [
      order,
      env.iso(-10 * 60_000),
    ]);
    const res = await env.proof(d, parcels[0]!, offline(GOOD));
    expect([body(res).proof_status, body(res).reason]).toEqual(["rejected", "missionEnded"]);
  });
});

describe("LIV-06 the answer order of the contract", () => {
  it("1. a body that is wrong is 400: an occurred_at ahead of the reception plus the skew, one before the acceptance, an unreadable client_sent_at", async () => {
    const { d, parcels } = await ready(1);
    const cases: [string, Record<string, unknown>][] = [
      ["occurred_at", { occurred_at: env.iso(10 * 60_000) }],
      // #582: the app dates in the server's time; a proof "from next week" stays refused, whoever sends it.
      ["occurred_at", { occurred_at: env.iso(7 * 86_400_000) }],
      ["occurred_at", { occurred_at: env.iso(-3 * 3_600_000) }],
      ["client_sent_at", { client_sent_at: "not a time" }],
    ];
    for (const [field, over] of cases) {
      const res = await env.proof(d, parcels[0]!, env.proofBody(GOOD, over));
      expect(res.statusCode, field).toBe(400);
    }
    expect(await count(parcels[0]!)).toBe(0);
  });

  it("1. a time with an offset the database refuses (past 15:59, allowed by the contract's date-time) is not a 500 (found by Schemathesis)", async () => {
    const { d, parcels } = await ready(1);
    const res = await env.proof(
      d,
      parcels[0]!,
      env.proofBody(GOOD, {
        occurred_at: "1167-08-29T12:59:35-20:29",
        client_sent_at: "0008-05-29T13:50:02+18:18",
      }),
    );
    expect(res.statusCode).toBe(400);
    expect(await count(parcels[0]!)).toBe(0);
  });

  it("2. 404 for an unknown parcel, and for the parcel of another driver (no leak)", async () => {
    const { parcels } = await ready(1);
    const other: D = await env.driver();
    expect((await env.proof(other, parcels[0]!, env.proofBody(GOOD))).statusCode).toBe(404);
    expect((await env.proof(other, randomUUID(), env.proofBody(GOOD))).statusCode).toBe(404);
    expect((await parcelRow(parcels[0]!)).status).toBe("in_transit");
  });

  it("3. the replay of a verified proof answers the first verdict again and changes nothing, even after the mission finished", async () => {
    const { d, mission, parcels } = await ready(1);
    const b = env.proofBody(GOOD);
    const first = await env.proof(d, parcels[0]!, b);
    expect(body(first)).toMatchObject({ proof_status: "verified", mission_status: "finished" });
    const again = await env.proof(d, parcels[0]!, b);
    expect([again.statusCode, body(again)]).toEqual([200, body(first)]);
    expect(await proofs(parcels[0]!)).toEqual([{ code_verified: true }]);
    expect(
      (await env.one("select status from core.missions where id = $1", [mission])).status,
    ).toBe("finished");
  });

  it("3. the replay of a rejected offline proof answers 200 rejected again, with one proof stored", async () => {
    const { d, parcels } = await ready(1);
    const b = offline(BAD);
    const first = await env.proof(d, parcels[0]!, b);
    const again = await env.proof(d, parcels[0]!, b);
    expect([again.statusCode, body(again)]).toEqual([200, body(first)]);
    expect(await proofs(parcels[0]!)).toHaveLength(1);
    expect(await count(parcels[0]!)).toBe(1);
  });

  it("4. the same event id for another parcel or another time is 409 eventReused with nothing written; event ids are scoped per driver", async () => {
    const { d, parcels } = await ready(2);
    const b = env.proofBody(GOOD);
    expect((await env.proof(d, parcels[0]!, b)).statusCode).toBe(200);
    const otherParcel = await env.proof(d, parcels[1]!, b);
    expect([otherParcel.statusCode, body(otherParcel).error.fields]).toEqual([
      409,
      [{ name: "event_id", reason: "eventReused" }],
    ]);
    const otherTime = await env.proof(d, parcels[0]!, { ...b, occurred_at: env.iso(-1000) });
    expect(otherTime.statusCode).toBe(409);
    expect((await parcelRow(parcels[1]!)).status).toBe("in_transit");
    // another driver may use the same event id on his own parcel
    const mine = await ready(1);
    expect((await env.proof(mine.d, mine.parcels[0]!, b)).statusCode).toBe(200);
  });

  it("5. online, a mission that is not arrived is 409 illegalMove, and nothing is written", async () => {
    const d: D = await env.driver();
    const m = await env.delivery(d.id, { n: 1 });
    await env.accept(d, m.mission); // accepted, not arrived
    await env.setCode(m.parcels[0]!, GOOD);
    const res = await env.proof(d, m.parcels[0]!, env.proofBody(GOOD));
    expect([res.statusCode, body(res).error.fields]).toEqual([
      409,
      [{ name: "status", reason: "illegalMove" }],
    ]);
    expect(await count(m.parcels[0]!)).toBe(0);
    expect(await proofs(m.parcels[0]!)).toEqual([]);
    // offline too: no end moment to compare, so the same refusal
    expect((await env.proof(d, m.parcels[0]!, offline(GOOD))).statusCode).toBe(409);
  });
});

describe("T53 R401 parallel tries are counted under a row lock", () => {
  it("T53 ten wrong codes at once: exactly LIMIT are counted, the LIMIT-th is agentRequired, the rest are gated; the right code after is refused", async () => {
    const { d, parcels } = await ready(1);
    const p = parcels[0]!;
    const results = await Promise.all(
      Array.from({ length: 10 }, () => env.proof(d, p, env.proofBody(BAD))),
    );
    const left = results
      .filter((r) => r.statusCode === 422 && body(r).error.fields[0].reason === "codeInvalid")
      .map((r) => body(r).error.fields[0].details.attempts_left)
      .sort();
    expect(left).toEqual(Array.from({ length: LIMIT - 1 }, (_, i) => i + 1));
    expect(results.every((r) => r.statusCode === 422)).toBe(true);
    expect(results.filter((r) => body(r).error.fields[0].reason === "agentRequired")).toHaveLength(
      10 - (LIMIT - 1),
    );
    expect(await count(p)).toBe(LIMIT);
    expect(
      (
        await env.one("select count(*)::int as n from core.proof_attempts where parcel_id = $1", [
          p,
        ])
      ).n,
    ).toBe(LIMIT);
    expect((await env.proof(d, p, env.proofBody(GOOD))).statusCode).toBe(422);
    expect((await parcelRow(p)).status).toBe("in_transit");
  });

  it("T53 a right code that arrives while the count is within the limit is verified, whatever the wrong tries before it", async () => {
    const { d, parcels } = await ready(1);
    const p = parcels[0]!;
    for (let i = 1; i < LIMIT; i++)
      expect((await env.proof(d, p, env.proofBody(BAD))).statusCode).toBe(422);
    const res = await env.proof(d, p, env.proofBody(GOOD));
    expect([res.statusCode, body(res).proof_status]).toEqual([200, "verified"]);
    expect(await count(p)).toBe(LIMIT - 1);
  });

  it("T53 one right code among wrong ones sent at once: at most one verified, the count never passes the limit", async () => {
    const { d, parcels } = await ready(1);
    const p = parcels[0]!;
    const sends = [env.proofBody(GOOD), ...Array.from({ length: 8 }, () => env.proofBody(BAD))];
    const results = await Promise.all(sends.map((b) => env.proof(d, p, b)));
    // one send at a time: in whatever order they ran, only 200 (verified), 422 (wrong or gated), or 409 (the parcel was handed over meanwhile)
    expect(results.every((r) => [200, 409, 422].includes(r.statusCode))).toBe(true);
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(
      (await proofs(p)).filter((x) => x.code_verified).length,
    );
    expect(results.filter((r) => r.statusCode === 200).length).toBeLessThanOrEqual(1);
    expect(await count(p)).toBeLessThanOrEqual(LIMIT);
    expect((await proofs(p)).filter((x) => x.code_verified).length).toBeLessThanOrEqual(1);
  });
});

describe("review round 1: the previous event, the alerts", () => {
  // GH-485: the time of a proof is compared inside its own mission only.
  it("T16 R402 R407 GH-485 an offline proof dated before the driver's arrival, proof and wrong code on ANOTHER mission is verified", async () => {
    const d: D = await env.driver();
    const a = await env.arrivedWithCodes(d, 1);
    await env.setCode(a.parcels[0]!, GOOD);
    const tA = env.clock.now;
    const b = await env.arrivedWithCodes(d, 2); // B is arrived 30+ minutes later
    await env.setCode(b.parcels[0]!, GOOD);
    await env.setCode(b.parcels[1]!, GOOD);
    env.clock.now += 20 * 60_000;
    expect((await env.proof(d, b.parcels[1]!, env.proofBody(BAD))).statusCode).toBe(422);
    expect(body(await env.proof(d, b.parcels[0]!, env.proofBody(GOOD))).proof_status).toBe(
      "verified",
    );
    const late = await env.proof(
      d,
      a.parcels[0]!,
      offline(GOOD, { occurred_at: new Date(tA + 5 * 60_000).toISOString() }),
    );
    expect([late.statusCode, body(late).proof_status]).toEqual([200, "verified"]);
    expect((await parcelRow(a.parcels[0]!)).status).toBe("handed_over");
  });

  it("R402 GH-485 an offline proof dated before the driver's proof on the SAME mission is timeOutOfWindow (no compare, no count)", async () => {
    const { d, parcels } = await ready(2);
    const arrived = env.clock.now;
    env.clock.now += 20 * 60_000;
    expect(body(await env.proof(d, parcels[0]!, env.proofBody(GOOD))).proof_status).toBe(
      "verified",
    );
    const late = await env.proof(
      d,
      parcels[1]!,
      offline(GOOD, { occurred_at: new Date(arrived + 5 * 60_000).toISOString() }),
    );
    expect([late.statusCode, body(late).proof_status, body(late).reason]).toEqual([
      200,
      "rejected",
      "timeOutOfWindow",
    ]);
    expect((await parcelRow(parcels[1]!)).status).toBe("in_transit");
    expect(await count(parcels[1]!)).toBe(0);
  });

  it("R402 S1 GH-485 an offline proof dated before a rejected ONLINE try on the SAME mission (no status_event) is timeOutOfWindow", async () => {
    const { d, parcels } = await ready(2);
    const arrived = env.clock.now;
    env.clock.now += 20 * 60_000;
    expect((await env.proof(d, parcels[0]!, env.proofBody(BAD))).statusCode).toBe(422);
    // only the proof_attempts term of the floor catches it
    const late = await env.proof(
      d,
      parcels[1]!,
      offline(GOOD, { occurred_at: new Date(arrived + 5 * 60_000).toISOString() }),
    );
    expect([late.statusCode, body(late).reason]).toEqual([200, "timeOutOfWindow"]);
  });

  it("R402 GH-485 an offline proof dated before a failed delivery on the SAME mission (no proof attempt) is timeOutOfWindow", async () => {
    const { d, mission, parcels } = await ready(2);
    const arrived = env.clock.now;
    env.clock.now += 20 * 60_000;
    const fail = await env.event(d, mission, {
      type: "deliveryFailed",
      parcels: [
        {
          parcel_id: parcels[0],
          reason_code: "recipientAbsent",
          photo_id: await env.photo(d.id, mission),
          offline_failed_attempts: 0,
        },
      ],
    });
    expect(fail.statusCode).toBe(200);
    // only the mission_failures term of the floor catches it
    const late = await env.proof(
      d,
      parcels[1]!,
      offline(GOOD, { occurred_at: new Date(arrived + 5 * 60_000).toISOString() }),
    );
    expect([late.statusCode, body(late).reason]).toEqual([200, "timeOutOfWindow"]);
  });

  it("T16 R402 GH-485 two offline proofs are both verified when staff acted on the order after them", async () => {
    const { d, order, parcels } = await ready(2);
    const arrived = env.clock.now;
    const at = (min: number) => new Date(arrived + min * 60_000).toISOString();
    env.clock.now += 30 * 60_000;
    // the first proof is written in the history at the time of this row, later than the second proof
    await env.q(
      `insert into core.status_events (order_id, subject_type, subject_id, to_status, occurred_at)
        values ($1, 'order', $1, 'in_transit', $2)`,
      [order, at(20)],
    );
    for (const [i, min] of [10, 15].entries()) {
      const res = await env.proof(d, parcels[i]!, offline(GOOD, { occurred_at: at(min) }));
      expect([res.statusCode, body(res).proof_status]).toEqual([200, "verified"]);
    }
  });

  it("R401 M1 one agent alert per parcel and reason, however many offline proofs are queued after the end", async () => {
    const { d, parcels, order } = await ready(2);
    await env.q("update core.parcels set status = 'delivery_failed' where id = $1", [parcels[0]]);
    await env.q(
      `insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, occurred_at) values ($1, 'parcel', $2, 'in_transit', 'delivery_failed', $3)`,
      [order, parcels[0], env.iso(-10 * 60_000)],
    );
    for (let i = 0; i < 3; i++)
      expect(body(await env.proof(d, parcels[0]!, offline(GOOD))).reason).toBe("missionEnded");
    expect(await alerts(parcels[0]!)).toEqual([
      { kind: "proofRejected", rule: "R402", recipient_role: "agent" },
    ]);
    expect((await proofs(parcels[0]!)).length).toBe(3);
  });

  it("R401 M2 an online proof with an expired code is 422 agentRequired and raises the R401 alert for an agent", async () => {
    const { d, parcels } = await ready(1);
    await env.q("update core.delivery_codes set expires_at = $2 where parcel_id = $1", [
      parcels[0],
      env.iso(-60_000),
    ]);
    const online = await env.proof(d, parcels[0]!, env.proofBody(GOOD));
    expect([online.statusCode, body(online).error.fields[0].reason]).toEqual([
      422,
      "agentRequired",
    ]);
    expect(await alerts(parcels[0]!)).toEqual([
      { kind: "proofCodeRepeated", rule: "R401", recipient_role: "agent" },
    ]);
    await env.proof(d, parcels[0]!, env.proofBody(GOOD));
    expect((await alerts(parcels[0]!)).length).toBe(1);
  });
});
