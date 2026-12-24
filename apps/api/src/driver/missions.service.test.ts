import { MISSION_EVENT_MAX_SKEW_MS } from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { DriverService } from "./driver.service.ts";

// GH-205 DA3: the service runs the domain's checkMissionMove BEFORE the database (layer one); the definer checks again (layer two, in
// driver-missions.int.test.ts). A fake database that records every statement shows what was sent.

const NOW = new Date("2026-12-01T10:00:00.000Z");
const ACCEPTED = new Date("2026-12-01T09:30:00.000Z");
const actor = {
  userId: "00000000-0000-4000-8000-000000000001",
  role: "driver",
} as unknown as Actor;
const row = (status: string) => ({
  id: "00000000-0000-4000-8000-0000000000aa",
  order_id: "00000000-0000-4000-8000-0000000000bb",
  tracking_number: "FG-TEST-0001",
  kind: "pickup",
  status,
  offered_at: NOW,
  expires_at: null,
  arrived_at: null,
  finished_at: null,
  service: "standard",
  pickup_name: "Sami",
  pickup_street: "Rue 1",
  pickup_zone_id: "00000000-0000-4000-8000-0000000000c1",
  pickup_zone_name: "Alpha",
  pickup_note: null,
  pickup_latitude: null,
  pickup_longitude: null,
  pickup_window_start: null,
  pickup_window_end: null,
  delivery_name: null,
  delivery_street: "Rue 2",
  delivery_zone_id: "00000000-0000-4000-8000-0000000000c2",
  delivery_zone_name: "Bravo",
  delivery_note: null,
  delivery_latitude: null,
  delivery_longitude: null,
  delivery_window_start: null,
  delivery_window_end: null,
  parcel_count: 1,
  parcel_size: "small",
  weight_grams: 500,
  cash_to_collect_millimes: null,
  proof_level: "codeOrPhotoWithPosition",
  accepted_at: ACCEPTED,
});

function service(status: string | null, now: () => Date = () => NOW) {
  const sent: string[] = [];
  const db = {
    withActor: async (_a: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        execute: async (query: { queryChunks?: unknown[] }) => {
          const text = JSON.stringify(query.queryChunks);
          sent.push(text);
          if (text.includes("driver_missions"))
            return { rows: status === null ? [] : [row(status)] };
          // the mission is in no round
          if (text.includes("mission_rounds")) return { rows: [] };
          return { rows: [{}] };
        },
      }),
  } as unknown as Db;
  const s = new DriverService({ db, now } as never);
  return { s, sent };
}
const event = (occurred_at = NOW.toISOString()) =>
  ({ event_id: "00000000-0000-4000-8000-0000000000ee", occurred_at, type: "arrived" }) as never;

describe("GH-205 DA3: createMissionEvent, layer one (the domain's move check before the database)", () => {
  it("a mission that is not accepted (proposed) is 409 illegalMove and the arrival definer is never called", async () => {
    const { s, sent } = service("proposed");
    await expect(s.createMissionEvent(actor, "id", event())).rejects.toMatchObject({
      code: "STATE_CONFLICT",
      fields: [{ name: "status", reason: "illegalMove" }],
    });
    expect(sent.some((t) => t.includes("mission_arrived"))).toBe(false);
  });

  it("an accepted mission goes to the definer; an arrived one too (the definer answers the replay or refuses)", async () => {
    for (const status of ["accepted", "arrived"]) {
      const { s, sent } = service(status);
      await s.createMissionEvent(actor, "id", event());
      expect(
        sent.some((t) => t.includes("mission_arrived")),
        status,
      ).toBe(true);
    }
  });

  it("an unknown mission is 404 and nothing else is sent", async () => {
    const { s, sent } = service(null);
    await expect(s.createMissionEvent(actor, "id", event())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(sent.some((t) => t.includes("mission_arrived"))).toBe(false);
  });

  it("an occurred_at after the reception plus the skew is a 400 before any query; exactly at the skew goes through", async () => {
    const { s, sent } = service("accepted");
    const late = new Date(NOW.getTime() + MISSION_EVENT_MAX_SKEW_MS + 1).toISOString();
    await expect(s.createMissionEvent(actor, "id", event(late))).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "occurred_at", reason: "inTheFuture" }],
    });
    expect(sent).toEqual([]);
    const edge = new Date(NOW.getTime() + MISSION_EVENT_MAX_SKEW_MS).toISOString();
    await s.createMissionEvent(actor, "id", event(edge));
    expect(sent.length).toBeGreaterThan(0);
  });
});

describe("GH-230 B1: the events route refuses a type that does not exist", () => {
  it("an unknown type is 409 illegalMove on type, and the database is never called", async () => {
    for (const type of ["bogus", "handedOver"]) {
      const { s, sent } = service("accepted");
      const body = { ...(event() as object), type } as never;
      await expect(s.createMissionEvent(actor, "id", body), type).rejects.toMatchObject({
        code: "STATE_CONFLICT",
        fields: [{ name: "type", reason: "illegalMove" }],
      });
      expect(sent, type).toEqual([]);
    }
  });

  it("arrived still goes to the definer", async () => {
    const { s, sent } = service("accepted");
    await s.createMissionEvent(actor, "id", event());
    expect(sent.some((t) => t.includes("mission_arrived"))).toBe(true);
  });
});

const PHOTO = "00000000-0000-4000-8000-0000000000f1";
const picked = (extra: object = {}) =>
  ({
    event_id: "00000000-0000-4000-8000-0000000000ee",
    occurred_at: NOW.toISOString(),
    type: "pickedUp",
    parcels: ["FGP-000123", "FGP-000124"],
    ...extra,
  }) as never;
const failed = (extra: object = {}) =>
  ({
    event_id: "00000000-0000-4000-8000-0000000000ee",
    occurred_at: NOW.toISOString(),
    type: "pickupFailed",
    reason_code: "recipientAbsent",
    photo_id: PHOTO,
    ...extra,
  }) as never;

describe("LIV-04 R502 GH-230 slice 2: pickedUp and pickupFailed, the body is checked before any read (400)", () => {
  it.each([
    ["no barcode", picked({ parcels: [] }), "parcels", "required"],
    ["a barcode named twice", picked({ parcels: ["A", "A"] }), "parcels", "duplicate"],
    ["an empty barcode", picked({ parcels: [""] }), "parcels", "invalid"],
    [
      "a latitude out of range",
      picked({ position: { lat: 91, lng: 10, accuracy_m: 5 } }),
      "position.lat",
      "invalid",
    ],
    [
      "a negative accuracy",
      picked({ position: { lat: 36, lng: 10, accuracy_m: -1 } }),
      "position.accuracy_m",
      "invalid",
    ],
    [
      "client_sent_at that is not a time",
      picked({ client_sent_at: "yesterday" }),
      "client_sent_at",
      "invalid",
    ],
    [
      "a reason that is not in the R502 list",
      failed({ reason_code: "tired" }),
      "reason_code",
      "invalid",
    ],
    ["other without a note", failed({ reason_code: "other" }), "reason_note", "required"],
    [
      "other with a blank note",
      failed({ reason_code: "other", reason_note: "  " }),
      "reason_note",
      "required",
    ],
    ["a note with a NUL", failed({ reason_note: "a\u0000b" }), "reason_note", "invalid"],
    ["a note over the cap", failed({ reason_note: "a".repeat(2001) }), "reason_note", "maxLength"],
    ["a photo_id that is not a uuid", failed({ photo_id: "x" }), "photo_id", "invalid"],
  ])("%s is a 400 on the field and nothing is sent", async (_n, body, name, reason) => {
    const { s, sent } = service("arrived");
    await expect(s.createMissionEvent(actor, "id", body)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name, reason }],
    });
    expect(sent).toEqual([]);
  });

  it("every reason of the list goes to the pickupFailed definer (other with a note)", async () => {
    for (const reason_code of [
      "recipientAbsent",
      "phoneUnreachable",
      "recipientRefused",
      "addressIncorrect",
      "other",
    ]) {
      const { s, sent } = service("arrived");
      await s.createMissionEvent(
        actor,
        "id",
        failed({ reason_code, reason_note: "portail fermé" }),
      );
      expect(
        sent.some((t) => t.includes("mission_pickup_failed")),
        reason_code,
      ).toBe(true);
    }
  });
});

describe("LIV-04 R502 GH-230 slice 2: the order of the answers (layer one), then the definer", () => {
  it("an occurred_at ahead of the skew is a 400 before the 404 and before any query", async () => {
    const { s, sent } = service(null);
    const late = new Date(NOW.getTime() + MISSION_EVENT_MAX_SKEW_MS + 1).toISOString();
    await expect(
      s.createMissionEvent(actor, "id", picked({ occurred_at: late })),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "occurred_at", reason: "inTheFuture" }],
    });
    expect(sent).toEqual([]);
  });

  it("an unknown mission is 404, the definers are never called", async () => {
    for (const body of [picked(), failed()]) {
      const { s, sent } = service(null);
      await expect(s.createMissionEvent(actor, "id", body)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(sent.some((t) => t.includes("mission_pick"))).toBe(false);
    }
  });

  it("a mission that never takes an event (proposed, refused, expired) is 409 illegalMove on status, the definers are never called", async () => {
    for (const status of ["proposed", "refused", "expired"]) {
      for (const body of [picked(), failed()]) {
        const { s, sent } = service(status);
        await expect(s.createMissionEvent(actor, "id", body), status).rejects.toMatchObject({
          code: "STATE_CONFLICT",
          fields: [{ name: "status", reason: "illegalMove" }],
        });
        expect(sent.some((t) => t.includes("mission_pick"))).toBe(false);
      }
    }
  });

  it("an accepted, arrived or finished mission goes to the definer, which answers replay, eventReused, then illegalMove", async () => {
    for (const status of ["accepted", "arrived", "finished"]) {
      const { s, sent } = service(status);
      await s.createMissionEvent(actor, "id", picked());
      expect(
        sent.some((t) => t.includes("mission_picked_up")),
        status,
      ).toBe(true);
    }
  });

  it("an occurred_at before the acceptance is a 400 even on an arrived mission, the definer is never called", async () => {
    const { s, sent } = service("arrived");
    const early = new Date(ACCEPTED.getTime() - 1).toISOString();
    await expect(
      s.createMissionEvent(actor, "id", failed({ occurred_at: early })),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "occurred_at", reason: "invalid" }],
    });
    expect(sent.some((t) => t.includes("mission_pick"))).toBe(false);
  });

  it("R403: a position never refuses; client_sent_at beyond the skew marks the clock untrusted and still goes through", async () => {
    const { s, sent } = service("arrived");
    await s.createMissionEvent(
      actor,
      "id",
      picked({
        position: { lat: 0, lng: 0, accuracy_m: 9000 },
        client_sent_at: new Date(NOW.getTime() + MISSION_EVENT_MAX_SKEW_MS + 1).toISOString(),
      }),
    );
    const call = sent.find((t) => t.includes("mission_picked_up")) ?? "";
    expect(call).toContain('::double precision, "]},true,');
    const ok = service("arrived");
    await ok.s.createMissionEvent(actor, "id", picked({ client_sent_at: NOW.toISOString() }));
    expect(ok.sent.find((t) => t.includes("mission_picked_up"))).toContain(
      '::double precision, "]},false,',
    );
  });
});

describe("LIV-04 R502 GH-230 slice 2: the database's refusals in the contract's words", () => {
  const failing = (code: string, hint: string) => {
    const { s } = service("arrived");
    const db = {
      withActor: async (_a: unknown, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          execute: async (query: { queryChunks?: unknown[] }) => {
            const text = JSON.stringify(query.queryChunks);
            if (text.includes("driver_missions")) return { rows: [row("arrived")] };
            throw Object.assign(new Error("db"), { code, hint });
          },
        }),
    } as unknown as Db;
    void s;
    return new DriverService({ db, now: () => NOW } as never);
  };
  it.each([
    ["22023", "unknownBarcode", "VALIDATION_FAILED", "parcels", "unknownBarcode"],
    ["22023", "unknownPhoto", "VALIDATION_FAILED", "photo_id", "unknownPhoto"],
    ["22023", "photoUsed", "VALIDATION_FAILED", "photo_id", "photoUsed"],
    ["22023", "required", "VALIDATION_FAILED", "reason_note", "required"],
    ["55000", "parcelState:1", "STATE_CONFLICT", "parcels[1].status", "illegalMove"],
    ["55000", "eventReused", "STATE_CONFLICT", "event_id", "eventReused"],
    ["55000", "illegalMove", "STATE_CONFLICT", "status", "illegalMove"],
  ])("%s %s", async (code, hint, apiCode, name, reason) => {
    await expect(
      failing(code, hint).createMissionEvent(actor, "id", picked()),
    ).rejects.toMatchObject({
      code: apiCode,
      fields: [{ name, reason }],
    });
  });
});

describe("GH-205 DA3 round 1: S1, S5, N6, N1", () => {
  it("S5: an occurred_at before the acceptance of an accepted mission is a 400 here, and the arrival definer is never called", async () => {
    const { s, sent } = service("accepted");
    const early = new Date(ACCEPTED.getTime() - 1).toISOString();
    await expect(s.createMissionEvent(actor, "id", event(early))).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "occurred_at", reason: "invalid" }],
    });
    expect(sent.some((t) => t.includes("mission_arrived"))).toBe(false);
    // exactly at the acceptance it goes through to the definer
    await s.createMissionEvent(actor, "id", event(ACCEPTED.toISOString()));
    expect(sent.some((t) => t.includes("mission_arrived"))).toBe(true);
  });

  it("S1: a finished mission goes to the definer (it may be the replay of an event); refused, expired and proposed are 409 here", async () => {
    const finished = service("finished");
    await finished.s.createMissionEvent(actor, "id", event());
    expect(finished.sent.some((t) => t.includes("mission_arrived"))).toBe(true);
    for (const status of ["refused", "expired", "proposed"]) {
      const { s, sent } = service(status);
      await expect(s.createMissionEvent(actor, "id", event()), status).rejects.toMatchObject({
        code: "STATE_CONFLICT",
        fields: [{ name: "status", reason: "illegalMove" }],
      });
      expect(sent.some((t) => t.includes("mission_arrived"))).toBe(false);
    }
  });

  it("N6: accept and the event read the clock once; the definer and the read after it get the same time", async () => {
    let calls = 0;
    const clock = () => new Date(NOW.getTime() + 1000 * calls++);
    const { s, sent } = service("accepted", clock);
    await s.acceptMission(actor, "id");
    expect(calls).toBe(1);
    calls = 0;
    sent.length = 0;
    await s.createMissionEvent(actor, "id", event());
    expect(calls).toBe(1);
    const at = NOW.toISOString();
    expect(sent.every((t) => t.includes(at))).toBe(true);
  });

  it("N1: the database's reasons are read with pgCode and pgHint, down a wrapped cause", async () => {
    const wrapped = (code: string, hint: string) =>
      new Error("outer", {
        cause: new Error("Failed query", { cause: Object.assign(new Error("db"), { code, hint }) }),
      });
    for (const [code, hint, fields, name] of [
      ["55000", "expired", [{ name: "status", reason: "expired" }], "STATE_CONFLICT"],
      ["55000", "eventReused", [{ name: "event_id", reason: "eventReused" }], "STATE_CONFLICT"],
      ["55000", "offDuty", [{ name: "on_duty", reason: "offDuty" }], "RULE_REFUSED"],
      ["22023", "reason", [{ name: "reason", reason: "invalid" }], "VALIDATION_FAILED"],
    ] as const) {
      const db = {
        withActor: async () => {
          throw wrapped(code, hint);
        },
      } as unknown as Db;
      const s = new DriverService({ db, now: () => NOW } as never);
      const call =
        code === "22023"
          ? s.refuseMission(actor, "id", "indisponible")
          : s.acceptMission(actor, "id");
      await expect(call, hint).rejects.toMatchObject({ code: name, fields });
    }
  });
});

const PARCEL = "00000000-0000-4000-8000-0000000000f1";
const entry = (extra: object = {}) => ({
  parcel_id: PARCEL,
  reason_code: "recipientAbsent",
  photo_id: PHOTO,
  offline_failed_attempts: 0,
  ...extra,
});
const delivered = (parcels: unknown, extra: object = {}) =>
  ({
    event_id: "00000000-0000-4000-8000-0000000000ef",
    occurred_at: NOW.toISOString(),
    type: "deliveryFailed",
    parcels,
    ...extra,
  }) as never;

describe("T18 LIV-06 R502 GH-230 slice 4: deliveryFailed, the body is checked before any read (400)", () => {
  it.each([
    ["no parcels", delivered([]), "parcels", "required"],
    ["parcels that is not a list", delivered("x"), "parcels", "required"],
    ["an entry that is not an object", delivered(["x"]), "parcels[0]", "invalid"],
    [
      "a parcel_id that is not a uuid",
      delivered([entry({ parcel_id: "x" })]),
      "parcels[0].parcel_id",
      "invalid",
    ],
    [
      "a parcel named twice",
      delivered([entry(), entry({ photo_id: "00000000-0000-4000-8000-0000000000a2" })]),
      "parcels",
      "duplicate",
    ],
    [
      "a reason out of the list",
      delivered([entry({ reason_code: "tired" })]),
      "parcels[0].reason_code",
      "invalid",
    ],
    [
      "other without a note",
      delivered([entry({ reason_code: "other" })]),
      "parcels[0].reason_note",
      "required",
    ],
    [
      "a photo that is not a uuid",
      delivered([entry({ photo_id: "x" })]),
      "parcels[0].photo_id",
      "invalid",
    ],
    [
      "a negative offline count",
      delivered([entry({ offline_failed_attempts: -1 })]),
      "parcels[0].offline_failed_attempts",
      "invalid",
    ],
    [
      "a fractional offline count",
      delivered([entry({ offline_failed_attempts: 1.5 })]),
      "parcels[0].offline_failed_attempts",
      "invalid",
    ],
    [
      "a missing offline count",
      delivered([entry({ offline_failed_attempts: undefined })]),
      "parcels[0].offline_failed_attempts",
      "invalid",
    ],
    [
      "a latitude out of range",
      delivered([entry()], { position: { lat: 91, lng: 10, accuracy_m: 5 } }),
      "position.lat",
      "invalid",
    ],
  ])("%s is a 400 on the field and nothing is sent", async (_n, body, name, reason) => {
    const { s, sent } = service("arrived");
    await expect(s.createMissionEvent(actor, "id", body)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name, reason }],
    });
    expect(sent).toEqual([]);
  });

  it("a good body goes to the deliveryFailed definer, with the note trimmed", async () => {
    const { s, sent } = service("arrived");
    await s.createMissionEvent(
      actor,
      "id",
      delivered([entry({ reason_code: "other", reason_note: "  portail fermé " })]),
    );
    const call = sent.find((t) => t.includes("mission_delivery_failed"));
    expect(call).toBeDefined();
    expect(call).toContain("portail fermé");
    expect(call).not.toContain("  portail");
  });
});
