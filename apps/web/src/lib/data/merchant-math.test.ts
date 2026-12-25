import { describe, expect, it } from "vitest";
import {
  chartScale,
  dayInstant,
  deliveryRate,
  reasonShares,
  usedPercent,
  returnRate,
  returnShares,
} from "./merchant-math";

describe("P01 and PRO-05 sums", () => {
  it("PRO-04: the delivery rate is delivered over delivered plus returned, or nothing", () => {
    expect(deliveryRate({ delivered: 440, returned: 60 })).toBe(88);
    expect(deliveryRate({ delivered: 2, returned: 1 })).toBe(67);
    expect(deliveryRate({ delivered: 0, returned: 3 })).toBe(0);
    expect(deliveryRate({ delivered: 0, returned: 0 })).toBeNull();
  });

  it("PRO-04: each return reason is a share of the reasons given", () => {
    expect(reasonShares([{ count: 2 }, { count: 1 }]).map((s) => s.percent)).toEqual([67, 33]);
    expect(reasonShares([])).toEqual([]);
  });

  it("PRO-04: the chart scale is round, holds the best day and names the first one", () => {
    expect(chartScale([3, 58, 58])).toEqual({ top: 60, best: 1 });
    expect(chartScale([1])).toEqual({ top: 2, best: 0 });
    expect(chartScale([0, 0])).toEqual({ top: 2, best: null });
    for (const max of [1, 2, 5, 7, 13, 99, 101, 999]) {
      const { top } = chartScale([max]);
      expect(top).toBeGreaterThanOrEqual(max);
      expect(top % 2).toBe(0);
    }
  });

  it("PRO-05 R211: the used share of the limit stays between 0 and 100", () => {
    expect(usedPercent(123_400, 500_000)).toBe(25);
    expect(usedPercent(600_000, 500_000)).toBe(100);
    expect(usedPercent(1, 0)).toBe(100);
    expect(usedPercent(0, 0)).toBe(0);
    expect(usedPercent(10, null)).toBeNull();
  });

  it("PRO-04: an API day or month stays itself in Tunis", () => {
    expect(dayInstant("2026-11-10")).toBe("2026-11-10T12:00:00Z");
    expect(dayInstant("2026-10")).toBe("2026-10-15T12:00:00Z");
  });
});

describe("PRO-09 returns", () => {
  it("PRO-09: the return rate is returned over delivered and returned, null with nothing", () => {
    expect(returnRate({ delivered: 9, returned: 3 })).toBe(25);
    expect(returnRate({ delivered: 2, returned: 1 })).toBe(33);
    expect(returnRate({ delivered: 5, returned: 0 })).toBe(0);
    expect(returnRate({ delivered: 0, returned: 0 })).toBeNull();
  });

  it("PRO-09: a reason is a share of all returns, those without a reason have their own row", () => {
    expect(returnShares([{ count: 5 }, { count: 3 }], 2, 10)).toEqual([
      { reason: { count: 5 }, count: 5, percent: 50 },
      { reason: { count: 3 }, count: 3, percent: 30 },
      { reason: null, count: 2, percent: 20 },
    ]);
    expect(returnShares([{ count: 4 }], 0, 4)).toHaveLength(1);
    expect(returnShares([], 0, 0)).toEqual([]);
  });
});
