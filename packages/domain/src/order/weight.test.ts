import { describe, expect, it } from "vitest";
import {
  effectiveWeightG,
  exceedsWeightTolerance,
  formatKg,
  weightToleranceG,
  WEIGHABLE_PARCEL_STATES,
} from "./weight";

describe("R208 weight tolerance", () => {
  const rule = { flatG: 500, flatUpToG: 5000, percent: 10 };
  const other = { flatG: 1000, flatUpToG: 8000, percent: 20 };

  it("is the flat amount up to the limit given, the percentage above", () => {
    expect(weightToleranceG(1000, rule)).toBe(500);
    expect(weightToleranceG(5000, rule)).toBe(500);
    expect(weightToleranceG(5001, rule)).toBe(500); // 10 % of 5001 = 500.1, whole grams
    expect(weightToleranceG(6000, rule)).toBe(600);
    expect(weightToleranceG(20_000, rule)).toBe(2000);
    expect(Number.isInteger(weightToleranceG(7777, rule))).toBe(true);
    expect(weightToleranceG(8000, other)).toBe(1000);
    expect(weightToleranceG(10_000, other)).toBe(2000);
  });

  it("warns only strictly above declared + the order's tolerance", () => {
    expect(exceedsWeightTolerance(1500, 2000, 500)).toBe(false); // exactly at the limit
    expect(exceedsWeightTolerance(1500, 2001, 500)).toBe(true);
    expect(exceedsWeightTolerance(1500, 2500, 1000)).toBe(false);
    expect(exceedsWeightTolerance(1500, 2501, 1000)).toBe(true);
    expect(exceedsWeightTolerance(1500, 900, 500)).toBe(false); // lighter is never a warning
    expect(exceedsWeightTolerance(1500, null, 500)).toBe(false);
  });
});

describe("formatKg", () => {
  it("shows grams as kilograms in the locale's format, with Latin digits", () => {
    expect(formatKg(1500, "fr")).toBe("1,5");
    expect(formatKg(1500, "en")).toBe("1.5");
    expect(formatKg(2300, "ar")).toMatch(/^2[.,٫]3$/);
    expect(formatKg(500, "en")).toBe("0.5");
    expect(formatKg(1005, "en")).toBe("1.005");
    expect(formatKg(2000, "fr")).toBe("2");
  });
});

describe("WEIGHABLE_PARCEL_STATES (BO-08, R208)", () => {
  it("only a parcel GOFAST holds and has not delivered", () => {
    expect([...WEIGHABLE_PARCEL_STATES]).toEqual(["taken", "at_depot", "delivery_failed"]);
    expect(Object.isFrozen(WEIGHABLE_PARCEL_STATES)).toBe(true);
  });
});

describe("R208 RA9 reweighed price", () => {
  it("R208 RA9: takes the measured weight only above the tolerance", () => {
    expect(effectiveWeightG(3000, null, 500)).toBe(3000);
    expect(effectiveWeightG(3000, 3500, 500)).toBe(3000);
    expect(effectiveWeightG(3000, 3501, 500)).toBe(3501);
    expect(effectiveWeightG(3000, 3501, 1000)).toBe(3000);
    expect(effectiveWeightG(3000, 1000, 500)).toBe(3000);
  });
});
