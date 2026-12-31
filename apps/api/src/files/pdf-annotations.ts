import {
  decodePDFRawStream,
  PDFArray,
  PDFBool,
  PDFDict,
  type PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  type PDFObject,
  type PDFPage,
  PDFRawStream,
  PDFStream,
  PDFString,
} from "@cantoo/pdf-lib";

/**
 * SEC10 (FE-05, ESP-06, FE-06): what a reader shows over a page (the fields of a form, a signature, a note, a drawing by hand) is drawn on the
 * page of the copy, which keeps no annotation. Each one is drawn as its own appearance, the drawing the file holds for it.
 */

/** The file cannot be rebuilt: it is refused. */
export class PdfRefused extends Error {}

/** `appearance` is still an object of the received document. `marker`: drawn like a highlighter, the text under it stays readable. */
export type Shown = { appearance: PDFObject; matrix: Matrix; marker: boolean };
type Matrix = [number, number, number, number, number, number];

const name = (key: string) => PDFName.of(key);
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
/** The flags of an annotation (ISO 32000-1, table 165): Invisible, Hidden, NoView. */
const NOT_SHOWN = 1 | 2 | 32;
const NO_ROTATE = 16;

/** `m`, then `n`. */
const then = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
];

function numbers(dict: PDFDict, key: string, count: number): number[] | null {
  const list = dict.lookup(name(key));
  if (!(list instanceof PDFArray) || list.size() !== count) return null;
  const all = list.asArray().map((_, i) => list.lookup(i));
  const read = all.map((n) => (n instanceof PDFNumber ? n.asNumber() : NaN));
  return read.every(Number.isFinite) ? read : null;
}
/** Left, bottom, right, top. */
function box(dict: PDFDict, key: string): [number, number, number, number] | null {
  const read = numbers(dict, key, 4) as [number, number, number, number] | null;
  if (!read) return null;
  const [a, b, c, d] = read;
  return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
}

/** The normal appearance; one of a set is chosen by its state. */
function appearanceOf(annotation: PDFDict): PDFObject | undefined {
  const all = annotation.lookup(name("AP"));
  if (!(all instanceof PDFDict)) return undefined;
  const normal = all.lookup(name("N"));
  if (normal instanceof PDFStream) return all.get(name("N"));
  const state = annotation.lookup(name("AS"));
  if (!(normal instanceof PDFDict) || !(state instanceof PDFName)) return undefined;
  return normal.lookup(state) instanceof PDFStream ? normal.get(state) : undefined;
}

/** ISO 32000-1, 12.5.5: the box of the appearance, turned by its matrix, fills the rectangle of the annotation. */
function placed(
  rect: [number, number, number, number],
  appearance: PDFDict,
  turned: number,
): Matrix | null {
  const bounds = box(appearance, "BBox");
  if (!bounds) return null;
  const own = (numbers(appearance, "Matrix", 6) ?? IDENTITY) as Matrix;
  const corners = [0, 2].flatMap((x) =>
    [1, 3].map((y) => then([1, 0, 0, 1, bounds[x]!, bounds[y]!], own)),
  );
  const xs = corners.map((c) => c[4]);
  const ys = corners.map((c) => c[5]);
  const [left, bottom] = [Math.min(...xs), Math.min(...ys)];
  const [width, height] = [Math.max(...xs) - left, Math.max(...ys) - bottom];
  const sx = width > 0 ? (rect[2] - rect[0]) / width : 1;
  const sy = height > 0 ? (rect[3] - rect[1]) / height : 1;
  const fit: Matrix = [sx, 0, 0, sy, rect[0] - sx * left, rect[1] - sy * bottom];
  if (!turned) return fit;
  // NoRotate: upright on a turned page, its upper left corner where it was.
  const [cos, sin] = [
    Math.round(Math.cos((turned * Math.PI) / 180)),
    Math.round(Math.sin((turned * Math.PI) / 180)),
  ];
  const [x, y] = [rect[0], rect[3]];
  return then(fit, [cos, sin, -sin, cos, x - cos * x + sin * y, y - sin * x - cos * y]);
}

/** Readers let the text show through a highlight whose own drawing does not say how it mixes with the page. */
function isPlainHighlight(annotation: PDFDict, drawing: PDFDict): boolean {
  if (annotation.lookup(name("Subtype")) !== name("Highlight")) return false;
  const resources = drawing.lookup(name("Resources"));
  return !(resources instanceof PDFDict && resources.has(name("ExtGState")));
}

/** An entry of a field, or of the field above it. */
function inherited(field: PDFDict, key: string): PDFObject | undefined {
  const seen = new Set<PDFDict>();
  for (let at: PDFObject | undefined = field; at instanceof PDFDict && !seen.has(at);) {
    const value = at.lookup(name(key));
    if (value) return value;
    seen.add(at);
    at = at.lookup(name("Parent"));
  }
  return undefined;
}
function hasValue(field: PDFDict): boolean {
  const value = inherited(field, "V");
  if (value instanceof PDFString || value instanceof PDFHexString)
    return value.asBytes().length > 0;
  if (value instanceof PDFArray) return value.size() > 0;
  if (value instanceof PDFName) return value !== name("Off");
  return value instanceof PDFDict || value instanceof PDFStream || value instanceof PDFNumber;
}

/** A form that leaves the drawing of its fields to the reader cannot be drawn as its sender saw it. */
export function refuseUndrawnForm(document: PDFDocument): void {
  const form = document.catalog.lookup(name("AcroForm"));
  if (form instanceof PDFDict && form.lookup(name("NeedAppearances")) === PDFBool.True)
    throw new PdfRefused("a form without its drawings");
}

/** The kinds that hold what a person wrote or drew: without an appearance, a reader draws them by itself. */
const MADE_BY_HAND = new Set(
  ["FreeText", "Ink", "Stamp", "Line", "Square", "Circle", "Polygon", "PolyLine"].map(name),
);
const isFilledField = (annotation: PDFDict) =>
  annotation.lookup(name("Subtype")) === name("Widget") &&
  annotation.lookup(name("AS")) !== name("Off") &&
  hasValue(annotation);

/**
 * What a reader shows on the screen over the page, in its order. Throws when what a person wrote or drew, or a field with a value, has no
 * drawing: the copy would lose it. A link, the icon of a note and a marked text without a drawing are left out.
 */
export function shownOn(page: PDFPage): Shown[] {
  const list = page.node.lookup(name("Annots"));
  if (!(list instanceof PDFArray)) return [];
  const shown: Shown[] = [];
  for (let i = 0; i < list.size(); i += 1) {
    const annotation = list.lookup(i);
    if (!(annotation instanceof PDFDict)) continue;
    const kind = annotation.lookup(name("Subtype"));
    const flag = annotation.lookup(name("F"));
    const flags = flag instanceof PDFNumber ? flag.asNumber() : 0;
    const rect = box(annotation, "Rect");
    if (kind === name("Popup") || flags & NOT_SHOWN) continue;
    // Nothing to see: a signature that shows nothing on the page is written so.
    if (!rect || rect[0] === rect[2] || rect[1] === rect[3]) continue;
    const appearance = appearanceOf(annotation);
    const drawing = appearance && page.doc.context.lookup(appearance);
    const turned = flags & NO_ROTATE ? page.getRotation().angle : 0;
    const matrix = drawing instanceof PDFStream ? placed(rect, drawing.dict, turned) : null;
    if (appearance && matrix && drawing instanceof PDFStream)
      shown.push({ appearance, matrix, marker: isPlainHighlight(annotation, drawing.dict) });
    else if ((kind instanceof PDFName && MADE_BY_HAND.has(kind)) || isFilledField(annotation))
      throw new PdfRefused("a field or an annotation without its drawing");
  }
  return shown;
}

/** One number of a drawing: never written with an exponent. */
const written = (n: number) => String(Number(n.toFixed(6)));
export const drawCommand = (matrix: Matrix, drawing: PDFName, state?: PDFName) =>
  `q ${state ? `${state.asString()} gs ` : ""}${matrix.map(written).join(" ")} cm ${drawing.asString()} Do Q\n`;

const Q = 0x51;
const SPACE = new Set([0, 9, 10, 12, 13, 32]);
const ENDS = new Set([...SPACE, ...Buffer.from("()<>[]{}/%")]);
/**
 * How many states (`q`) the content of a page leaves open, one before it included: they are closed before anything is drawn after it.
 * Data that cannot be read opens none.
 */
export function openStates(contents: PDFStream[]): number {
  let open = 1;
  let data: Uint8Array;
  try {
    data = Buffer.concat(
      contents.flatMap((s) => [
        s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s.getContents(),
        Buffer.from("\n"),
      ]),
    );
  } catch {
    return open;
  }
  const text = Buffer.from(data.buffer, data.byteOffset, data.length);
  let word = 0;
  for (let i = 0; i <= text.length; i += 1) {
    const at = text[i] ?? 32;
    if (!ENDS.has(at)) continue;
    const size = i - word;
    if (size === 1 && text[word] === Q) open = Math.max(0, open - 1);
    if (size === 1 && text[word] === 0x71) open += 1;
    // The data of an image in the content: up to its last word.
    if (size === 2 && text[word] === 0x49 && text[word + 1] === 0x44) {
      do {
        i = text.indexOf("EI", i + 1);
      } while (i > 0 && !(SPACE.has(text[i - 1]!) && ENDS.has(text[i + 2] ?? 32)));
      if (i < 0) break;
      i += 2;
    } else if (at === 0x25) {
      while (i < text.length && text[i] !== 10 && text[i] !== 13) i += 1;
    } else if (at === 0x28) {
      for (let depth = 1; depth && ++i < text.length;) {
        if (text[i] === 0x5c) i += 1;
        else if (text[i] === 0x28) depth += 1;
        else if (text[i] === 0x29) depth -= 1;
      }
    } else if (at === 0x2f) {
      // A name may be `q`.
      while (i + 1 < text.length && !ENDS.has(text[i + 1]!)) i += 1;
    }
    word = i + 1;
  }
  return open;
}
