import { describe, expect, it } from "vitest";
import { ZONE_LOW_PERCENT, zoneLoadState } from "./zones";

describe("GES-09 zoneLoadState", () => {
  it("is none without a capacity, whatever the stops", () => {
    expect(zoneLoadState(0, null)).toBe("none");
    expect(zoneLoadState(500, null)).toBe("none");
  });

  it("is low from 80 % and full from 100 % of the capacity", () => {
    expect(ZONE_LOW_PERCENT).toBe(80);
    const states = [0, 79, 80, 99, 100, 101].map((stops) => zoneLoadState(stops, 100));
    expect(states).toEqual(["ok", "ok", "low", "low", "full", "full"]);
  });

  it("does not round a share up to the threshold", () => {
    expect(zoneLoadState(5, 7)).toBe("ok");
    expect(zoneLoadState(6, 7)).toBe("low");
    expect(zoneLoadState(1, 1)).toBe("full");
  });
});
