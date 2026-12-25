import { readFileSync } from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";

const res = path.resolve(import.meta.dirname, "../android/app/src/main/res");

/** An 8-bit RGBA PNG that is not interlaced, which is how the splash icon is saved. */
function readPng(file: string) {
  const data = readFileSync(file);
  const parts: Buffer[] = [];
  let width = 0;
  let height = 0;
  for (let at = 8; at < data.length; at += data.readUInt32BE(at) + 12) {
    const type = data.toString("latin1", at + 4, at + 8);
    const body = data.subarray(at + 8, at + 8 + data.readUInt32BE(at));
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      expect([body[8], body[9], body[12]]).toEqual([8, 6, 0]);
    }
    if (type === "IDAT") parts.push(body);
  }
  const raw = inflateSync(Buffer.concat(parts));
  const row = width * 4;
  const out = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (row + 1)];
    for (let x = 0; x < row; x++) {
      const left = x >= 4 ? out[y * row + x - 4]! : 0;
      const up = y > 0 ? out[(y - 1) * row + x]! : 0;
      const corner = x >= 4 && y > 0 ? out[(y - 1) * row + x - 4]! : 0;
      const base = left + up - corner;
      const [a, b, c] = [left, up, corner].map((n) => Math.abs(base - n)) as [
        number,
        number,
        number,
      ];
      const paeth = a <= b && a <= c ? left : b <= c ? up : corner;
      const added = [0, left, up, (left + up) >> 1, paeth][filter!]!;
      out[y * row + x] = (raw[y * (row + 1) + 1 + x]! + added) & 255;
    }
  }
  const pixel = (x: number, y: number) => [...out.subarray(y * row + x * 4, y * row + x * 4 + 4)];
  return { width, height, pixel };
}

describe("APP-01 AC01 Android splash icon", () => {
  it("APP-01 leaves the circle to the picture, not to the system", () => {
    const styles = readFileSync(path.join(res, "values/styles.xml"), "utf8");
    expect(styles).not.toContain('name="windowSplashScreenIconBackgroundColor"');
  });

  it("APP-01 is a white circle of 560 px on a clear canvas of 288 dp", () => {
    const icon = readPng(path.join(res, "drawable-xxhdpi/splash_icon.png"));
    expect([icon.width, icon.height]).toEqual([864, 864]);
    for (const [x, y] of [
      [0, 0],
      [863, 0],
      [0, 863],
      [863, 863],
    ] as const)
      expect(icon.pixel(x, y)[3]).toBe(0);
    // Centre 432, radius 280: just outside is clear, just inside is white.
    for (let angle = 0; angle < 360; angle += 15) {
      const at = (radius: number) =>
        icon.pixel(
          Math.floor(432 + radius * Math.cos((angle * Math.PI) / 180)),
          Math.floor(432 + radius * Math.sin((angle * Math.PI) / 180)),
        );
      expect(at(283)[3], `outside at ${angle}`).toBe(0);
      expect(at(277), `edge at ${angle}`).toEqual([255, 255, 255, 255]);
    }
  });
});
