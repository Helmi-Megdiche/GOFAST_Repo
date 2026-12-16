import { checkOfflineCode } from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import { Keys } from "../auth/crypto.ts";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";
import { DriverService } from "./driver.service.ts";

// GH-230 slice 3 (LIV-07, R401, R402): the codes the API makes at the acceptance of a delivery leg. A fake database records every statement.
// The database side (states, one row, the lock) is in int/driver-delivery-leg.int.test.ts.

const NOW = new Date("2026-12-01T10:00:00.000Z");
const actor = {
  userId: "00000000-0000-4000-8000-000000000001",
  role: "driver",
} as unknown as Actor;
const MISSION = "00000000-0000-4000-8000-0000000000aa";
const ORDER = "00000000-0000-4000-8000-0000000000bb";
const PARCELS = ["00000000-0000-4000-8000-0000000000c1", "00000000-0000-4000-8000-0000000000c2"];
const keys = new Keys("k".repeat(40));
const row = (kind: string) => ({
  id: MISSION,
  order_id: ORDER,
  tracking_number: "FG-TEST-0001",
  kind,
  status: "accepted",
  offered_at: NOW,
  expires_at: null,
  arrived_at: null,
  finished_at: null,
  service: "standard",
  pickup_name: "Sami",
  pickup_street: "Rue 1",
  pickup_zone_id: "00000000-0000-4000-8000-0000000000d1",
  pickup_zone_name: "Alpha",
  pickup_note: null,
  pickup_latitude: null,
  pickup_longitude: null,
  pickup_window_start: null,
  pickup_window_end: null,
  delivery_name: "Leila",
  delivery_street: "Rue 2",
  delivery_zone_id: "00000000-0000-4000-8000-0000000000d2",
  delivery_zone_name: "Bravo",
  delivery_note: null,
  delivery_latitude: null,
  delivery_longitude: null,
  delivery_window_start: null,
  delivery_window_end: null,
  parcel_count: 2,
  parcel_size: "small",
  weight_grams: 500,
  cash_to_collect_millimes: null,
  proof_level: "codeOrPhotoWithPosition",
  accepted_at: NOW,
});

function service(kind: string, targets: string[], stored: string[]) {
  const sent: { text: string; values: unknown[] }[] = [];
  const db = {
    withActor: async (_a: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        execute: async (query: { queryChunks?: unknown[] }) => {
          const chunks = query.queryChunks ?? [];
          const text = JSON.stringify(chunks);
          sent.push({
            text,
            values: chunks.filter((c) => typeof c === "string" || typeof c === "number"),
          });
          if (text.includes("core.driver_missions")) return { rows: [row(kind)] };
          if (text.includes("driver_mission_items")) return { rows: [] };
          if (text.includes("delivery_code_targets"))
            return { rows: targets.map((id) => ({ id })) };
          if (text.includes("make_delivery_codes")) return { rows: stored.map((id) => ({ id })) };
          return { rows: [] };
        },
      }),
  } as unknown as Db;
  return { s: new DriverService({ db, keys, now: () => NOW } as never), sent };
}
const find = (sent: { text: string }[], what: string) => sent.filter((q) => q.text.includes(what));
const jsonParam = (q: { text: string }) =>
  (JSON.parse(q.text) as unknown[]).find(
    (c) => typeof c === "string" && (c.startsWith("[{") || c.startsWith('{"template"')),
  ) as string;

describe("LIV-07 R401 R402 the codes made at the acceptance of a delivery leg", () => {
  it("makes a distinct random 4-digit code, salt, HMAC and fingerprint per parcel, and queues one SMS row with the codes", async () => {
    const { s, sent } = service("delivery", PARCELS, PARCELS);
    await s.acceptMission(actor, MISSION);
    const made = JSON.parse(jsonParam(find(sent, "make_delivery_codes")[0]!)) as {
      parcel_id: string;
      code_hash: string;
      salt_hex: string;
      iterations: number;
      fingerprint: string;
    }[];
    expect(made.map((m) => m.parcel_id)).toEqual(PARCELS);
    expect(new Set(made.map((m) => m.salt_hex)).size).toBe(2);
    expect(new Set(made.map((m) => m.code_hash)).size).toBe(2);
    for (const m of made) {
      expect(m.salt_hex).toMatch(/^[0-9a-f]{32}$/);
      expect(m.iterations).toBe(PROVISIONAL.offlineIterations);
      expect(m.fingerprint).toMatch(/^[0-9a-f]{2}$/);
    }
    const outbox = find(sent, "core.outbox");
    expect(outbox).toHaveLength(1);
    const payload = JSON.parse(jsonParam(outbox[0]!));
    expect(payload.order_id).toBe(ORDER);
    expect(payload.codes).toHaveLength(2);
    // the HMAC and the fingerprint are those of the code in the SMS, per parcel
    for (const [i, c] of (payload.codes as { code: string }[]).entries()) {
      expect(c.code).toMatch(/^[0-9]{4}$/);
      expect(made[i]!.code_hash).toBe(keys.mac("delivery-code", `${PARCELS[i]}:${c.code}`));
      expect(
        await checkOfflineCode(
          c.code,
          made[i]!.fingerprint,
          Buffer.from(made[i]!.salt_hex, "hex"),
          PARCELS[i]!,
          made[i]!.iterations,
        ),
      ).toBe(true);
    }
  });

  it("makes nothing and queues nothing when no parcel needs a code (a replay of the accept)", async () => {
    const { s, sent } = service("delivery", [], []);
    await s.acceptMission(actor, MISSION);
    expect(find(sent, "make_delivery_codes")).toHaveLength(0);
    expect(find(sent, "core.outbox")).toHaveLength(0);
  });

  it("queues no SMS for a parcel the database did not store (it already had a code)", async () => {
    const { s, sent } = service("delivery", PARCELS, []);
    await s.acceptMission(actor, MISSION);
    expect(find(sent, "core.outbox")).toHaveLength(0);
  });

  it("a pickup acceptance asks for no code", async () => {
    const { s, sent } = service("pickup", [], []);
    await s.acceptMission(actor, MISSION);
    expect(find(sent, "delivery_code_targets")).toHaveLength(0);
  });
});
