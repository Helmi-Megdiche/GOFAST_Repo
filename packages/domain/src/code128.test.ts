import { describe, expect, it } from "vitest";
import { code128, code128Values } from "./code128";

const sum = (widths: number[]) => widths.reduce((a, b) => a + b, 0);

// The scanner test (every character read back by zxing) is apps/api/src/merchants/labels/code128.test.ts.
describe("PRO-06: Code 128, set B", () => {
  it("PRO-06: start B, the values of the characters, the checksum and the stop", () => {
    // The published example "PJJ123C": its values, with start B (104) the weighted sum is 879, 879 mod 103 = 55.
    expect(code128Values("PJJ123C")).toEqual([104, 48, 42, 42, 17, 18, 19, 35, 55, 106]);
  });

  it("PRO-06: 11 modules per symbol and 13 for the stop, bars and spaces in turn", () => {
    const widths = code128("FG-7K4M-2QXP-1");
    expect(sum(widths)).toBe((14 + 2) * 11 + 13);
    expect(widths).toHaveLength((14 + 2) * 6 + 7);
    expect(widths.every((w) => w >= 1 && w <= 4)).toBe(true);
  });

  it("PRO-06: a character outside set B is refused", () => {
    for (const text of ["é", "a\tb", "المرسل", ""]) expect(() => code128(text)).toThrow(RangeError);
  });
});
