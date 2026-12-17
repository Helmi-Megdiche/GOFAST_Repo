import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PHOTO_ACCEPT, fitWithin, isPhotoType, preparePhoto } from "./photo";

describe("R502 photo preparation", () => {
  it("R502 LIV-07 #321 the three photo inputs open the camera", () => {
    expect(PHOTO_ACCEPT).toBe("image/*");
    for (const name of ["pickup-failed", "delivery-photo", "delivery-failed"]) {
      const source = readFileSync(join(import.meta.dirname, `../screens/${name}.tsx`), "utf8");
      expect(source, name).toContain("accept={PHOTO_ACCEPT}");
      expect(source, name).toContain('capture="environment"');
      expect(source, name).not.toContain('accept="image/jpeg');
    }
  });
  it("R502 shrinks the longest side to 1600 and keeps the shape", () => {
    expect(fitWithin(4000, 3000)).toEqual({ width: 1600, height: 1200 });
    expect(fitWithin(3000, 4000)).toEqual({ width: 1200, height: 1600 });
  });
  it("R502 never enlarges a small photo, never makes a side 0", () => {
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
    expect(fitWithin(20_000, 3)).toEqual({ width: 1600, height: 1 });
  });
  it("R502 takes jpeg and png only", async () => {
    expect(isPhotoType("image/jpeg")).toBe(true);
    expect(isPhotoType("image/png")).toBe(true);
    expect(isPhotoType("image/gif")).toBe(false);
    expect(
      await preparePhoto(new File([new Uint8Array(4)], "a.gif", { type: "image/gif" })),
    ).toBeNull();
  });
  it("R502 an unreadable image gives null, never a throw", async () => {
    expect(
      await preparePhoto(new File([new Uint8Array(4)], "a.png", { type: "image/png" })),
    ).toBeNull();
  });
});
