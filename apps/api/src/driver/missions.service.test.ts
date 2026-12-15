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

describe("GH-230 B1: the events route refuses any type but arrived", () => {
  it("pickedUp, pickupFailed, deliveryFailed and an unknown type are 409 illegalMove on type, and the database is never called", async () => {
    for (const type of ["pickedUp", "pickupFailed", "deliveryFailed", "bogus"]) {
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
