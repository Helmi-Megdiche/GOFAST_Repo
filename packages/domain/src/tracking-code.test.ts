import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isValidTrackingCode,
  normalizeTrackingCode,
  randomTrackingCode,
  TRACKING_ALPHABET,
  type RandomBytes,
} from "./tracking-code";

describe("tracking code validator", () => {
  it("trims and uppercases", () => {
    expect(normalizeTrackingCode("  fg-7k4m-2qxp ")).toBe("FG-7K4M-2QXP");
  });

  it("accepts FG-XXXX-XXXX with A-Z and 0-9", () => {
    expect(isValidTrackingCode("FG-7K4M-2QXP")).toBe(true);
    expect(isValidTrackingCode(" fg-7k4m-2qxp ")).toBe(true);
    expect(isValidTrackingCode("FG-0000-9999")).toBe(true);
  });

  it("refuses anything else", () => {
    for (const bad of [
      "",
      "FG-",
      "FG-7K4M",
      "FG-7K4M-2QX",
      "FG-7K4M-2QXPP",
      "XX-7K4M-2QXP",
      "FG7K4M2QXP",
      "FG-7K4M-2Q_P",
    ]) {
      expect(isValidTrackingCode(bad), bad).toBe(false);
    }
  });
});

describe("randomTrackingCode (R203)", () => {
  it("has the FG-XXXX-XXXX shape and uses only the shared alphabet", () => {
    for (let i = 0; i < 200; i += 1) {
      const code = randomTrackingCode();
      expect(isValidTrackingCode(code)).toBe(true);
      for (const char of code.replace(/^FG-|-/g, "")) expect(TRACKING_ALPHABET).toContain(char);
    }
  });

  it("throws away bytes 252 to 255 instead of folding them onto A to D", () => {
    // 252..255 would give A..D with a plain modulo. They must be skipped.
    const bytes = [252, 253, 254, 255, 0, 1, 2, 3, 4, 5, 6, 7, 35, 36, 71, 251];
    const code = randomTrackingCode((size) => Uint8Array.from(bytes.slice(0, size)));
    expect(code).toBe("FG-ABCD-EFGH");
    const late = randomTrackingCode((size) =>
      Uint8Array.from(
        [255, 255, 255, 255, 255, 255, 255, 255, 35, 36, 71, 251, 0, 0, 0, 0].slice(0, size),
      ),
    );
    expect(late).toBe("FG-9A99-AAAA");
  });
});

/**
 * T09 at a large volume. The bytes come from a fixed seed (splitmix32), so the run is the same every time: with true randomness,
 * a million draws out of 36^8 (2.8 million million) hold one repeat in about 16 % of the runs, which is no fault. A repeat that does come
 * up in production is drawn again by the API (`orders.api.int.test.ts` "R203: a tracking number already used is drawn again...").
 */
function seededBytes(seed: number): RandomBytes {
  let state = seed >>> 0;
  return (size) => {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      state = (state + 0x9e3779b9) >>> 0;
      let z = state;
      z = Math.imul(z ^ (z >>> 16), 0x21f0aaad);
      z = Math.imul(z ^ (z >>> 15), 0x735a2d97);
      out[i] = (z ^ (z >>> 15)) & 0xff;
    }
    return out;
  };
}

/** Chi-square of counts against an even spread. */
const chiSquare = (counts: number[], total: number) => {
  const even = total / counts.length;
  return counts.reduce((sum, n) => sum + (n - even) ** 2 / even, 0);
};

describe("T09 R203 a very large number of tracking codes", () => {
  afterEach(() => vi.restoreAllMocks());

  it("T09: a million codes hold no duplicate, and every character is as likely as another at each of the 8 places", () => {
    const total = 1_000_000;
    const bytes = seededBytes(20261223);
    const seen = new Set<string>();
    const counts = Array.from({ length: 8 }, () => new Array<number>(36).fill(0));
    for (let i = 0; i < total; i += 1) {
      const code = randomTrackingCode(bytes);
      seen.add(code);
      const chars = code.slice(3, 7) + code.slice(8);
      for (let place = 0; place < 8; place += 1) {
        counts[place]![TRACKING_ALPHABET.indexOf(chars[place]!)]! += 1;
      }
    }
    expect(seen.size).toBe(total);
    // 35 degrees of freedom: 90 is passed by chance less than once in a million.
    for (const place of counts) expect(chiSquare(place, total)).toBeLessThan(90);
  }, 60_000);

  it("T09: codes drawn one after the other follow no sequence: a code says nothing of the next one", () => {
    const total = 200_000;
    const pairs = Array.from({ length: 8 }, () => new Array<number>(36 * 36).fill(0));
    let ascending = 0;
    let before = randomTrackingCode();
    for (let i = 0; i < total; i += 1) {
      const code = randomTrackingCode();
      if (code > before) ascending += 1;
      const [a, b] = [before.slice(3).replace("-", ""), code.slice(3).replace("-", "")];
      for (let place = 0; place < 8; place += 1) {
        const pair =
          TRACKING_ALPHABET.indexOf(a[place]!) * 36 + TRACKING_ALPHABET.indexOf(b[place]!);
        pairs[place]![pair]! += 1;
      }
      before = code;
    }
    // Real randomness here: the limits are more than 7 standard deviations wide.
    expect(Math.abs(ascending / total - 0.5)).toBeLessThan(0.01);
    for (const place of pairs) expect(chiSquare(place, total)).toBeLessThan(1295 + 7 * 51);
  }, 60_000);

  it("T09: the draw comes from the cryptographic source, never from Math.random or the clock", () => {
    const crypto = vi.spyOn(globalThis.crypto, "getRandomValues");
    const random = vi.spyOn(Math, "random");
    const now = vi.spyOn(Date, "now");
    randomTrackingCode();
    expect(crypto).toHaveBeenCalled();
    expect(random).not.toHaveBeenCalled();
    expect(now).not.toHaveBeenCalled();
  });
});
