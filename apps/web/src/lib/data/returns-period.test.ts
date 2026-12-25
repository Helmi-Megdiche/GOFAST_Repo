import { describe, expect, it } from "vitest";
import { readReturnsMonth, returnsPeriod } from "./returns-period";

/** 25 December 2026, 10:00 in Tunis. */
const NOW = new Date("2026-12-25T09:00:00Z");

describe("PRO-09 returnsPeriod", () => {
  it("PRO-09: by default the last 30 days in Tunis, today included", () => {
    expect(returnsPeriod(null, NOW)).toEqual({ from: "2026-11-26", to: "2026-12-25" });
  });

  it("PRO-09: today is the Tunis day, not the UTC day", () => {
    expect(returnsPeriod(null, new Date("2026-12-31T23:30:00Z"))).toEqual({
      from: "2026-12-03",
      to: "2027-01-01",
    });
  });

  it("PRO-09: a past month is whole, leap February included", () => {
    expect(returnsPeriod("2026-11", NOW)).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(returnsPeriod("2028-02", new Date("2028-05-05T10:00:00Z"))).toEqual({
      from: "2028-02-01",
      to: "2028-02-29",
    });
  });

  it("PRO-09: the current month ends today", () => {
    expect(returnsPeriod("2026-12", NOW)).toEqual({ from: "2026-12-01", to: "2026-12-25" });
  });
});

describe("PRO-09 readReturnsMonth", () => {
  it("PRO-09: keeps one of the last 24 months", () => {
    expect(readReturnsMonth("2026-12", NOW)).toBe("2026-12");
    expect(readReturnsMonth("2025-01", NOW)).toBe("2025-01");
  });

  it("PRO-09: anything else reads as the last 30 days", () => {
    for (const raw of [null, "", "2026-13", "2027-01", "2024-12", "2026-1", "abc", "2026-12-01"])
      expect(readReturnsMonth(raw, NOW)).toBeNull();
  });
});
