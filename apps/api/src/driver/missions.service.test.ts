import { MISSION_EVENT_MAX_SKEW_MS } from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { DriverService } from "./driver.service.ts";

// GH-205 DA3: the service runs the domain's checkMissionMove BEFORE the database (layer one); the definer checks again (layer two, in
// driver-missions.int.test.ts). A fake database that records every statement shows what was sent.

const NOW = new Date("2026-12-01T10:00:00.000Z");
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
});

function service(status: string | null) {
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
  const s = new DriverService({ db, now: () => NOW } as never);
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
