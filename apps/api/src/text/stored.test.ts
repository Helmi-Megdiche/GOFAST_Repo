import { describe, expect, it } from "vitest";
import { storedText } from "./stored.ts";

describe("SEC8 a text of a shop or of a file, as it is stored", () => {
  it("SEC8: NUL goes first, so the marks it parted are one run", () => {
    const marks = "\u0301".repeat(8);
    expect(storedText(`a${marks}\0${marks}`, 300)).toBe(`a${marks}`);
  });

  it("SEC8: is trimmed, then cut by characters, never in the middle of one", () => {
    expect(storedText("\u200f  Rue\0 1 \u202e", 300)).toBe("Rue 1");
    expect(storedText("😀".repeat(20), 5)).toBe("😀".repeat(5));
    expect(storedText("abc", 2)).toBe("ab");
    expect(storedText(" \0\u200f", 300)).toBe("");
  });
});
