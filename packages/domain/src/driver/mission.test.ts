import { describe, expect, it } from "vitest";
import {
  MISSION_ACCEPT_DELAY_S,
  REFUSAL_REASON_MAX_LENGTH,
  REFUSAL_REASON_MIN_LENGTH,
} from "./constants";
import { cleanRefusalReason } from "./mission";

describe("driver mission constants (unsourced, ask GOFAST)", () => {
  it("the accept delay is the 120 s of the AL05 mockup", () => {
    expect(MISSION_ACCEPT_DELAY_S).toBe(120);
  });
  it("the reason limits are positive integers, min below max", () => {
    for (const v of [REFUSAL_REASON_MIN_LENGTH, REFUSAL_REASON_MAX_LENGTH]) {
      expect(Number.isInteger(v)).toBe(true);
      expect(v).toBeGreaterThan(0);
    }
    expect(REFUSAL_REASON_MIN_LENGTH).toBeLessThan(REFUSAL_REASON_MAX_LENGTH);
  });
});

describe("cleanRefusalReason", () => {
  const min = "a".repeat(REFUSAL_REASON_MIN_LENGTH);
  const max = "b".repeat(REFUSAL_REASON_MAX_LENGTH);

  it.each([
    ["the shortest valid reason", min, min],
    ["the longest valid reason", max, max],
    ["a reason with spaces around it is trimmed", `  ${min}\n`, min],
    ["Arabic text", "بعيد جدا", "بعيد جدا"],
  ])("accepts %s", (_name, input, expected) => {
    expect(cleanRefusalReason(input)).toBe(expected);
  });

  it.each([
    ["empty", ""],
    ["only spaces", "   \n\t "],
    ["one character under the minimum", "a".repeat(REFUSAL_REASON_MIN_LENGTH - 1)],
    ["spaces do not count toward the minimum", `  ${"a".repeat(REFUSAL_REASON_MIN_LENGTH - 1)}  `],
    ["one character over the maximum", "b".repeat(REFUSAL_REASON_MAX_LENGTH + 1)],
  ])("refuses %s", (_name, input) => {
    expect(cleanRefusalReason(input)).toBeNull();
  });

  it("counts characters, not UTF-16 units (an emoji is one character)", () => {
    expect(cleanRefusalReason("😀".repeat(REFUSAL_REASON_MAX_LENGTH))).not.toBeNull();
    expect(cleanRefusalReason("😀".repeat(REFUSAL_REASON_MAX_LENGTH + 1))).toBeNull();
  });
});
