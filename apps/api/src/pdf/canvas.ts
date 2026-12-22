import { createRequire } from "node:module";
import { PRINT_COLORS } from "@fastgo/ui/print-colors";
import { directionOf, visualRuns, type Direction } from "./bidi.ts";

// R901: text on a pdfkit page, shared by the invoice documents and the parcel labels. Arabic mirrors the page: the start side is the right
// one, and numbers, amounts and codes stay left to right. The fonts are embedded; no standard PDF font is used.

const require = createRequire(import.meta.url);
const file = (path: string): string => require.resolve(`@expo-google-fonts/${path}`);
export const FONTS = {
  latin: file("inter/400Regular/Inter_400Regular.ttf"),
  latinBold: file("inter/600SemiBold/Inter_600SemiBold.ttf"),
  arabic: file("noto-sans-arabic/400Regular/NotoSansArabic_400Regular.ttf"),
  arabicBold: file("noto-sans-arabic/600SemiBold/NotoSansArabic_600SemiBold.ttf"),
};

/** The part of fontkit's font that is used. */
type Face = { hasGlyphForCodePoint(codePoint: number): boolean };

/**
 * No line of these pages has room for that many characters that take space. Marks and joiners take none, so without it a text made of them
 * would be measured whole, again and again.
 */
const MAX_LINE = 500;

export type Style = { size?: number; bold?: boolean; color?: string };
/** A column measured from the start side of the page, and which of its sides the text holds to. */
export type Box = { at: number; width: number; align?: "start" | "end" };
/** `ltr` marks a code, amount or number. */
export type TextValue = { text: string; ltr?: boolean };

/** Registers the fonts on a new document and gives its bytes once it ends. */
export function open(doc: PDFKit.PDFDocument): Promise<Buffer> {
  for (const [name, path] of Object.entries(FONTS)) doc.registerFont(name, path);
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
}

export function canvas(
  doc: PDFKit.PDFDocument,
  page: { width: number; margin: number; rtl: boolean },
) {
  const { margin, rtl } = page;
  const base: Direction = rtl ? "rtl" : "ltr";
  const inner = page.width - 2 * margin;

  /** The physical left edge of a column that starts `at` points from the start side. */
  const left = ({ at, width }: Box): number => margin + (rtl ? inner - at - width : at);

  /** A code, amount or number reads left to right whatever the page; other text by its own first letter. */
  const direction = (value: TextValue): Direction =>
    value.ltr ? "ltr" : directionOf(value.text, base);

  /** What each font can draw, by character. */
  const drawable = new Map<string, boolean>();
  /** pdfkit draws a missing glyph (an emoji, a control character) wider than it measures it, so it is left out. */
  const known = (text: string, font: string): string => {
    const { font: face } = (doc as unknown as { _font: { font: Face } })._font;
    let out = "";
    for (const char of text) {
      const key = `${font}${char}`;
      let has = drawable.get(key);
      if (has === undefined) {
        has = face.hasGlyphForCodePoint(char.codePointAt(0)!);
        drawable.set(key, has);
      }
      if (has) out += char;
    }
    return out;
  };

  const measure = (text: string, dir: Direction, s: Style) =>
    visualRuns(text, dir).map((run) => {
      const font = `${run.font}${s.bold ? "Bold" : ""}`;
      doc.font(font).fontSize(s.size ?? 10);
      const content = known(run.text, font);
      return { ...run, text: content, width: doc.widthOfString(content) };
    });
  const widthOf = (text: string, dir: Direction, s: Style): number =>
    measure(text, dir, s).reduce((sum, run) => sum + run.width, 0);

  /**
   * Words onto lines no wider than the column, in reading order (before the runs are reordered). A non-breaking space is not split on, so an
   * amount stays whole; a word wider than the column (a long reference) is cut. It stops at `max` lines: the caller asks for one more than it
   * draws to know that text is left out.
   */
  const wrap = (
    text: string,
    dir: Direction,
    width: number,
    s: Style,
    max = Infinity,
  ): string[] => {
    const lines: string[] = [];
    const measured = (line: string) => widthOf(line, dir, s) <= width;
    /** The longest start that fits. It grows from the front, so a stored text of any length costs what one line costs. */
    const longest = (line: string): number => {
      const end = Math.min(line.length, MAX_LINE);
      let high = 32;
      while (high < end && measured(line.slice(0, high))) high *= 2;
      if (high >= end && measured(line.slice(0, end))) return end;
      let cut = 1;
      for (let low = 2, top = Math.min(high, end) - 1; low <= top;) {
        const middle = (low + top) >> 1;
        if (measured(line.slice(0, middle))) {
          cut = middle;
          low = middle + 1;
        } else top = middle - 1;
      }
      return cut;
    };
    const fits = (line: string) =>
      line.length > 200 ? longest(line) === line.length : measured(line);
    for (const word of text.split(/[ \t\r\n]+/).filter(Boolean)) {
      if (lines.length >= max) break;
      const last = lines[lines.length - 1];
      if (last !== undefined && fits(`${last} ${word}`)) {
        lines[lines.length - 1] = `${last} ${word}`;
        continue;
      }
      let rest = word;
      while (rest.length > 1 && lines.length < max && !fits(rest)) {
        const cut = longest(rest);
        lines.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      if (lines.length < max) lines.push(rest);
    }
    return lines;
  };

  /** Draws one already wrapped line at baseline `y`. */
  const line = (content: string, dir: Direction, box: Box, y: number, s: Style = {}): void => {
    const runs = measure(content, dir, s);
    const total = runs.reduce((sum, run) => sum + run.width, 0);
    let x = left(box) + ((box.align === "end") !== rtl ? box.width - total : 0);
    for (const run of runs) {
      doc
        .font(`${run.font}${s.bold ? "Bold" : ""}`)
        .fontSize(s.size ?? 10)
        .fillColor(s.color ?? PRINT_COLORS.ink)
        .text(run.text, x, y, { lineBreak: false, baseline: "alphabetic" });
      x += run.width;
    }
  };

  /** Draws a value at baseline `y` and returns the baseline after it. */
  const text = (value: TextValue, box: Box, y: number, s: Style = {}): number => {
    const dir = direction(value);
    for (const content of wrap(value.text, dir, box.width, s)) {
      line(content, dir, box, y, s);
      y += (s.size ?? 10) * 1.6;
    }
    return y;
  };

  return { left, direction, widthOf, wrap, line, text };
}
