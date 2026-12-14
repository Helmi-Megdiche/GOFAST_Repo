import { describe, expect, it } from "vitest";
import { countdownFraction, formatCountdown, remainingSeconds } from "./countdown";

const T0 = Date.UTC(2026, 11, 9, 10, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

describe("formatCountdown (mm:ss, as AL05 shows 1:42)", () => {
  it.each([
    [102, "1:42"],
    [120, "2:00"],
    [60, "1:00"],
    [59, "0:59"],
    [9, "0:09"],
    [1, "0:01"],
    [0, "0:00"],
    [600, "10:00"],
    [3725, "62:05"],
  ])("%i s is %s", (seconds, text) => {
    expect(formatCountdown(seconds)).toBe(text);
  });

  it.each([[-5], [Number.NaN], [Number.POSITIVE_INFINITY]])(
    "%s shows 0:00, never a negative or NaN",
    (value) => {
      expect(formatCountdown(value)).toBe("0:00");
    },
  );
});

describe("remainingSeconds: from the server's expires_at, not a local 120 s", () => {
  it("counts to expires_at, rounding up so 0:00 is only shown at expiry", () => {
    expect(remainingSeconds(iso(T0 + 102_000), T0)).toBe(102);
    expect(remainingSeconds(iso(T0 + 101_001), T0)).toBe(102);
    expect(remainingSeconds(iso(T0 + 1), T0)).toBe(1);
  });

  it("is 0 at expires_at and after it", () => {
    expect(remainingSeconds(iso(T0), T0)).toBe(0);
    expect(remainingSeconds(iso(T0), T0 + 1)).toBe(0);
    expect(remainingSeconds(iso(T0), T0 + 86_400_000)).toBe(0);
  });

  it("an unreadable date is expired (fail closed)", () => {
    expect(remainingSeconds("", T0)).toBe(0);
    expect(remainingSeconds("tomorrow", T0)).toBe(0);
  });

  it("follows the given clock: the same expires_at, a later now, fewer seconds", () => {
    const expires = iso(T0 + 90_000);
    expect(remainingSeconds(expires, T0 + 30_000)).toBe(60);
  });
});

describe("countdownFraction (the bar)", () => {
  const offered = iso(T0);
  const expires = iso(T0 + 120_000);
  it("full at the offer, half in the middle, empty at expiry and after", () => {
    expect(countdownFraction(offered, expires, T0)).toBe(1);
    expect(countdownFraction(offered, expires, T0 + 60_000)).toBe(0.5);
    expect(countdownFraction(offered, expires, T0 + 120_000)).toBe(0);
    expect(countdownFraction(offered, expires, T0 + 999_000)).toBe(0);
  });
  it("never above 1 when the phone clock is behind the offer time", () => {
    expect(countdownFraction(offered, expires, T0 - 50_000)).toBe(1);
  });
  it("uses the real delay between the two server dates, not a constant", () => {
    expect(countdownFraction(offered, iso(T0 + 60_000), T0 + 30_000)).toBe(0.5);
  });
  it("is 0 for a delay of zero or unreadable dates", () => {
    expect(countdownFraction(offered, offered, T0)).toBe(0);
    expect(countdownFraction("x", expires, T0)).toBe(0);
    expect(countdownFraction(offered, "x", T0)).toBe(0);
  });
});
