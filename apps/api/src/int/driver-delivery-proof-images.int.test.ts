/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROVISIONAL } from "../provisional.ts";
import { type Env, startDelivery } from "./driver-delivery-setup.ts";

// GH-230 slice 5 (LIV-07, R401, R403, R404, T17, 0050): POST /v1/parcels/{id}/proofs with a photo or a signature and a photo, the distance
// alert (R403) and the escalation of repeated driver alerts (R404, also for the code). Fake names, fake Tunisian phones.

const GOOD = "4821";
const BAD = "0000";
// The recipient's address (Tunis centre); "near" is a few metres off, "far" about 1.1 km north.
const DEST = { lat: 36.8065, lng: 10.1815 };
const NEAR = { lat: 36.8066, lng: 10.1816, accuracy_m: 10 };
const FAR = { lat: 36.8165, lng: 10.1815, accuracy_m: 10 };
let env: Env;
beforeAll(async () => {
  env = await startDelivery();
}, 240_000);
afterAll(async () => {
  await env?.stop();
});

type D = { id: string; bearer: string };
/** An arrived delivery mission with `n` parcels in transit, the recipient's address placed at DEST. */
async function ready(n = 1) {
  const d: D = await env.driver();
  const m = await env.arrivedWithCodes(d, n);
  for (const p of m.parcels) await env.setCode(p, GOOD);
  await env.q(
    `update core.addresses set location = ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography
      where id = (select r.address_id from core.recipients r join core.orders o on o.recipient_id = r.id where o.id = $1)`,
    [m.order, DEST.lng, DEST.lat],
  );
  return { d, ...m };
}
const photoBody = async (d: D, mission: string, o: Record<string, unknown> = {}) => ({
  event_id: randomUUID(),
  occurred_at: env.iso(),
  client_sent_at: env.iso(),
  position: NEAR,
  proof: { kind: "photo", photo_id: await env.photo(d.id, mission) },
  ...o,
});
const sigBody = async (d: D, mission: string, o: Record<string, unknown> = {}) => ({
  event_id: randomUUID(),
  occurred_at: env.iso(),
  client_sent_at: env.iso(),
  proof: {
    kind: "signatureAndPhoto",
    signature_photo_id: await env.photo(d.id, mission),
    photo_id: await env.photo(d.id, mission),
  },
  ...o,
});
const parcelStatus = async (id: string) =>
  (await env.one("select status from core.parcels where id = $1", [id])).status as string;
const proofRows = (parcel: string) =>
  env
    .q(
      "select kind, code_verified, file_id is not null as has_file, location is not null as has_loc from core.proofs where parcel_id = $1 order by kind",
      [parcel],
    )
    .then((r) => r.rows);
const alerts = (driver: string) =>
  env
    .q(
      "select kind, rule, recipient_role, details from gestion.staff_alerts where driver_id = $1 order by kind",
      [driver],
    )
    .then((r) => r.rows);
const used = async (mission: string) =>
  (
    await env.one(
      "select count(*)::int as n from core.mission_photos where mission_id = $1 and used_at is not null",
      [mission],
    )
  ).n as number;
const written = async (parcel: string, mission: string) => ({
  proofs: (await proofRows(parcel)).length,
  used: await used(mission),
  status: await parcelStatus(parcel),
});

describe("T17 LIV-07 R401 the photo and signature proofs", () => {
  it("T17 a photo proof near the address: verified, handed over, the mission and the order finish, one photo row with its file, no alert", async () => {
    const { d, mission, order, parcels } = await ready(1);
    const res = await env.proof(d, parcels[0]!, await photoBody(d, mission));
    expect([res.statusCode, res.json()]).toEqual([
      200,
      { parcel_id: parcels[0], proof_status: "verified", reason: null, mission_status: "finished" },
    ]);
    expect(await parcelStatus(parcels[0]!)).toBe("handed_over");
    expect(await proofRows(parcels[0]!)).toEqual([
      { kind: "photo", code_verified: false, has_file: true, has_loc: true },
    ]);
    expect((await env.one("select status from core.orders where id = $1", [order])).status).toBe(
      "delivered",
    );
    expect(await used(mission)).toBe(1);
    expect(await alerts(d.id)).toEqual([]);
  });

  it("T17 a signature and a photo (no position): verified, two proof rows (signature, photo), both images used", async () => {
    const { d, mission, parcels } = await ready(2);
    const res = await env.proof(d, parcels[0]!, await sigBody(d, mission));
    expect([res.statusCode, res.json().proof_status, res.json().mission_status]).toEqual([
      200,
      "verified",
      "arrived",
    ]);
    expect(await parcelStatus(parcels[0]!)).toBe("handed_over");
    expect(await proofRows(parcels[0]!)).toEqual([
      { kind: "photo", code_verified: false, has_file: true, has_loc: false },
      { kind: "signature", code_verified: false, has_file: true, has_loc: false },
    ]);
    expect(await used(mission)).toBe(2);
  });

  it("T17 a photo proof without a position is 400 required on position and writes nothing", async () => {
    const { d, mission, parcels } = await ready(1);
    const body = await photoBody(d, mission);
    delete (body as any).position;
    const res = await env.proof(d, parcels[0]!, body);
    expect([res.statusCode, res.json().error.fields]).toEqual([
      400,
      [{ name: "position", reason: "required" }],
    ]);
    expect(await written(parcels[0]!, mission)).toEqual({
      proofs: 0,
      used: 0,
      status: "in_transit",
    });
  });

  it("T17 an image id that is not a UUID is 400 on its field", async () => {
    const { d, parcels } = await ready(1);
    const res = await env.proof(d, parcels[0]!, {
      ...(await env.proofBody(GOOD)),
      position: NEAR,
      proof: { kind: "photo", photo_id: "nope" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.fields.map((f: { name: string }) => f.name)).toContain(
      "proof.photo_id",
    );
  });

  it("T17 the level decides the kinds: a cash on delivery parcel refuses a photo and a signature (422 proofKindNotAllowed), a signature level refuses the photo alone", async () => {
    const { d, mission, parcels } = await ready(3);
    await env.q(
      "update core.parcels set proof_level = 'codeOrAgentPhoneWithSignatureAndPhoto' where id = $1",
      [parcels[0]],
    );
    await env.q("update core.parcels set proof_level = 'codeOrSignatureAndPhoto' where id = $1", [
      parcels[1],
    ]);
    for (const body of [await photoBody(d, mission), await sigBody(d, mission)]) {
      const res = await env.proof(d, parcels[0]!, body);
      expect([res.statusCode, res.json().error.fields]).toEqual([
        422,
        [{ name: "proof.kind", reason: "proofKindNotAllowed" }],
      ]);
    }
    const sigLevelPhoto = await env.proof(d, parcels[1]!, await photoBody(d, mission));
    expect([sigLevelPhoto.statusCode, sigLevelPhoto.json().error.fields[0].reason]).toEqual([
      422,
      "proofKindNotAllowed",
    ]);
    expect((await written(parcels[0]!, mission)).used).toBe(0);
    expect(await parcelStatus(parcels[0]!)).toBe("in_transit");
    const ok = await env.proof(d, parcels[1]!, await sigBody(d, mission));
    expect(ok.json().proof_status).toBe("verified");
    // the code is accepted at every level
    const code = await env.proof(d, parcels[0]!, env.proofBody(GOOD));
    expect(code.json().proof_status).toBe("verified");
  });

  it("T17 R401 a gated parcel (the count is at the limit) answers 422 agentRequired for a photo too, and nothing is used or stored", async () => {
    const { d, mission, parcels } = await ready(1);
    await env.q("update core.delivery_codes set failed_attempts = $2 where parcel_id = $1", [
      parcels[0],
      PROVISIONAL.proofCodeLimit,
    ]);
    const res = await env.proof(d, parcels[0]!, await photoBody(d, mission));
    expect([res.statusCode, res.json().error.fields[0].reason]).toEqual([422, "agentRequired"]);
    expect(await written(parcels[0]!, mission)).toEqual({
      proofs: 0,
      used: 0,
      status: "in_transit",
    });
  });

  it("T17 R401 a rejected wrong code (offline) gates the photo as well", async () => {
    const { d, mission, parcels } = await ready(1);
    const wrong = await env.proof(
      d,
      parcels[0]!,
      env.proofBody(BAD, { proof: { checked_offline: true } }),
    );
    expect(wrong.json()).toMatchObject({ proof_status: "rejected", reason: "codeInvalid" });
    const res = await env.proof(d, parcels[0]!, await photoBody(d, mission));
    expect([res.statusCode, res.json().error.fields[0].reason]).toEqual([422, "agentRequired"]);
  });

  it("T17 an image that is unknown, of another mission or driver, used, or sent twice is 400 on its field, and nothing is written", async () => {
    const { d, mission, parcels } = await ready(2);
    const other = await ready(1);
    const unknown = await env.proof(d, parcels[0]!, {
      ...(await photoBody(d, mission)),
      proof: { kind: "photo", photo_id: randomUUID() },
    });
    expect([unknown.statusCode, unknown.json().error.fields]).toEqual([
      400,
      [{ name: "proof.photo_id", reason: "unknownPhoto" }],
    ]);
    const foreign = await env.proof(d, parcels[0]!, {
      ...(await photoBody(d, mission)),
      proof: { kind: "photo", photo_id: await env.photo(other.d.id, other.mission) },
    });
    expect(foreign.json().error.fields).toEqual([
      { name: "proof.photo_id", reason: "unknownPhoto" },
    ]);
    const badSig = await env.proof(d, parcels[0]!, {
      ...(await sigBody(d, mission)),
      proof: {
        kind: "signatureAndPhoto",
        signature_photo_id: randomUUID(),
        photo_id: await env.photo(d.id, mission),
      },
    });
    expect(badSig.json().error.fields).toEqual([
      { name: "proof.signature_photo_id", reason: "unknownPhoto" },
    ]);
    const same = await env.photo(d.id, mission);
    const twice = await env.proof(d, parcels[0]!, {
      ...(await sigBody(d, mission)),
      proof: { kind: "signatureAndPhoto", signature_photo_id: same, photo_id: same },
    });
    expect([twice.statusCode, twice.json().error.fields]).toEqual([
      400,
      [{ name: "proof.photo_id", reason: "photoUsed" }],
    ]);
    expect(await written(parcels[0]!, mission)).toEqual({
      proofs: 0,
      used: 0,
      status: "in_transit",
    });
    // a used one: the photo of a first, verified proof
    const first = await photoBody(d, mission);
    expect((await env.proof(d, parcels[0]!, first)).statusCode).toBe(200);
    const reuse = await env.proof(d, parcels[1]!, {
      ...(await photoBody(d, mission)),
      proof: first.proof,
    });
    expect([reuse.statusCode, reuse.json().error.fields]).toEqual([
      400,
      [{ name: "proof.photo_id", reason: "photoUsed" }],
    ]);
    expect(await parcelStatus(parcels[1]!)).toBe("in_transit");
  });

  it("T17 the replay of the same event returns the first verdict and changes nothing, even though its photo is used and the mission is over", async () => {
    const { d, mission, parcels } = await ready(1);
    const body = await photoBody(d, mission);
    const first = await env.proof(d, parcels[0]!, body);
    const again = await env.proof(d, parcels[0]!, body);
    expect([again.statusCode, again.json()]).toEqual([200, first.json()]);
    expect((await proofRows(parcels[0]!)).length).toBe(1);
    const reused = await env.proof(d, parcels[0]!, { ...body, occurred_at: env.iso(-1000) });
    expect([reused.statusCode, reused.json().error.fields]).toEqual([
      409,
      [{ name: "event_id", reason: "eventReused" }],
    ]);
  });

  it("T17 R402 an offline time rejection for a photo: 200 rejected timeOutOfWindow, the parcel stays in transit, the proof is stored unverified, the photo is used, one agent alert", async () => {
    const { d, mission, parcels } = await ready(1);
    // before the arrival (30 minutes after the acceptance) but after the acceptance
    const res = await env.proof(
      d,
      parcels[0]!,
      await photoBody(d, mission, { occurred_at: env.iso(-60_000) }),
    );
    expect([res.statusCode, res.json()]).toEqual([
      200,
      {
        parcel_id: parcels[0],
        proof_status: "rejected",
        reason: "timeOutOfWindow",
        mission_status: "arrived",
      },
    ]);
    expect(await parcelStatus(parcels[0]!)).toBe("in_transit");
    expect(await proofRows(parcels[0]!)).toEqual([
      { kind: "photo", code_verified: false, has_file: true, has_loc: true },
    ]);
    expect(await used(mission)).toBe(1);
    expect((await alerts(d.id)).map((a) => [a.kind, a.rule, a.recipient_role])).toEqual([
      ["proofRejected", "R402", "agent"],
    ]);
    // a rejection for time does not close the gate: a later photo goes through
    const ok = await env.proof(d, parcels[0]!, await photoBody(d, mission));
    expect(ok.json().proof_status).toBe("verified");
  });

  it("T16 T17 R407 GH-485 a photo taken before the driver's work on ANOTHER mission and sent after it is verified, one dated before work on the SAME mission is timeOutOfWindow", async () => {
    const a = await ready(3);
    const tA = env.clock.now;
    const b = await env.arrivedWithCodes(a.d, 1); // 30+ minutes later
    await env.setCode(b.parcels[0]!, GOOD);
    expect((await env.proof(a.d, b.parcels[0]!, env.proofBody(GOOD))).statusCode).toBe(200);
    const at = (min: number) => ({ occurred_at: new Date(tA + min * 60_000).toISOString() });
    const kept = await env.proof(a.d, a.parcels[0]!, await photoBody(a.d, a.mission, at(10)));
    expect([kept.statusCode, kept.json().proof_status]).toEqual([200, "verified"]);
    const signed = await env.proof(a.d, a.parcels[1]!, await sigBody(a.d, a.mission, at(12)));
    expect([signed.statusCode, signed.json().proof_status]).toEqual([200, "verified"]);
    const back = await env.proof(a.d, a.parcels[2]!, await photoBody(a.d, a.mission, at(5)));
    expect([back.statusCode, back.json().proof_status, back.json().reason]).toEqual([
      200,
      "rejected",
      "timeOutOfWindow",
    ]);
    expect(await parcelStatus(a.parcels[2]!)).toBe("in_transit");
  });

  it("T16 R402 GH-485 two photos sent late are both verified when staff acted on the order after them", async () => {
    const { d, mission, order, parcels } = await ready(2);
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
      const res = await env.proof(
        d,
        parcels[i]!,
        await photoBody(d, mission, { occurred_at: at(min) }),
      );
      expect([res.statusCode, res.json().proof_status]).toEqual([200, "verified"]);
    }
  });

  it("R402 GH-485 a photo dated before a failed delivery on the SAME mission (no proof attempt) is timeOutOfWindow", async () => {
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
    const late = await env.proof(
      d,
      parcels[1]!,
      await photoBody(d, mission, { occurred_at: new Date(arrived + 5 * 60_000).toISOString() }),
    );
    expect([late.statusCode, late.json().reason]).toEqual([200, "timeOutOfWindow"]);
  });

  it("T17 R407 a photo captured after the parcel failed delivery is rejected missionEnded (no state change)", async () => {
    const { d, mission, parcels } = await ready(2);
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
    const after = await env.proof(
      d,
      parcels[0]!,
      await photoBody(d, mission, { occurred_at: env.iso(30_000) }),
    );
    expect(after.json()).toMatchObject({ proof_status: "rejected", reason: "missionEnded" });
    expect(await parcelStatus(parcels[0]!)).toBe("delivery_failed");
    expect(await used(mission)).toBe(2); // the failure's photo and the rejected proof's
  });

  it("T17 R407 a photo captured before the order was canceled by someone else is stateChanged (one R407 alert, the photo used, no state move)", async () => {
    const { d, mission, order, parcels } = await ready(1);
    env.clock.now += 60_000; // the arrival is behind the capture
    const photo = await photoBody(d, mission, { occurred_at: env.iso(-1000) });
    // the cancel (an agent's decision) comes after the capture and before the phone's proof reaches the server
    await env.q("update core.orders set status = 'canceled' where id = $1", [order]);
    await env.q("update core.orders set ended_at = $2 where id = $1", [order, env.iso(-500)]);
    const res = await env.proof(d, parcels[0]!, photo);
    expect([res.statusCode, res.json()]).toMatchObject([
      200,
      { proof_status: "rejected", reason: "stateChanged" },
    ]);
    expect(await parcelStatus(parcels[0]!)).toBe("in_transit");
    expect(await used(mission)).toBe(1);
    expect((await alerts(d.id)).map((a) => [a.kind, a.rule, a.recipient_role])).toEqual([
      ["proofStateChanged", "R407", "agent"],
    ]);
  });
});

describe("T17 R403 R404 the distance alert and the escalation", () => {
  it("T17 R403 a proof far from the address passes and raises one R403 alert for an agent (distance and accuracy in the details)", async () => {
    const { d, mission, parcels } = await ready(1);
    const res = await env.proof(d, parcels[0]!, await photoBody(d, mission, { position: FAR }));
    expect([res.statusCode, res.json()]).toEqual([
      200,
      { parcel_id: parcels[0], proof_status: "verified", reason: null, mission_status: "finished" },
    ]);
    expect(await parcelStatus(parcels[0]!)).toBe("handed_over");
    const rows = await alerts(d.id);
    expect(rows.map((a) => [a.kind, a.rule, a.recipient_role])).toEqual([
      ["proofFar", "R403", "agent"],
    ]);
    expect(rows[0]!.details.distance_m).toBeGreaterThan(1000);
    expect(rows[0]!.details.distance_m).toBeLessThan(1200);
    expect(rows[0]!.details.accuracy_m).toBe(10);
  });

  it("T17 R403 a proof by code far from the address raises it too; one near, or without a position, raises none", async () => {
    const { d, parcels } = await ready(3);
    const far = await env.proof(d, parcels[0]!, env.proofBody(GOOD, { position: FAR }));
    expect(far.json().proof_status).toBe("verified");
    expect((await alerts(d.id)).map((a) => a.kind)).toEqual(["proofFar"]);
    await env.proof(d, parcels[1]!, env.proofBody(GOOD, { position: NEAR }));
    await env.proof(d, parcels[2]!, env.proofBody(GOOD));
    expect((await alerts(d.id)).map((a) => a.kind)).toEqual(["proofFar"]);
  });

  it("T17 R403 no alert when the address has no position or the setting is empty", async () => {
    const a = await ready(1);
    await env.q(
      "update core.addresses set location = null where id = (select r.address_id from core.recipients r join core.orders o on o.recipient_id = r.id where o.id = $1)",
      [a.order],
    );
    await env.proof(a.d, a.parcels[0]!, await photoBody(a.d, a.mission, { position: FAR }));
    expect(await alerts(a.d.id)).toEqual([]);
    const b = await ready(1);
    await env.q("update core.pricing_settings set proof_distance_alert_m = null");
    try {
      await env.proof(b.d, b.parcels[0]!, await photoBody(b.d, b.mission, { position: FAR }));
      expect(await alerts(b.d.id)).toEqual([]);
    } finally {
      await env.q("update core.pricing_settings set proof_distance_alert_m = 500");
    }
  });

  it("T17 R404 the third alert for a driver raises one R404 alert to operations, not two (a fourth adds none)", async () => {
    const { d, mission, parcels } = await ready(4);
    const kinds = async () => (await alerts(d.id)).map((a) => a.kind);
    await env.proof(d, parcels[0]!, await photoBody(d, mission, { position: FAR }));
    await env.proof(d, parcels[1]!, await photoBody(d, mission, { position: FAR }));
    expect(await kinds()).toEqual(["proofFar", "proofFar"]);
    await env.proof(d, parcels[2]!, await photoBody(d, mission, { position: FAR }));
    const three = await alerts(d.id);
    expect(three.map((a) => [a.kind, a.rule, a.recipient_role])).toEqual([
      ["driverAlertsRepeated", "R404", "operations"],
      ["proofFar", "R403", "agent"],
      ["proofFar", "R403", "agent"],
      ["proofFar", "R403", "agent"],
    ]);
    await env.proof(d, parcels[3]!, await photoBody(d, mission, { position: FAR }));
    expect((await kinds()).filter((k) => k === "driverAlertsRepeated")).toHaveLength(1);
    expect((await kinds()).filter((k) => k === "proofFar")).toHaveLength(4);
  });

  it("T17 R404 the escalation counts the alerts of every delivery-proof kind of the driver, and none of another driver's", async () => {
    const a = await ready(1);
    const b = await ready(3);
    // two alerts of b's own: far, and a rejected code offline
    await env.proof(b.d, b.parcels[0]!, await photoBody(b.d, b.mission, { position: FAR }));
    await env.proof(b.d, b.parcels[1]!, env.proofBody(BAD, { proof: { checked_offline: true } }));
    await env.proof(a.d, a.parcels[0]!, await photoBody(a.d, a.mission, { position: FAR }));
    expect((await alerts(a.d.id)).map((x) => x.kind)).toEqual(["proofFar"]);
    expect((await alerts(b.d.id)).map((x) => x.kind).sort()).toEqual([
      "proofCodeRepeated",
      "proofFar",
    ]);
    // the third of b's: a time rejection
    await env.proof(
      b.d,
      b.parcels[2]!,
      await photoBody(b.d, b.mission, { occurred_at: env.iso(-60_000) }),
    );
    expect((await alerts(b.d.id)).map((x) => x.kind)).toContain("driverAlertsRepeated");
    expect((await alerts(a.d.id)).map((x) => x.kind)).toEqual(["proofFar"]);
  });

  it("T17 R404 two proof alerts of one driver committed at the same time still raise exactly one escalation (the lock is per driver)", async () => {
    const { d } = await ready(1);
    const at = env.iso();
    const call = async (c: pg.Client, key: string) => {
      await c.query("select set_config('app.user_id', $1, false)", [d.id]);
      return c.query(
        `select core.driver_proof_alert('proofFar', 'R403', 'agent', $1::uuid, 'parcel', $2, '{}'::jsonb, $3, $4::timestamptz)`,
        [d.id, key, key, at],
      );
    };
    // one alert already committed, threshold 3: the two concurrent ones are the 2nd and the 3rd
    const sup = new pg.Client({ connectionString: env.url("postgres") });
    await sup.connect();
    await call(sup, "r404-seq");
    await sup.end();
    const a = new pg.Client({ connectionString: env.url("postgres") });
    const b = new pg.Client({ connectionString: env.url("postgres") });
    await Promise.all([a.connect(), b.connect()]);
    try {
      await Promise.all([a.query("begin"), b.query("begin")]);
      await call(a, "r404-a");
      const second = call(b, "r404-b"); // waits for a's lock until a commits
      await new Promise((r) => setTimeout(r, 200));
      await a.query("commit");
      await second;
      await b.query("commit");
    } finally {
      await a.end();
      await b.end();
    }
    const kinds = (await alerts(d.id)).map((x) => x.kind);
    expect(kinds.filter((k) => k === "driverAlertsRepeated")).toHaveLength(1);
    expect(kinds.filter((k) => k === "proofFar")).toHaveLength(3);
  });

  it("T17 LIV-07 a photo proof has no upper cap from the offline validity setting: accepted more than 12 h ago, it still verifies", async () => {
    const { d, mission, parcels } = await ready(1);
    env.clock.now += (PROVISIONAL.offlineCheckHours + 2) * 3_600_000;
    const res = await env.proof(d, parcels[0]!, await photoBody(d, mission));
    expect([res.statusCode, res.json().proof_status]).toEqual([200, "verified"]);
    expect(await parcelStatus(parcels[0]!)).toBe("handed_over");
    expect(await alerts(d.id)).toEqual([]);
  });

  it("T17 R404 tampered and state-changed alerts count, an alert older than the window and other kinds (cash, mission refusals) do not", async () => {
    const { d } = await ready(1);
    const at = env.iso();
    const put = (kind: string, key: string, createdAt = at) =>
      env.q(
        `insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
         values ($1, 'R404', 'agent', $2, 'driver', $5, '{}', $3, $4)`,
        [kind, d.id, key, createdAt, d.id],
      );
    const trigger = async (key: string) => {
      const c = new pg.Client({ connectionString: env.url("postgres") });
      await c.connect();
      try {
        await c.query("select set_config('app.user_id', $1, false)", [d.id]);
        await c.query(
          `select core.driver_proof_alert('proofFar', 'R403', 'agent', $1::uuid, 'parcel', $2, '{}'::jsonb, $2, $3::timestamptz)`,
          [d.id, key, at],
        );
      } finally {
        await c.end();
      }
    };
    await put("proofRejected", "old", env.iso(-169 * 3_600_000)); // outside the 168 h window
    await put("missionRefusals", "other-1");
    await put("cashGap", "other-2");
    await trigger("t-1"); // counts: proofFar only
    expect((await alerts(d.id)).map((a) => a.kind)).not.toContain("driverAlertsRepeated");
    await put("proofTampered", "tampered");
    await trigger("t-2"); // proofFar x2 + proofTampered = 3
    expect((await alerts(d.id)).map((a) => a.kind)).toContain("driverAlertsRepeated");
    // proofStateChanged counts as well
    const e = await ready(1);
    await env.q(
      `insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
       values ('proofStateChanged', 'R407', 'agent', $1::uuid, 'driver', $3, '{}', 's-1', $2), ('proofFar', 'R403', 'agent', $1::uuid, 'driver', $3, '{}', 's-2', $2)`,
      [e.d.id, at, e.d.id],
    );
    const c = new pg.Client({ connectionString: env.url("postgres") });
    await c.connect();
    await c.query("select set_config('app.user_id', $1, false)", [e.d.id]);
    await c.query(
      `select core.driver_proof_alert('proofFar', 'R403', 'agent', $1::uuid, 'parcel', 's-3', '{}'::jsonb, 's-3', $2::timestamptz)`,
      [e.d.id, at],
    );
    await c.end();
    expect((await alerts(e.d.id)).map((a) => a.kind)).toContain("driverAlertsRepeated");
  });

  it("T17 R404 a window of NULL turns the escalation off", async () => {
    const { d, mission, parcels } = await ready(3);
    await env.q("update core.pricing_settings set driver_alerts_window_hours = null");
    try {
      for (const p of parcels)
        await env.proof(d, p, await photoBody(d, mission, { position: FAR }));
      expect((await alerts(d.id)).map((a) => a.kind)).toEqual(["proofFar", "proofFar", "proofFar"]);
    } finally {
      await env.q("update core.pricing_settings set driver_alerts_window_hours = 168");
    }
  });
});
