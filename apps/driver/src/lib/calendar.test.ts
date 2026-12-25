import { describe, expect, it } from "vitest";
import {
  addDays,
  formatDay,
  formatMonth,
  formatOneDecimal,
  formatPercentText,
  formatTimeOfDay,
  isDay,
  isMonth,
  monthsBetween,
  tunisDay,
  weekday,
} from "./calendar";

describe("LIV-11 calendar days", () => {
  it("LIV-11 takes the Tunis day of an instant, not the UTC one", () => {
    expect(tunisDay(Date.parse("2026-11-02T23:30:00Z"))).toBe("2026-11-03");
    expect(tunisDay(Date.parse("2026-11-02T22:30:00Z"))).toBe("2026-11-02");
  });

  it("LIV-11 counts days, weekdays and months", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(weekday("2026-11-02")).toBe(1);
    expect(weekday("2026-11-08")).toBe(7);
    expect(monthsBetween("2025-12", "2026-02")).toEqual(["2026-02", "2026-01", "2025-12"]);
    expect(monthsBetween("2026-02", "2026-02")).toEqual(["2026-02"]);
  });

  it("LIV-11 refuses a day or a month that does not exist", () => {
    expect(isDay("2026-02-28")).toBe(true);
    for (const bad of ["2026-02-30", "2026-13-01", "2026-1-1", "hier", ""])
      expect(isDay(bad)).toBe(false);
    expect(isMonth("2026-11")).toBe(true);
    expect(isMonth("2026-13")).toBe(false);
    expect(isMonth("1999-12")).toBe(false);
  });

  it("LIV-11 formats a calendar day, a month, a time, a percentage and a note", () => {
    expect(formatDay("2026-11-02", "fr")).toBe("Lundi 2 nov.");
    expect(formatDay("2026-12-01", "fr")).toBe("Mardi 1er déc.");
    expect(formatMonth("2026-11", "fr")).toBe("Novembre 2026");
    expect(formatMonth("2026-11", "fr", "short")).toBe("Nov. 2026");
    expect(formatDay("2026-11-02", "ar")).toMatch(/2/);
    expect(formatDay("2026-11-02", "ar")).not.toMatch(/[٠-٩]/);
    expect(formatTimeOfDay("09:00", "fr")).toBe("09\u00a0h\u00a000");
    expect(formatTimeOfDay("13:30", "en")).toBe("13:30");
    expect(formatPercentText(96, "fr").replace(/\s/g, " ")).toBe("96 %");
    expect(formatOneDecimal(4.8, "fr")).toBe("4,8");
    expect(formatOneDecimal(5, "en")).toBe("5.0");
  });
});
