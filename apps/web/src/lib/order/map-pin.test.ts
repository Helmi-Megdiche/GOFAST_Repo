import { describe, expect, it } from "vitest";
import { isMapPin, roundPin, samePin, TUNISIA_BOUNDS } from "./map-pin";

// CMD-02 (GH-163): x is the longitude, y the latitude.
describe("map pins", () => {
  it("knows a pin of Tunisia from a mock pin or a swapped one", () => {
    expect(isMapPin({ x: 10.181, y: 36.7985 })).toBe(true);
    expect(isMapPin({ x: 0.4, y: 0.6 })).toBe(false);
    expect(isMapPin({ x: 36.7985, y: 10.181 })).toBe(false);
    expect(isMapPin({ x: TUNISIA_BOUNDS.minLng, y: TUNISIA_BOUNDS.maxLat })).toBe(true);
    expect(isMapPin(null)).toBe(false);
  });

  it("rounds to 6 decimals", () => {
    expect(roundPin({ x: 10.18123449, y: 36.79851251 })).toEqual({ x: 10.181234, y: 36.798513 });
  });

  it("compares two pins, or their absence", () => {
    const pin = { x: 10.1, y: 36.1 };
    expect(samePin(pin, { ...pin })).toBe(true);
    expect(samePin(null, undefined)).toBe(true);
    expect(samePin(pin, null)).toBe(false);
    expect(samePin(pin, { x: 10.1, y: 36.2 })).toBe(false);
  });
});
