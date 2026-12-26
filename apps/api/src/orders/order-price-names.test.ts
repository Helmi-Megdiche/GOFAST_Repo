import { describe, expect, it } from "vitest";
import { toOrder } from "./orders.repo.ts";

// R204 R207 CMD-06: the surcharge names and the delivery window of an order as read. Fake data only.

const night = { code: "night", millimes: 700, ceiling_millimes: 700 };
const rain = { code: "rain", millimes: 1500, ceiling_millimes: 1500 };
const row = (over: Record<string, unknown> = {}) => ({
  id: "o1",
  service: "standard",
  lines: [{ kind: "surcharge", millimes: 2200 }],
  surcharges: [night, rain],
  created_at: "2026-12-20T09:00:00.000Z",
  pickup_slot_start: "2026-12-21T08:00:00.000Z",
  pickup_slot_end: "2026-12-21T10:00:00.000Z",
  delivery_slot_start: null,
  delivery_slot_end: null,
  ...over,
});
const read = (over: Record<string, unknown> = {}) =>
  toOrder(row(over), [], new Map(), { option: "free", fee_millimes: null });

describe("R207: the surcharges of an order by name", () => {
  it("R207: given when they add up to the surcharge line", () => {
    expect(read().surcharges).toEqual([night, rain]);
  });

  it.each([
    ["another amount", { lines: [{ kind: "surcharge", millimes: 2000 }] }],
    ["no surcharge line", { lines: [{ kind: "base", millimes: 2200 }] }],
    ["a line with no price", { lines: [{ kind: "surcharge", millimes: null }] }],
    ["no lines", { lines: null }],
    ["no names kept", { surcharges: [] }],
    ["nothing stored", { surcharges: null }],
  ])("R204 R207: none with %s", (_name, over) => {
    expect(read(over).surcharges).toEqual([]);
  });
});

describe("CMD-06: the delivery window of an order", () => {
  const window = {
    delivery_slot_start: "2026-12-22T13:00:00.000Z",
    delivery_slot_end: "2026-12-22T15:00:00.000Z",
  };

  it("CMD-06: the window the customer chose for a scheduled order", () => {
    expect(read({ service: "scheduled", ...window }).delivery_slot).toEqual({
      start_at: "2026-12-22T13:00:00.000Z",
      end_at: "2026-12-22T15:00:00.000Z",
    });
  });

  it("CMD-06: null for any other service, and for an order that has none", () => {
    for (const service of ["standard", "express"])
      expect(read({ service, ...window }).delivery_slot).toBeNull();
    expect(read({ service: "scheduled" }).delivery_slot).toBeNull();
  });
});
