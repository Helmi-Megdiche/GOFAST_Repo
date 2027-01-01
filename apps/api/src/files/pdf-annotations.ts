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

/**
 * `appearance` is still an object of the received document. `marker`: drawn like a highlighter, the text under it stays readable. A
 * `highlight` is drawn without a group of its own: pdf.js would mix it with the group, not with the page.
 */
export type Shown = {
  appearance: PDFObject;
  matrix: Matrix;
  highlight: boolean;
  marker: boolean;
};
type Matrix = [number, number, number, number, number, number];

const name = (key: string) => PDFName.of(key);
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
/** The flags of an annotation (ISO 32000-1, table 165): Hidden, NoView. */
const NOT_SHOWN = 2 | 32;
/** Hides only a kind that a reader does not know. */
const INVISIBLE = 1;
const KNOWN = new Set(
  (
    "Text Link FreeText Line Square Circle Polygon PolyLine Highlight Underline Squiggly StrikeOut Stamp Caret Ink Popup " +
    "FileAttachment Sound Movie Widget Screen PrinterMark TrapNet Watermark 3D Redact RichMedia Projection"
  )
    .split(" ")
    .map(name),
);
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

/** The normal appearance; one of a set is chosen by its state, `Off` when it says none. */
function appearanceOf(annotation: PDFDict): PDFObject | undefined {
  const all = annotation.lookup(name("AP"));
  if (!(all instanceof PDFDict)) return undefined;
  const normal = all.lookup(name("N"));
  if (normal instanceof PDFStream) return all.get(name("N"));
  if (!(normal instanceof PDFDict)) return undefined;
  const state = stateOf(annotation);
  return normal.lookup(state) instanceof PDFStream ? normal.get(state) : undefined;
}

const stateOf = (annotation: PDFDict): PDFName => {
  const state = annotation.lookup(name("AS"));
  return state instanceof PDFName ? state : name("Off");
};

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
const textOf = (value: PDFObject | undefined): string | undefined =>
  value instanceof PDFName || value instanceof PDFString || value instanceof PDFHexString
    ? value.decodeText()
    : undefined;
/** The value of a button is the name of a drawing, or a text in the list of its options, whose place is then that name. */
function namesDrawing(button: PDFDict, drawings: string[]): boolean {
  const value = textOf(inherited(button, "V"));
  const list = inherited(button, "Opt");
  const options =
    list instanceof PDFArray ? list.asArray().map((_, i) => textOf(list.lookup(i))) : [];
  return value !== undefined && drawings.some((d) => d === value || options[Number(d)] === value);
}

/** A shown field that the copy would not show as readers do. `drawn`: it has a drawing to copy. */
function losesValue(annotation: PDFDict, drawn: boolean): boolean {
  if (annotation.lookup(name("Subtype")) !== name("Widget")) return false;
  const all = annotation.lookup(name("AP"));
  const normal = all instanceof PDFDict ? all.lookup(name("N")) : undefined;
  const set = normal instanceof PDFDict ? normal : undefined;
  const isOff = stateOf(annotation) === name("Off");
  const type = inherited(annotation, "FT");
  // Only a button can be off; a text is there or not.
  if (type !== name("Btn")) {
    const chosen = type === name("Ch") ? inherited(annotation, "I") : undefined;
    const filled = hasValue(annotation) || (chosen instanceof PDFArray && chosen.size() > 0);
    return filled && (!drawn || (!!set && isOff));
  }
  const hasState = annotation.lookup(name("AS")) instanceof PDFName;
  if (set && !hasState) {
    const drawings = set.keys().filter((key) => set.lookup(key) instanceof PDFStream);
    const ticked = drawings.filter((key) => key !== name("Off"));
    // Some readers show it ticked, others not.
    if (ticked.length && ticked.length === drawings.length) return true;
    return namesDrawing(
      annotation,
      ticked.map((key) => key.decodeText()),
    );
  }
  return !drawn && !(isOff && hasState) && hasValue(annotation);
}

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
    if (flags & INVISIBLE && !(kind instanceof PDFName && KNOWN.has(kind))) continue;
    const appearance = appearanceOf(annotation);
    const drawing = appearance && page.doc.context.lookup(appearance);
    // Before its rectangle is read: the one of a flat line has no height.
    if (!drawing && kind instanceof PDFName && MADE_BY_HAND.has(kind))
      throw new PdfRefused("an annotation without its drawing");
    // Nothing to see: a signature that shows nothing on the page is written so.
    if (!rect || rect[0] === rect[2] || rect[1] === rect[3]) continue;
    const turned = flags & NO_ROTATE ? page.getRotation().angle : 0;
    const matrix = drawing instanceof PDFStream ? placed(rect, drawing.dict, turned) : null;
    if (losesValue(annotation, !!matrix)) throw new PdfRefused("a field without its drawing");
    if (appearance && matrix && drawing instanceof PDFStream)
      shown.push({
        ...{ appearance, matrix },
        highlight: kind === name("Highlight"),
        marker: isPlainHighlight(annotation, drawing.dict),
      });
    else if (kind instanceof PDFName && MADE_BY_HAND.has(kind))
      throw new PdfRefused("an annotation without its drawing");
  }
  return shown;
}

/** One number of a drawing, without an exponent up to 1e21: no page is that large. */
const written = (n: number) => String(Number(n.toFixed(6)));
export const drawCommand = (matrix: Matrix, drawing: PDFName, state?: PDFName) =>
  `q ${state ? `${state.asString()} gs ` : ""}${matrix.map(written).join(" ")} cm ${drawing.asString()} Do Q\n`;

const SPACE = new Set([0, 9, 10, 12, 13, 32]);
const ENDS = new Set([...SPACE, ...Buffer.from("()<>[]{}/%")]);
/** The data of a stream without its filters. Throws when it cannot be read. */
function dataOf(stream: PDFStream): Uint8Array {
  const data = stream.getContents();
  if (!data.length || !(stream instanceof PDFRawStream)) return data;
  // The library passes over a predictor.
  const values = stream.dict.lookup(name("DecodeParms"));
  const each =
    values instanceof PDFArray ? values.asArray().map((_, i) => values.lookup(i)) : [values];
  for (const one of each) {
    const predictor = one instanceof PDFDict ? one.lookup(name("Predictor")) : undefined;
    if (predictor instanceof PDFNumber && predictor.asNumber() > 1)
      throw new PdfRefused("a predictor");
  }
  return decodePDFRawStream(stream).decode();
}

/**
 * Reads the content of a page that something is drawn over. `open`: the states (`q`) it leaves open, to close before. `content`: given when it
 * closes more states than it opens, without the `Q` in surplus: a reader passes over them, and here they would close the state that is kept for
 * what is drawn. Throws when its data cannot be read (the library reads some kinds of cut data up to the cut, as readers do), when it ends
 * inside a text, an image or a value, where nothing more can be drawn, when what closes a value is not its own end or a command stands inside
 * one, and when a `Q` in surplus comes with an image: its data has no sure end, and none of it may be changed.
 */
export function readContent(contents: PDFStream[]): { open: number; content?: Buffer } {
  let text: Buffer;
  try {
    text = Buffer.concat(contents.flatMap((s) => [dataOf(s), Buffer.from("\n")]));
  } catch {
    throw new PdfRefused("the content of a page cannot be read");
  }
  const unfinished = () => new PdfRefused("the content of a page is not finished");
  let [open, surplus, inText, word] = [0, false, false, 0];
  /** What ends each dictionary (`>`) and list (`]`) that is open, the last one first to end. */
  const values: number[] = [];
  let [inImage, images] = [false, false];
  for (let i = 0; i <= text.length; i += 1) {
    const at = text[i] ?? 32;
    if (!ENDS.has(at)) continue;
    const command = i - word > 2 ? "" : text.toString("latin1", word, i);
    if ((values.length || inImage) && ["q", "Q", "BT", "ET", "BI"].includes(command))
      throw new PdfRefused("a command inside a value");
    if (command === "q") open += 1;
    else if (command === "Q" && open > 0) open -= 1;
    else if (command === "Q") {
      text[word] = 32;
      surplus = true;
    } else if (command === "BT" || command === "ET") inText = command === "BT";
    else if (command === "BI") inImage = images = true;
    if (command === "ID" && inImage) {
      // The data of an image in the content: up to its last word.
      do {
        i = text.indexOf("EI", i + 1);
      } while (i > 0 && !(SPACE.has(text[i - 1]!) && ENDS.has(text[i + 2] ?? 32)));
      if (i < 0) throw unfinished();
      // Its end is read as the end of a word.
      i += 1;
      inImage = false;
    } else if (at === 0x3c && text[i + 1] !== 0x3c) {
      i = text.indexOf(">", i);
      if (i < 0) throw unfinished();
    } else if (at === 0x3c || at === 0x5b) {
      values.push(at === 0x3c ? 0x3e : 0x5d);
      if (at === 0x3c) i += 1;
    } else if ((at === 0x3e && text[i + 1] === 0x3e) || at === 0x5d) {
      if (values.pop() !== at) throw new PdfRefused("a value closed by another end");
      if (at === 0x3e) i += 1;
    } else if (at === 0x25) {
      while (i < text.length && text[i] !== 10 && text[i] !== 13) i += 1;
    } else if (at === 0x28) {
      let depth = 1;
      while (depth && ++i < text.length) {
        if (text[i] === 0x5c) i += 1;
        else if (text[i] === 0x28) depth += 1;
        else if (text[i] === 0x29) depth -= 1;
      }
      if (depth) throw unfinished();
    } else if (at === 0x2f) {
      // A name may be `q`.
      while (i + 1 < text.length && !ENDS.has(text[i + 1]!)) i += 1;
    }
    word = i + 1;
  }
  if (inText || inImage || values.length || (surplus && images)) throw unfinished();
  return surplus ? { open, content: text } : { open };
}
