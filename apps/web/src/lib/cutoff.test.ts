import { describe, expect, it } from "vitest";
import { cutoffText } from "./cutoff";

describe("FE-02 the cut-off time of an offer", () => {
  it("is written the way each language writes a time", () => {
    expect(cutoffText("14:00", "fr")).toBe("14\u00a0h\u00a000");
    expect(cutoffText("09:05", "en")).toBe("09:05");
    expect(cutoffText("23:59", "ar")).toBe("23:59");
  });
});
