import { deflateSync } from "node:zlib";
import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFInvalidObject,
  PDFName,
  PDFNull,
  PDFNumber,
  type PDFObject,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  ParseSpeeds,
} from "@cantoo/pdf-lib";
import {
  drawCommand,
  PdfRefused,
  readContent,
  refuseUndrawnForm,
  type Shown,
  shownOn,
} from "./pdf-annotations.ts";

/**
 * SEC10 (FE-05, ESP-06, FE-06), PROVISIONAL (cahier silent): the PDF that is stored is a rebuilt copy, a new document that holds the pages
 * of the one received: their size, their content and what draws it (fonts, images, colours). Everything else stays behind: actions, forms,
 * annotations, attached files, names, metadata. What the annotations and the fields show is drawn on its page (`pdf-annotations.ts`).
 *
 * The copy takes only the entries listed here, so an entry nobody thought of is not in it. It draws every layer of the document. Not kept
 * either: the settings of a printing press (halftones, transfer curves).
 */
type Shape = { readonly [key: string]: Kept };
/** What is kept of a value: the entries of a dictionary, plain values, or one of these names. */
type Kept = Shape | null | readonly string[];

/** Plain values only: names, numbers, texts and lists of them. */
const PLAIN = null;
const plain = (keys: string): Shape =>
  Object.fromEntries(keys.split(" ").map((key) => [key, PLAIN]));

/** A stream of which only the data counts. */
const DATA: Shape = {};
const self = (keys: Shape, ...again: string[]): Shape => {
  const shape: Record<string, Kept> = { ...keys };
  for (const key of again) shape[key] = shape;
  return shape;
};

/** Read by the filter of a stream, whatever the stream is. */
const FILTER_VALUES: Shape = {
  ...plain("Predictor Colors BitsPerComponent Columns EarlyChange K EndOfLine EncodedByteAlign"),
  ...plain("Rows EndOfBlock BlackIs1 DamagedRowsBeforeError ColorTransform"),
  JBIG2Globals: DATA,
};

const FUNCTION = self(
  plain("FunctionType Domain Range C0 C1 N Bounds Encode Decode Size BitsPerSample Order"),
  "Functions",
);
const COLOR = self(
  {
    ...FUNCTION,
    ...plain("WhitePoint BlackPoint Gamma Matrix Subtype"),
    // The alternate space of a profile, and those of a list of inks.
    Process: plain("Components"),
  },
  "Alternate",
);
const SHADING: Shape = {
  ...plain("ShadingType Background BBox AntiAlias Coords Domain Extend Matrix"),
  ...plain("BitsPerCoordinate BitsPerComponent BitsPerFlag Decode VerticesPerRow"),
  ColorSpace: COLOR,
  Function: FUNCTION,
};
const CMAP = self(
  {
    ...plain("Type CMapName WMode BaseEncoding Differences"),
    CIDSystemInfo: plain("Registry Ordering Supplement"),
  },
  "UseCMap",
);

const RESOURCES: Record<string, Kept> = { ProcSet: PLAIN };
const FONT: Shape = self(
  {
    ...plain("Type Subtype BaseFont Name FirstChar LastChar Widths FontBBox FontMatrix"),
    ...plain("DW W DW2 W2"),
    CIDSystemInfo: plain("Registry Ordering Supplement"),
    CIDToGIDMap: DATA,
    Encoding: CMAP,
    ToUnicode: CMAP,
    CharProcs: { "*": DATA },
    Resources: RESOURCES,
    FontDescriptor: {
      ...plain("Type FontName FontFamily FontStretch FontWeight Flags FontBBox ItalicAngle"),
      ...plain("Ascent Descent Leading CapHeight XHeight StemV StemH AvgWidth MaxWidth"),
      ...plain("MissingWidth CharSet Lang"),
      CIDSet: DATA,
      FontFile: plain("Length1 Length2 Length3"),
      FontFile2: plain("Length1"),
      FontFile3: plain("Subtype"),
    },
  },
  "DescendantFonts",
);
/** Kept only when it is one of transparency. */
const GROUP: Shape = { ...plain("Type I K"), S: ["Transparency"], CS: COLOR };
/** Images and drawings. */
const XOBJECT = self(
  {
    Subtype: ["Form", "Image"],
    ...plain("Type Name Width Height BitsPerComponent Intent ImageMask Decode Interpolate"),
    ...plain("SMaskInData Matte FormType BBox Matrix"),
    ColorSpace: COLOR,
    Group: GROUP,
    Resources: RESOURCES,
  },
  "Mask",
  "SMask",
);
/** What an annotation shows, always read as a drawing. */
const APPEARANCE: Shape = { ...XOBJECT };
const UNGROUPED: Shape = Object.fromEntries(
  Object.entries(XOBJECT).filter(([key]) => key !== "Group"),
);
const STATE: Shape = {
  ...plain("Type LW LC LJ ML D RI OP op OPM FL SM SA BM CA ca AIS TK"),
  Font: FONT,
  SMask: { ...plain("Type S BC"), G: XOBJECT, TR: FUNCTION },
};
Object.assign(RESOURCES, {
  ExtGState: { "*": STATE },
  ColorSpace: { "*": COLOR },
  Pattern: {
    "*": {
      ...plain("Type PatternType PaintType TilingType BBox XStep YStep Matrix"),
      Resources: RESOURCES,
      Shading: SHADING,
      ExtGState: STATE,
    },
  },
  Shading: { "*": SHADING },
  XObject: { "*": XOBJECT },
  Font: { "*": FONT },
} satisfies Shape);

const PAGE: Shape = {
  ...plain("MediaBox CropBox BleedBox TrimBox ArtBox Rotate UserUnit"),
  Contents: DATA,
  Resources: RESOURCES,
  Group: GROUP,
};
/** The entries a page may take from the tree above it. */
const INHERITED = new Set(["Resources", "MediaBox", "CropBox", "Rotate"]);
/** The size of a page that says none. */
const LETTER = [0, 0, 612, 792];

const name = (key: string) => PDFName.of(key);
const FLATE = name("FlateDecode");

/** Copies the values of one document into another, only the entries of their shape. */
class Copier {
  private readonly from: PDFDocument;
  private readonly to: PDFDocument;
  /** What each reference became, by the shape it was read with. */
  private readonly copied = new Map<Kept, Map<PDFRef, PDFRef>>();
  constructor(from: PDFDocument, to: PDFDocument) {
    this.from = from;
    this.to = to;
  }

  /** Undefined when nothing of the value is kept. */
  value(value: PDFObject | undefined, shape: Kept): PDFObject | undefined {
    if (value instanceof PDFRef) return this.reference(value, shape);
    if (value instanceof PDFInvalidObject) throw new PdfRefused("a part of a page is not readable");
    if (isNames(shape))
      return value instanceof PDFName && shape.includes(value.decodeText()) ? value : undefined;
    if (
      value instanceof PDFName ||
      value instanceof PDFNumber ||
      value instanceof PDFBool ||
      value instanceof PDFString ||
      value instanceof PDFHexString
    )
      return value.clone();
    if (value instanceof PDFArray) {
      const list = PDFArray.withContext(this.to.context);
      for (const item of value.asArray()) list.push(this.value(item, shape) ?? PDFNull);
      return list;
    }
    if (shape === PLAIN) return undefined;
    if (shape === GROUP && !(value instanceof PDFDict && isTransparency(value))) return undefined;
    if (value instanceof PDFDict) return this.entries(value, shape);
    if (value instanceof PDFStream) return this.stream(value, shape);
    return undefined;
  }

  entries(value: PDFDict, shape: Shape): PDFDict {
    const dict = PDFDict.withContext(this.to.context);
    for (const [original, item] of value.entries()) {
      const key = original.decodeText();
      const inner = Object.hasOwn(shape, key) ? shape[key] : shape["*"];
      const kept = inner === undefined ? undefined : this.value(item, inner);
      if (kept) dict.set(original, kept);
    }
    return dict;
  }

  /**
   * No byte is written as it came: data without a filter is compressed, and data under filters gets one more compression in front of them. Its
   * own filters are neither run nor changed, so an image stays the same to the bit.
   */
  private stream(value: PDFStream, shape: Shape): PDFStream {
    const dict = this.entries(value.dict, shape);
    const given = value.dict.lookup(name("Filter"));
    const all =
      given instanceof PDFArray ? given.asArray().map((_, i) => given.lookup(i)) : [given];
    const filters = all.filter((f) => f instanceof PDFName);
    const values = value.dict.lookup(name("DecodeParms"));
    const each = values instanceof PDFArray ? values.asArray() : [values];
    const own = filters.map((_, i) => this.value(each[i], FILTER_VALUES) ?? PDFNull);
    const list = (first: PDFObject, others: PDFObject[]) => {
      const array = PDFArray.withContext(this.to.context);
      for (const item of [first, ...others]) array.push(item);
      return array;
    };
    dict.set(name("Filter"), filters.length ? list(FLATE, filters) : FLATE);
    if (own.some((v) => v !== PDFNull)) dict.set(name("DecodeParms"), list(PDFNull, own));
    // What is compressed already gains nothing from more work.
    const data = deflateSync(value.getContents(), { level: filters.length ? 1 : 6 });
    return PDFRawStream.of(dict, data);
  }

  /** Draws on a copied page, over its content, what a reader shows there. */
  draw(page: PDFDict, content: PDFStream[], shown: Shown[]): void {
    if (!shown.length) return;
    const { context } = this.to;
    const { open, content: cleaned } = readContent(content);
    const written = (text: string | Buffer) =>
      context.register(PDFRawStream.of(context.obj({ Filter: FLATE }), deflateSync(text)));
    // Dictionaries of its own: another page may share those it came with.
    const own = (value: PDFObject | undefined) => {
      const dict = PDFDict.withContext(context);
      if (value instanceof PDFDict) for (const [key, v] of value.entries()) dict.set(key, v);
      return dict;
    };
    const resources = own(page.lookup(name("Resources")));
    const drawings = own(resources.lookup(name("XObject")));
    const states = own(resources.lookup(name("ExtGState")));
    let marker: PDFName | undefined;
    let n = 0;
    /** A name that the page does not use. */
    const free = (dict: PDFDict, word: string) => {
      while (dict.has(name(`${word}${n}`))) n += 1;
      return name(`${word}${n}`);
    };
    let commands = "\n" + "Q ".repeat(open + 1) + "\n";
    for (const { appearance, matrix, highlight, marker: marks } of shown) {
      const copy = this.value(appearance, highlight ? UNGROUPED : APPEARANCE);
      const drawing = copy && context.lookup(copy);
      if (!copy || !(drawing instanceof PDFStream)) continue;
      drawing.dict.set(name("Subtype"), name("Form"));
      const known = free(drawings, "Shown");
      drawings.set(known, copy);
      if (marks && !marker)
        states.set((marker = free(states, "Marker")), context.obj({ BM: "Multiply" }));
      commands += drawCommand(matrix, known, marks ? marker : undefined);
    }
    if (marker) resources.set(name("ExtGState"), states);
    resources.set(name("XObject"), drawings);
    page.set(name("Resources"), resources);
    const before = page.get(name("Contents"));
    const list = before && context.lookup(before);
    const given = list instanceof PDFArray ? list.asArray() : before ? [before] : [];
    const parts = cleaned ? [written(cleaned)] : given;
    const contents = PDFArray.withContext(context);
    for (const part of [written("q\n"), ...parts, written(commands)]) contents.push(part);
    page.set(name("Contents"), contents);
  }

  private reference(ref: PDFRef, shape: Kept): PDFRef | undefined {
    let known = this.copied.get(shape);
    if (!known) this.copied.set(shape, (known = new Map<PDFRef, PDFRef>()));
    const before = known.get(ref);
    if (before) return before;
    const found = this.from.context.lookup(ref);
    if (!found) return undefined;
    // Known before its content is copied: a drawing may name itself.
    const copy = this.to.context.nextRef();
    known.set(ref, copy);
    this.to.context.assign(copy, this.value(found, shape) ?? PDFNull);
    return copy;
  }
}

const isNames = (shape: Kept): shape is readonly string[] => Array.isArray(shape);
const isTransparency = (group: PDFDict) => group.lookup(name("S")) === name("Transparency");

/** The streams of the content of a page. */
function contentOf(page: PDFDict): PDFStream[] {
  const contents = page.lookup(name("Contents"));
  const all =
    contents instanceof PDFArray
      ? contents.asArray().map((_, i) => contents.lookup(i))
      : [contents];
  return all.filter((s) => s instanceof PDFStream);
}

/**
 * The copy that may be stored. Throws when the file cannot be read, is encrypted, has no page or more than `maxPages`, or has a form that is
 * not drawn. The library works without a pause: its program does nothing else. It writes its objects one by one, which takes a third of the
 * time for a file of many small ones, for more bytes.
 */
export async function rebuildPdf(bytes: Uint8Array, maxPages: number): Promise<Uint8Array> {
  const from = await PDFDocument.load(bytes, {
    updateMetadata: false,
    parseSpeed: ParseSpeeds.Fastest,
  });
  const count = from.getPageCount();
  if (count < 1 || count > maxPages) throw new PdfRefused(`${count} pages`);
  refuseUndrawnForm(from);
  const to = await PDFDocument.create({ updateMetadata: false });
  const copier = new Copier(from, to);
  for (const page of from.getPages()) {
    const source = PDFDict.withContext(from.context);
    for (const key of Object.keys(PAGE)) {
      const value = INHERITED.has(key)
        ? page.node.getInheritableAttribute(name(key))
        : page.node.get(name(key));
      if (value) source.set(name(key), value);
    }
    const copy = to.addPage().node;
    // The entries of a new page of the library go first.
    for (const key of Object.keys(PAGE)) copy.delete(name(key));
    for (const [key, value] of copier.entries(source, PAGE).entries()) copy.set(key, value);
    if (!copy.get(name("MediaBox"))) copy.set(name("MediaBox"), to.context.obj(LETTER));
    copier.draw(copy, contentOf(source), shownOn(page));
  }
  return to.save({
    addDefaultPage: false,
    updateFieldAppearances: false,
    useObjectStreams: false,
    objectsPerTick: Infinity,
  });
}
