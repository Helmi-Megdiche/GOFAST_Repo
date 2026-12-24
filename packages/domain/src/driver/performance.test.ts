import { describe, expect, it } from "vitest";
import { floorPercent, floorStarsAverage } from "./performance";

describe("LIV-11 driver figures", () => {
  it("LIV-11 rounds a percentage down and has none without a total", () => {
    expect(floorPercent(996, 1000)).toBe(99);
    expect(floorPercent(2, 3)).toBe(66);
    expect(floorPercent(0, 5)).toBe(0);
    expect(floorPercent(0, 0)).toBeNull();
  });

  it("LIV-11 rounds the average note down to one decimal", () => {
    expect(floorStarsAverage(24, 5)).toBe(4.8);
    expect(floorStarsAverage(499, 100)).toBe(4.9);
    expect(floorStarsAverage(14, 3)).toBe(4.6);
    expect(floorStarsAverage(0, 0)).toBeNull();
  });
});
