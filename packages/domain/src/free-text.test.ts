import { describe, expect, it } from "vitest";
import { cleanFreeText, MAX_COMBINING_MARKS } from "./free-text";

// SEC8: what a person types is stored without direction controls and with at most 4 combining marks in a row.

const DIRECTION_CONTROLS = [
  0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200e, 0x200f, 0x061c,
];
const marks = (n: number, mark = "\u0301") => mark.repeat(n);

describe("SEC8 cleanFreeText", () => {
  it.each(DIRECTION_CONTROLS.map((c) => [c.toString(16).padStart(4, "0"), c] as const))(
    "SEC8: removes U+%s wherever it stands",
    (_, code) => {
      const c = String.fromCodePoint(code);
      expect(cleanFreeText(`${c}Rue ${c}${c}de Marseille${c}`)).toBe("Rue de Marseille");
      expect(cleanFreeText(c)).toBe("");
    },
  );

  it.each([
    ["Arabic", "محمد بن علي، شارع الحبيب بورقيبة، تونس"],
    ["Arabic with tashkeel", "السَّلَامُ عَلَيْكُمْ وَرَحْمَةُ اللَّهِ"],
    ["Arabic with a small alef over a shadda", "هَٰذَا ٱللَّٰهُ"],
    ["Arabic with tatweel, digits and a non-joiner", "عـــلي ١٢٣ می\u200cخواهم"],
    ["French accents as one character", "Hélène Bénédicte Noël, à côté"],
    ["French accents as combining marks", "Hélène Bénédicte Noël, à côté".normalize("NFD")],
    ["two marks on one letter", "Nguyễn Thị Diệu".normalize("NFD")],
    ["an emoji family (zero-width joiners)", "👨‍👩‍👧‍👦 👩🏽‍💻"],
    ["emoji with variation selectors", "❤️ 1️⃣ 🏳️‍🌈 👁️‍🗨️ ✔︎"],
    ["a flag written with tags", "🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}"],
    ["line breaks, tabs and spaces", "  a\r\n\tb  "],
    ["nothing", ""],
  ])("SEC8: leaves %s unchanged", (_, text) => {
    expect(cleanFreeText(text)).toBe(text);
  });

  it("SEC8: keeps 4 combining marks in a row and drops the ones after", () => {
    expect(MAX_COMBINING_MARKS).toBe(4);
    expect(cleanFreeText(`a${marks(4)}b`)).toBe(`a${marks(4)}b`);
    expect(cleanFreeText(`a${marks(5)}b`)).toBe(`a${marks(4)}b`);
    expect(cleanFreeText(`a${marks(299)}b${marks(7, "\u064e")}`)).toBe(
      `a${marks(4)}b${marks(4, "\u064e")}`,
    );
    // The first four stay, in their order.
    expect(cleanFreeText("a\u0301\u0302\u0303\u0304\u0305\u0306")).toBe(
      "a\u0301\u0302\u0303\u0304",
    );
  });

  it("SEC8: a character that shows nothing does not start a new run", () => {
    // A direction control is removed first; a joiner stays.
    expect(cleanFreeText(`a${marks(3)}\u200e${marks(3)}`)).toBe(`a${marks(4)}`);
    expect(cleanFreeText(`a${marks(4)}\u200d${marks(4)}\u200b${marks(4)}`)).toBe(
      `a${marks(4)}\u200d\u200b`,
    );
  });

  it("SEC8: cleaning twice changes nothing more, and a long text is read once", () => {
    const text = `\u202eA${marks(9)} \u2066b\u2069`;
    expect(cleanFreeText(cleanFreeText(text))).toBe(cleanFreeText(text));
    expect(cleanFreeText(`a${marks(200_000)}`)).toBe(`a${marks(4)}`);
    expect(cleanFreeText("\u200d".repeat(200_000))).toHaveLength(200_000);
  });

  it("SEC8: half an emoji is left for the checks that refuse it", () => {
    expect(cleanFreeText("a\ud83d\u202eb")).toBe("a\ud83db");
  });
});
