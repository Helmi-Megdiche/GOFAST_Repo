import { describe, expect, it } from "vitest";
import { toOrder } from "./orders.repo.ts";

// GH-140: the order carries the pickup window the sender chose (0011 orders_pickup_slot). Every order the API creates has it.

const OPTION = { option: "free" as const, fee_millimes: null };

const row = (over: Record<string, unknown> = {}) => ({
  id: "00000000-0000-4000-8000-000000000001",
  tracking_number: "FG-AAAA-0001",
  status: "received",
  service: "standard",
  payment_mode: "cashPickup",
  freight_payer: "sender",
  total_millimes: "10000",
  lines: [],
  created_at: new Date("2026-11-20T10:00:00Z"),
  pickup_slot_start: new Date("2026-11-21T08:00:00Z"),
  pickup_slot_end: new Date("2026-11-21T10:00:00Z"),
  ...over,
});

describe("GH-140: toOrder returns the pickup window", () => {
  it("as two UTC instants, from the two columns", () => {
    expect(toOrder(row(), [], new Map(), OPTION).pickup_slot).toEqual({
      start_at: "2026-11-21T08:00:00.000Z",
      end_at: "2026-11-21T10:00:00.000Z",
    });
  });

  it("a row with no window (made before 0011, no quote) is an error, never a window of 1970", () => {
    expect(() =>
      toOrder(row({ pickup_slot_start: null, pickup_slot_end: null }), [], new Map(), OPTION),
    ).toThrow(/pickup window/);
  });
});
