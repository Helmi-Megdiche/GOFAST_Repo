import { describe, expect, it } from "vitest";
import { Keys } from "../auth/crypto.ts";
import type { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { DriverService } from "./driver.service.ts";

// GH-230 slice 3 (LIV-06, R401, R402, T15, T16): the API layer of POST /v1/parcels/{id}/proofs. The definer's answers are faked; what
// is checked is what goes to the database (the HMAC, never the code), what is refused before it (400), and how its answer becomes the contract's.

const NOW = new Date("2026-12-01T10:00:00.000Z");
const actor = {
  userId: "00000000-0000-4000-8000-000000000001",
  role: "driver",
} as unknown as Actor;
const PARCEL = "00000000-0000-4000-8000-0000000000C1";
const keys = new Keys("k".repeat(40));
const PHOTO = "00000000-0000-4000-8000-0000000000F1";
const POS = { lat: 36.8, lng: 10.18, accuracy_m: 8 };
type Answer = Record<string, unknown>;

function service(answer: Answer | Error) {
  const sent: string[] = [];
  let committed = false;
  const db = {
    withActor: async (_a: unknown, fn: (tx: unknown) => Promise<unknown>) => {
      const out = await fn({
        execute: async (query: { queryChunks?: unknown[] }) => {
          sent.push(JSON.stringify(query.queryChunks));
          if (answer instanceof Error) throw answer;
          return { rows: [{ r: answer }] };
        },
      });
      committed = true;
      return out;
    },
  } as unknown as Db;
  return {
    s: new DriverService({ db, keys, now: () => NOW } as never),
    sent,
    committed: () => committed,
  };
}
const body = (o: Record<string, unknown> = {}, proof: Record<string, unknown> = {}) =>
  ({
    event_id: "00000000-0000-4000-8000-0000000000E1",
    occurred_at: NOW.toISOString(),
    client_sent_at: NOW.toISOString(),
    proof: {
      kind: "code",
      code: "4821",
      checked_offline: false,
      offline_failed_attempts: 0,
      ...proof,
    },
    ...o,
  }) as never;
const refusal = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(ApiError);
  return e as ApiError;
};

describe("T15 T16 the proof route, API side", () => {
  it("sends the HMAC of the code with the parcel, never the code itself", async () => {
    const { s, sent } = service({
      outcome: "verified",
      reason: null,
      attempts_left: null,
      mission_status: "finished",
    });
    const res = await s.createParcelProof(actor, PARCEL, body());
    expect(res).toEqual({
      parcel_id: PARCEL,
      proof_status: "verified",
      reason: null,
      mission_status: "finished",
    });
    const text = sent[0]!;
    expect(text).toContain(keys.mac("delivery-code", `${PARCEL.toLowerCase()}:4821`));
    expect(text).not.toContain("4821");
  });

  it("T15 a wrong online code is a 422 RULE_REFUSED on proof.code with attempts_left, thrown after the commit", async () => {
    const { s, committed } = service({
      outcome: "codeInvalid",
      reason: null,
      attempts_left: 3,
      mission_status: "arrived",
    });
    const e = await refusal(s.createParcelProof(actor, PARCEL, body()));
    expect([e.code, e.status, e.fields]).toEqual([
      "RULE_REFUSED",
      422,
      [{ name: "proof.code", reason: "codeInvalid", details: { attempts_left: 3 } }],
    ]);
    // the count of the wrong code is in the committed transaction: the 422 is thrown after it
    expect(committed()).toBe(true);
  });

  it("T15 the limit and the gate are both 422 agentRequired", async () => {
    for (const outcome of ["agentRequired", "gate"]) {
      const { s } = service({ outcome, reason: null, attempts_left: 0, mission_status: "arrived" });
      const e = await refusal(s.createParcelProof(actor, PARCEL, body()));
      expect(e.fields).toEqual([{ name: "proof.code", reason: "agentRequired" }]);
    }
  });

  it("T16 an offline rejection is a 200 with its reason", async () => {
    const { s } = service({
      outcome: "rejected",
      reason: "timeOutOfWindow",
      attempts_left: null,
      mission_status: "arrived",
    });
    expect(await s.createParcelProof(actor, PARCEL, body({}, { checked_offline: true }))).toEqual({
      parcel_id: PARCEL,
      proof_status: "rejected",
      reason: "timeOutOfWindow",
      mission_status: "arrived",
    });
  });

  it("answers 400 before the database for an occurred_at ahead of the skew, a bad time, a bad position, a bad code", async () => {
    const cases: [Record<string, unknown>, Record<string, unknown>, string][] = [
      [{ occurred_at: new Date(NOW.getTime() + 6 * 60_000).toISOString() }, {}, "occurred_at"],
      [{ occurred_at: "nope" }, {}, "occurred_at"],
      [{ client_sent_at: "nope" }, {}, "client_sent_at"],
      [{ position: { lat: 99, lng: 10, accuracy_m: 5 } }, {}, "position.lat"],
      [{}, { code: "48" }, "proof.code"],
      [{}, { kind: "photo" }, "proof.photo_id"],
      [{}, { kind: "photo", photo_id: PHOTO }, "position"],
      [
        { position: POS },
        { kind: "signatureAndPhoto", photo_id: PHOTO },
        "proof.signature_photo_id",
      ],
      [{}, { kind: "agentPhone" }, "proof.kind"],
    ];
    for (const [over, proof, field] of cases) {
      const { s, sent } = service({});
      const e = await refusal(s.createParcelProof(actor, PARCEL, body(over, proof)));
      expect([e.status, e.fields[0]?.name]).toEqual([400, field]);
      expect(sent).toEqual([]);
    }
  });

  it("maps the database refusals: 404, eventReused, illegalMove, a time before the acceptance", async () => {
    const pg = (code: string, hint?: string) => Object.assign(new Error("x"), { code, hint });
    const table: [Error, number, unknown][] = [
      [pg("P0002"), 404, []],
      [pg("55000", "eventReused"), 409, [{ name: "event_id", reason: "eventReused" }]],
      [pg("55000", "illegalMove"), 409, [{ name: "status", reason: "illegalMove" }]],
      [pg("22023", "occurred_at"), 400, [{ name: "occurred_at", reason: "invalid" }]],
    ];
    for (const [error, status, fields] of table) {
      const { s } = service(error);
      const e = await refusal(s.createParcelProof(actor, PARCEL, body()));
      expect([e.status, e.fields]).toEqual([status, fields]);
    }
  });

  it("T17 LIV-07 a photo proof goes to parcel_proof_images with the ids and the position, no code hash", async () => {
    const { s, sent } = service({
      outcome: "verified",
      reason: null,
      attempts_left: null,
      mission_status: "finished",
    });
    const res = await s.createParcelProof(actor, PARCEL, {
      ...(body() as object),
      position: POS,
      proof: { kind: "photo", photo_id: PHOTO },
    } as never);
    expect(res).toEqual({
      parcel_id: PARCEL,
      proof_status: "verified",
      reason: null,
      mission_status: "finished",
    });
    expect(sent.join("")).toContain("parcel_proof_images");
    expect(sent.join("")).toContain(PHOTO);
  });

  it("T17 LIV-07 the new database answers become the contract's: proofKindNotAllowed 422, agentRequired on proof.kind, the 400s on the image fields", async () => {
    const photoBody = {
      ...(body() as object),
      position: POS,
      proof: { kind: "photo", photo_id: PHOTO },
    } as never;
    const kind = service({
      outcome: "kindNotAllowed",
      reason: null,
      attempts_left: null,
      mission_status: "arrived",
    });
    const e = await refusal(kind.s.createParcelProof(actor, PARCEL, photoBody));
    expect([e.status, e.fields]).toEqual([
      422,
      [{ name: "proof.kind", reason: "proofKindNotAllowed" }],
    ]);
    const gate = service({
      outcome: "gate",
      reason: null,
      attempts_left: 0,
      mission_status: "arrived",
    });
    const g = await refusal(gate.s.createParcelProof(actor, PARCEL, photoBody));
    expect(g.fields).toEqual([{ name: "proof.kind", reason: "agentRequired" }]);
    const pg = (hint: string) => Object.assign(new Error("x"), { code: "22023", hint });
    for (const [hint, fields] of [
      ["unknownPhoto:photo_id", [{ name: "proof.photo_id", reason: "unknownPhoto" }]],
      ["photoUsed:signature_photo_id", [{ name: "proof.signature_photo_id", reason: "photoUsed" }]],
      ["positionRequired", [{ name: "position", reason: "required" }]],
    ] as const) {
      const { s } = service(pg(hint));
      const x = await refusal(s.createParcelProof(actor, PARCEL, photoBody));
      expect([x.status, x.fields]).toEqual([400, fields]);
    }
  });

  it("T17 LIV-07 RV-22 the same image id twice is 400 photoUsed on proof.photo_id before the database is asked", async () => {
    const { s, sent } = service({});
    const e = await refusal(
      s.createParcelProof(actor, PARCEL, {
        ...(body() as object),
        proof: { kind: "signatureAndPhoto", signature_photo_id: PHOTO, photo_id: PHOTO },
      } as never),
    );
    expect([e.status, e.fields]).toEqual([400, [{ name: "proof.photo_id", reason: "photoUsed" }]]);
    expect(sent).toEqual([]);
  });
});
