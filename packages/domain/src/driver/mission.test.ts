import { describe, expect, it } from "vitest";
import {
  MISSION_ACCEPT_DELAY_S,
  REFUSAL_REASON_MAX_LENGTH,
  REFUSAL_REASON_MIN_LENGTH,
} from "./constants";
import { FAILURE_REASONS } from "../order/order-model";
import { MISSION_FAILURE_NOTE_MAX_CODE_POINTS } from "./constants";
import { cleanFailureReason, cleanRefusalReason } from "./mission";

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

describe("LIV-04 R502 GH-230: cleanFailureReason (the reasons of a failed pickup)", () => {
  it.each(FAILURE_REASONS.filter((r) => r !== "other"))(
    "%s needs no note, a blank one is no note",
    (code) => {
      expect(cleanFailureReason(code, undefined)).toEqual({
        ok: true,
        reasonCode: code,
        note: null,
      });
      expect(cleanFailureReason(code, "  \n ")).toEqual({ ok: true, reasonCode: code, note: null });
      expect(cleanFailureReason(code, "  portail fermé ")).toEqual({
        ok: true,
        reasonCode: code,
        note: "portail fermé",
      });
    },
  );
  it("other needs a note that is not blank (commentaire obligatoire)", () => {
    expect(cleanFailureReason("other", undefined)).toEqual({ refused: "required" });
    expect(cleanFailureReason("other", null)).toEqual({ refused: "required" });
    expect(cleanFailureReason("other", "   ")).toEqual({ refused: "required" });
    expect(cleanFailureReason("other", " x ")).toEqual({
      ok: true,
      reasonCode: "other",
      note: "x",
    });
  });
  it("a code that is not in the list is refused first, whatever the note", () => {
    expect(cleanFailureReason("bogus", "x")).toEqual({ refused: "reasonCode" });
    expect(cleanFailureReason("", undefined)).toEqual({ refused: "reasonCode" });
  });
  it("a NUL or a lone surrogate is invalid, an emoji is one code point, the cap is 2000 after trimming", () => {
    expect(cleanFailureReason("other", "a\u0000b")).toEqual({ refused: "invalid" });
    expect(cleanFailureReason("other", "a\uD800")).toEqual({ refused: "invalid" });
    const edge = "😀".repeat(MISSION_FAILURE_NOTE_MAX_CODE_POINTS);
    expect(cleanFailureReason("other", ` ${edge} `)).toMatchObject({ ok: true });
    expect(cleanFailureReason("other", `${edge}😀`)).toEqual({ refused: "maxLength" });
  });
});
