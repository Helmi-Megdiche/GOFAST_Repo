import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../http/errors.ts";
import { toOrder } from "./orders.repo.ts";

// GH-140: the order carries the pickup window the sender chose (0011 orders_pickup_slot). Every order the API creates has it.

const OPTION = { option: "free" as const, fee_millimes: null };
const ID = "00000000-0000-4000-8000-000000000001";

const row = (over: Record<string, unknown> = {}) => ({
  id: ID,
  tracking_number: "FG-AAAA-0001",
  status: "received",
  service: "standard",
  payment_mode: "cashPickup",
  freight_payer: "sender",
  total_millimes: "10000",
  lines: [],
  created_at: new Date("2026-11-20T10:00:00Z"),
  sender_name: "Nom Secret Test",
  sender_phone: "+21620999999",
  pickup_slot_start: new Date("2026-11-21T08:00:00Z"),
  pickup_slot_end: new Date("2026-11-21T10:00:00Z"),
  ...over,
});

afterEach(() => vi.restoreAllMocks());

describe("GH-140: toOrder returns the pickup window", () => {
  it("as two UTC instants, from the two columns", () => {
    expect(toOrder(row(), [], new Map(), OPTION).pickup_slot).toEqual({
      start_at: "2026-11-21T08:00:00.000Z",
      end_at: "2026-11-21T10:00:00.000Z",
    });
  });

  it.each([
    ["both columns null", { pickup_slot_start: null, pickup_slot_end: null }],
    ["only the start null", { pickup_slot_start: null }],
    ["only the end null", { pickup_slot_end: null }],
  ])(
    "RV-28: a row with no window (%s, made before 0011) fails the read with 500 INTERNAL_ERROR, logs the order id only, and never invents a window",
    (_name, over) => {
      const logged = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
      let thrown: unknown;
      try {
        toOrder(row(over), [], new Map(), OPTION);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ApiError);
      expect((thrown as ApiError).code).toBe("INTERNAL_ERROR");
      expect((thrown as ApiError).status).toBe(500);
      expect(logged).toHaveBeenCalledTimes(1);
      const line = String(logged.mock.calls[0]![0]);
      expect(line).toContain(ID);
      expect(line, "no personal data in the log").not.toMatch(/Secret|\+216|FG-AAAA/);
    },
  );
});
