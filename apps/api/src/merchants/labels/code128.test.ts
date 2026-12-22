import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { beforeAll, describe, expect, it } from "vitest";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import { code128, code128Values } from "./code128.ts";

// PRO-06: the barcode of a parcel label.
const sum = (widths: number[]) => widths.reduce((a, b) => a + b, 0);

/** The bars as a bitmap with quiet zones, `scale` pixels per module: what a camera would see. */
function bitmap(widths: number[], scale = 3, quiet = 10) {
  const width = (sum(widths) + 2 * quiet) * scale;
  const height = 60;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  let x = quiet * scale;
  widths.forEach((w, i) => {
    for (let px = x; i % 2 === 0 && px < x + w * scale; px++)
      for (let y = 0; y < height; y++) data.fill(0, (y * width + px) * 4, (y * width + px) * 4 + 3);
    x += w * scale;
  });
  return { data, width, height, colorSpace: "srgb" as const };
}

describe("PRO-06: Code 128, set B", () => {
  beforeAll(async () => {
    const path = createRequire(import.meta.url).resolve("zxing-wasm/reader/zxing_reader.wasm");
    const binary = await readFile(path);
    await prepareZXingModule({
      overrides: { wasmBinary: new Uint8Array(binary).buffer },
      fireImmediately: true,
    });
  });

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

  it("PRO-06: a scanner reads back every character of the set", async () => {
    const all = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join("");
    const texts = ["FG-7K4M-2QXP-1", "FG-0000-0000-50"];
    // The whole table, in slices a label could carry.
    for (let i = 0; i < all.length; i += 16) texts.push(`x${all.slice(i, i + 16)}x`);
    for (const text of texts) {
      const [read] = await readBarcodes(bitmap(code128(text)), { formats: ["Code128"] });
      expect(read?.text).toBe(text);
    }
  });
});
