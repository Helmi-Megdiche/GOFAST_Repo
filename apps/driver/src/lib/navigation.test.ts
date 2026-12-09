import { describe, expect, it } from "vitest";
import { googleMapsUrl, wazeUrl } from "./navigation";

const TUNIS = { latitude: 36.8008, longitude: 10.18 };

describe("navigation links (LIV-04)", () => {
  it("Google Maps: exact URL, coordinates only", () => {
    expect(googleMapsUrl(TUNIS)).toBe(
      "https://www.google.com/maps/dir/?api=1&destination=36.8008,10.18",
    );
  });

  it("Waze: exact URL, coordinates only", () => {
    expect(wazeUrl(TUNIS)).toBe("https://waze.com/ul?ll=36.8008,10.18&navigate=yes");
  });

  it("keeps negative and zero coordinates", () => {
    expect(googleMapsUrl({ latitude: -33.5, longitude: 0 })).toContain("destination=-33.5,0");
    expect(wazeUrl({ latitude: 0, longitude: -70.25 })).toContain("ll=0,-70.25&");
  });

  it.each([
    ["no latitude", { latitude: null, longitude: 10 }],
    ["no longitude", { latitude: 36, longitude: null }],
    ["no coordinates", { latitude: null, longitude: null }],
    ["NaN", { latitude: Number.NaN, longitude: 10 }],
    ["infinite", { latitude: 36, longitude: Number.POSITIVE_INFINITY }],
    ["latitude above 90", { latitude: 90.0001, longitude: 10 }],
    ["longitude below -180", { latitude: 36, longitude: -180.5 }],
  ])("gives no link for %s", (_name, point) => {
    expect(googleMapsUrl(point)).toBeNull();
    expect(wazeUrl(point)).toBeNull();
  });

  it("a URL carries nothing but the coordinates (no name, no address text)", () => {
    for (const url of [googleMapsUrl(TUNIS), wazeUrl(TUNIS)]) {
      const { search } = new URL(url ?? "");
      const values = [...new URLSearchParams(search).values()];
      expect(values.every((v) => /^(1|yes|-?[\d.]+,-?[\d.]+)$/.test(v))).toBe(true);
    }
  });
});
