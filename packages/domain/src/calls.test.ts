import { describe, expect, it } from "vitest";
import { CALL_KEY_LIFE_MS, callKey } from "./calls";

describe("SUI-08 the key of a call", () => {
  const make = () => "new";
  const kept = { key: "old", madeAtMs: 1_000 };

  it("SUI-08 none kept: a new one, made now", () => {
    expect(callKey(null, 1_000, make)).toEqual({ key: "new", madeAtMs: 1_000 });
  });

  it("SUI-08 kept for less than its life, then a new one", () => {
    expect(CALL_KEY_LIFE_MS).toBe(60_000);
    expect(callKey(kept, 1_000 + CALL_KEY_LIFE_MS - 1, make)).toBe(kept);
    expect(callKey(kept, 1_000 + CALL_KEY_LIFE_MS, make)).toEqual({
      key: "new",
      madeAtMs: 1_000 + CALL_KEY_LIFE_MS,
    });
  });

  it("SUI-08 a clock moved back: a new key", () => {
    expect(callKey(kept, 999, make)).toEqual({ key: "new", madeAtMs: 999 });
  });
});
