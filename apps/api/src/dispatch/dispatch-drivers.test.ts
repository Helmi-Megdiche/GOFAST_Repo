import { describe, expect, it } from "vitest";
import type { Db } from "../db/index.ts";
import { DispatchReads } from "./dispatch-reads.ts";

// BO-06: the order of the driver list of one order. The rows come ranked from `core.dispatch_drivers`.
const row = (name: string, eligible: boolean, onDuty: boolean) => ({
  driver_id: name,
  name,
  phone: "+21620000000",
  on_duty: onDuty,
  last_seen_at: null,
  device_platform: null,
  active_missions: 0,
  vehicle_kind: null,
  position_at: null,
  cash: null,
  eligible,
  reasons: [],
  distance_m: null,
  distance_precision: null,
});

describe("BO-06: the drivers of an order", () => {
  it("assignable first, then on duty, then off duty; inside each group as ranked", async () => {
    const rows = [
      row("a", true, true),
      row("b", false, false),
      row("c", false, true),
      row("d", false, false),
      row("e", false, true),
    ];
    const db = { withActor: async () => ({ rows }) } as unknown as Db;
    const out = await new DispatchReads(db).drivers(
      { userId: "u", accountId: "u", role: "agent" },
      "o",
    );
    expect(out.items.map((d) => d.name)).toEqual(["a", "c", "e", "b", "d"]);
  });
});
