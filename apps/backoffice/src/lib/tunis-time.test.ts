import { describe, expect, it } from "vitest";
import {
  addMonths,
  monthBounds,
  openBefore,
  monthChoices,
  parseMonth,
  splitMinutes,
  tunisDay,
  tunisToUtc,
} from "./tunis-time";

// GES-06 (screen A26): the clock of Africa/Tunis, one hour ahead of UTC all year.

describe("GES-06 a day and a time of Tunis as a UTC instant", () => {
  it("takes one hour off, across midnight and a year", () => {
    expect(tunisToUtc("2026-12-24", "08:30")).toBe("2026-12-24T07:30:00Z");
    expect(tunisToUtc("2026-07-01", "00:15")).toBe("2026-06-30T23:15:00Z");
    expect(tunisToUtc("2027-01-01", "00:00")).toBe("2026-12-31T23:00:00Z");
  });
  it("refuses what is not a day or a time", () => {
    for (const [day, time] of [
      ["", "08:00"],
      ["2026-02-30", "08:00"],
      ["2026-12-24", ""],
      ["2026-12-24", "24:00"],
      ["2026-12-24", "8:00"],
    ])
      expect(tunisToUtc(day!, time!), `${day} ${time}`).toBeNull();
  });
  it("gives the Tunis day of an instant", () => {
    expect(tunisDay("2026-12-23T23:30:00Z")).toBe("2026-12-24");
  });
});

describe("GES-06 hours", () => {
  it("are whole hours and two-digit minutes", () => {
    expect(splitMinutes(9150)).toEqual({ hours: "152", minutes: "30" });
    expect(splitMinutes(5)).toEqual({ hours: "0", minutes: "05" });
  });
});

describe("GES-06 months", () => {
  it("has its first and last days, leap years included", () => {
    expect(monthBounds("2026-12")).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    expect(monthBounds("2028-02")).toEqual({ from: "2028-02-01", to: "2028-02-29" });
    expect(addMonths("2026-01", -1)).toBe("2025-12");
  });
  it("is the current Tunis month unless the address names a past one", () => {
    const today = "2026-12-24";
    expect(parseMonth(null, today)).toBe("2026-12");
    expect(parseMonth("2026-11", today)).toBe("2026-11");
    for (const bad of ["2027-01", "2026-13", "nov", "1999-01"])
      expect(parseMonth(bad, today), bad).toBe("2026-12");
  });
  it("offers the last months newest first, and an older chosen one", () => {
    expect(monthChoices("2026-12", "2026-12-24", 3)).toEqual(["2026-12", "2026-11", "2026-10"]);
    expect(monthChoices("2020-01", "2026-12-24", 2)).toEqual(["2026-12", "2026-11", "2020-01"]);
  });
});

describe("GES-06 openBefore", () => {
  it("GES-06: the 365 days that end the day before the month", () => {
    expect(openBefore("2026-12")).toEqual({ from: "2025-12-01", to: "2026-11-30" });
    // across 29 February 2028
    expect(openBefore("2028-03")).toEqual({ from: "2027-03-02", to: "2028-02-29" });
  });
});
