import { describe, expect, it } from "vitest";
import { currentMonthPeriod, periodFault } from "./period";

describe("BO-17 T31 the period of a report, days in Africa/Tunis, both included", () => {
  it("BO-17 names the field at fault", () => {
    expect(periodFault("", "2026-03-01")).toEqual({ field: "from", problem: "badDate" });
    expect(periodFault("2026-03-01", "2026-02-30")).toEqual({ field: "to", problem: "badDate" });
    expect(periodFault("2026-12-02", "2026-12-01")).toEqual({ field: "to", problem: "order" });
    expect(periodFault("2026-01-01", "2027-01-02")).toEqual({ field: "to", problem: "tooLong" });
    expect(periodFault("2026-01-01", "2027-01-01")).toBeNull(); // 366
  });
  it("BO-17 the default is the 1st of the month to today", () => {
    expect(currentMonthPeriod("2026-12-22")).toEqual({ from: "2026-12-01", to: "2026-12-22" });
  });
});
