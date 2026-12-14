import { describe, expect, it } from "vitest";
import { canReschedule, incidentTab, rescheduleWindow } from "./incidents";

// 26c-5 BO-08 BO-09 DR09 DR10: the pure parts of A09, failed pickups.

describe("incidentTab", () => {
  it.each([[null], ["pickups"], ["deliveries"], ["x"], [""]])(
    "%s opens the failed pickups (the failed deliveries tab is not built yet)",
    (value) => {
      expect(incidentTab(new URLSearchParams(value === null ? "" : `tab=${value}`))).toBe(
        "pickups",
      );
    },
  );
});

describe("canReschedule (DR10)", () => {
  it.each([
    ["operations", true],
    ["agent", true],
    ["logistics", true],
    ["admin", true],
    ["customer_service", false],
    ["management", false],
    ["accountant", false],
    ["cashier", false],
  ] as const)("%s: %s on a pickup_failed order", (role, expected) => {
    expect(canReschedule(role, "pickup_failed")).toBe(expected);
  });
  it("is false for any other state", () => {
    expect(canReschedule("operations", "confirmed")).toBe(false);
  });
});

describe("rescheduleWindow", () => {
  it("turns Tunis wall-clock times into UTC instants (UTC+1)", () => {
    expect(rescheduleWindow("2026-12-15", "09:00", "11:30")).toEqual({
      start_at: "2026-12-15T08:00:00.000Z",
      end_at: "2026-12-15T10:30:00.000Z",
    });
  });
  it("does not judge the order of the times: the server does", () => {
    expect(rescheduleWindow("2026-12-15", "11:00", "09:00")).toEqual({
      start_at: "2026-12-15T10:00:00.000Z",
      end_at: "2026-12-15T08:00:00.000Z",
    });
  });
  it.each([
    ["", "09:00", "10:00"],
    ["2026-12-15", "", "10:00"],
    ["2026-12-15", "09:00", ""],
    ["15/12/2026", "09:00", "10:00"],
    ["2026-13-45", "09:00", "10:00"],
    ["2026-12-15", "25:00", "10:00"],
  ])("%j %j %j is incomplete: nothing is sent", (d, s, e) => {
    expect(rescheduleWindow(d, s, e)).toBeNull();
  });
});
