import { describe, expect, it } from "vitest";
import { overWeightG } from "./parcel-limit";

const catalog = {
  parcelTypes: [
    { code: "small" as const, maxWeightG: 5_000, maxSideCm: null },
    { code: "large" as const, maxWeightG: null, maxSideCm: 80 },
  ],
};

describe("FE-03 the weight limit of a parcel type", () => {
  it("answers the limit only when the typed weight is above it", () => {
    expect(overWeightG(catalog, "small", "5,1")).toBe(5_000);
    expect(overWeightG(catalog, "small", "5")).toBeNull();
    expect(overWeightG(catalog, "small", "abc")).toBeNull();
  });

  it("refuses nothing without a limit, a type or a catalog", () => {
    expect(overWeightG(catalog, "large", "500")).toBeNull();
    expect(overWeightG(catalog, "medium", "500")).toBeNull();
    expect(overWeightG(catalog, null, "500")).toBeNull();
    expect(overWeightG(null, "small", "500")).toBeNull();
  });
});
