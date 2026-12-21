import bidiFactory from "bidi-js";

// INV7 (R901): pdfkit writes glyphs left to right and knows nothing of bidirectional text. This gives one line of text as the runs seen from
// left to right (the Unicode algorithm, rule L2), each with the font that draws it.

const bidi = bidiFactory();

export type Direction = "ltr" | "rtl";
export type Run = { text: string; font: "latin" | "arabic" };

/**
 * Arabic letters and marks (and the joiners between them). fontkit shapes and reverses a run made of these by itself, so they are kept apart
 * from spaces, brackets and punctuation, which it would neither reverse nor mirror reliably.
 */
const ARABIC_WORD =
  /[\u0610-\u061a\u0620-\u065f\u066e-\u06d3\u06d5-\u06ed\u06fa-\u06ff\u0750-\u077f\ufb50-\ufdff\ufe70-\ufefc\u200c\u200d]/;
/** Every other character of the Arabic block (comma, question mark, digits): only the Arabic font has them all. */
const ARABIC_BLOCK = /[\u0600-\u06ff]/;
/** The direction controls (isolates and marks): they steer the levels and are never drawn. */
const CONTROLS = /[\u200e\u200f\u2066-\u2069]/g;
const STRONG = /[\p{L}]/u;

/** The direction of free text (a name, an address): its first letter's, else `fallback`. */
export function directionOf(text: string, fallback: Direction): Direction {
  const first = STRONG.exec(text)?.[0];
  if (!first) return fallback;
  return /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/.test(first) ? "rtl" : "ltr";
}

type Piece = { level: number; word: boolean; font: Run["font"]; text: string };

export function visualRuns(text: string, base: Direction): Run[] {
  const { levels } = bidi.getEmbeddingLevels(text, base);
  const pieces: Piece[] = [];
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char.search(CONTROLS) === 0) continue;
    const level = levels[i]!;
    const word = ARABIC_WORD.test(char);
    const font = word || ARABIC_BLOCK.test(char) || level % 2 === 1 ? "arabic" : "latin";
    const last = pieces[pieces.length - 1];
    if (last && last.level === level && last.word === word && last.font === font) last.text += char;
    else pieces.push({ level, word, font, text: char });
  }
  // L2: from the highest level down to 1, reverse every stretch of pieces at that level or above.
  const highest = Math.max(0, ...pieces.map((p) => p.level));
  for (let level = highest; level >= 1; level--) {
    for (let i = 0; i < pieces.length;) {
      if (pieces[i]!.level < level) {
        i++;
        continue;
      }
      let end = i;
      while (end < pieces.length && pieces[end]!.level >= level) end++;
      pieces.splice(i, end - i, ...pieces.slice(i, end).reverse());
      i = end;
    }
  }
  return pieces.map((p) => ({
    font: p.font,
    text:
      p.level % 2 === 1 && !p.word
        ? [...p.text]
            .reverse()
            .map((c) => bidi.getMirroredCharacter(c) ?? c)
            .join("")
        : p.text,
  }));
}
