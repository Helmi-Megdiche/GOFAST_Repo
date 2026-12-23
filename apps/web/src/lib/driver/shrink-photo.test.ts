import { describe, expect, it } from "vitest";
import {
  isHeic,
  jpegName,
  keepShrunk,
  needsShrink,
  SHRINK_OVER_BYTES,
  targetSize,
} from "./shrink-photo";

const info = (type: string, size: number, name = "p.jpg") => ({ type, size, name });

describe("shrink a phone photo (FE-05)", () => {
  it("takes a jpeg, png or webp over 2 MB, and any HEIC", () => {
    for (const type of ["image/jpeg", "image/png", "image/webp"]) {
      expect(needsShrink(info(type, SHRINK_OVER_BYTES)), type).toBe(false);
      expect(needsShrink(info(type, SHRINK_OVER_BYTES + 1)), type).toBe(true);
    }
    expect(needsShrink(info("image/heic", 10))).toBe(true);
    expect(needsShrink(info("image/heif", 10))).toBe(true);
    // some browsers give a HEIC no type
    expect(needsShrink(info("", 10, "IMG_1.HEIC"))).toBe(true);
    expect(isHeic(info("", 10, "a.pdf"))).toBe(false);
  });
  it("leaves a PDF and other files alone", () => {
    expect(needsShrink(info("application/pdf", 9_000_000))).toBe(false);
    expect(needsShrink(info("image/gif", 9_000_000))).toBe(false);
  });
  it("fits the long edge in 2560 px and never enlarges", () => {
    expect(targetSize(4000, 3000)).toEqual({ width: 2560, height: 1920 });
    expect(targetSize(3000, 4000)).toEqual({ width: 1920, height: 2560 });
    expect(targetSize(800, 600)).toEqual({ width: 800, height: 600 });
    expect(targetSize(10000, 1)).toEqual({ width: 2560, height: 1 });
  });
  it("keeps the result only when smaller, always for HEIC", () => {
    expect(keepShrunk(info("image/jpeg", 100), 99)).toBe(true);
    expect(keepShrunk(info("image/jpeg", 100), 100)).toBe(false);
    expect(keepShrunk(info("image/heic", 100), 500)).toBe(true);
  });
  it("names the result .jpg", () => {
    expect(jpegName("IMG_1.HEIC")).toBe("IMG_1.jpg");
    expect(jpegName("scan.v2.png")).toBe("scan.v2.jpg");
    expect(jpegName("photo")).toBe("photo.jpg");
  });
});
