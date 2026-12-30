import { describe, expect, it } from "vitest";
import { formatPhone, normalizePhone } from "./phone";

describe("normalizePhone", () => {
  it("R102: refuses 8 digits that start with 0 or 1, in every way of typing them", () => {
    for (const typed of ["00000000", "10 000 000", "+216 00 000 000", "0021612345678", "٠٠٠٠٠٠٠٠"])
      expect(normalizePhone(typed), typed).toBeNull();
  });

  it("keeps every other first digit", () => {
    for (const first of ["2", "3", "4", "5", "6", "7", "8", "9"])
      expect(normalizePhone(`${first}0 000 000`)).toBe(`+216${first}0000000`);
  });
});

describe("formatPhone", () => {
  it("writes a Tunisian number as +216 XX XXX XXX, whatever the input format", () => {
    expect(formatPhone("+21650000000")).toBe("+216 50 000 000");
    expect(formatPhone("0021698000001")).toBe("+216 98 000 001");
    expect(formatPhone("50 000 000")).toBe("+216 50 000 000");
  });

  it("returns an empty text for something that is not a number", () => {
    expect(formatPhone("12")).toBe("");
  });
});
