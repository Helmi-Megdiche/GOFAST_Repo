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
} from "@cantoo/pdf-lib";

/**
 * SEC10 (FE-05, ESP-06, FE-06), PROVISIONAL (cahier silent): the PDF that is stored is a rebuilt copy, a new document that holds the pages
 * of the one received: their size, their content and what draws it (fonts, images, colours). Everything else stays behind: actions, forms,
 * annotations, attached files, names, metadata. What is typed in a form is drawn on its page first.
 *
 * The copy takes only the entries listed here, so an entry nobody thought of is not in it. It draws every layer of the document. Not kept
 * either: the settings of a printing press (halftones, transfer curves).
 */
type Shape = { readonly [key: string]: Shape | null };

/** Plain values only: names, numbers, texts and lists of them. */
const PLAIN = null;
const plain = (keys: string): Shape =>
  Object.fromEntries(keys.split(" ").map((key) => [key, PLAIN]));

/** A stream of which only the data counts. */
const DATA: Shape = {};
const self = (keys: Shape, ...again: string[]): Shape => {
  const shape: Record<string, Shape | null> = { ...keys };
  for (const key of again) shape[key] = shape;
  return shape;
};

/** Read by the filter of a stream, whatever the stream is. */
const FILTER: Shape = {
  Filter: PLAIN,
  DecodeParms: {
    ...plain("Predictor Colors BitsPerComponent Columns EarlyChange K EndOfLine EncodedByteAlign"),
    ...plain("Rows EndOfBlock BlackIs1 DamagedRowsBeforeError ColorTransform"),
    JBIG2Globals: DATA,
  },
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

const RESOURCES: Record<string, Shape | null> = { ProcSet: PLAIN };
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
const GROUP: Shape = { ...plain("Type S I K"), CS: COLOR };
/** Images and drawings. */
const XOBJECT = self(
  {
    ...plain("Type Subtype Name Width Height BitsPerComponent Intent ImageMask Decode Interpolate"),
    ...plain("SMaskInData Matte FormType BBox Matrix"),
    ColorSpace: COLOR,
    Group: GROUP,
    Resources: RESOURCES,
  },
  "Mask",
  "SMask",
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

/** The file cannot be rebuilt: it is refused like a type that is not accepted. */
export class PdfRefused extends Error {}

/** Copies the values of one document into another, only the entries of their shape. */
class Copier {
  private readonly from: PDFDocument;
  private readonly to: PDFDocument;
  /** What each reference became, by the shape it was read with. */
  private readonly copied = new Map<Shape | null, Map<PDFRef, PDFRef>>();
  constructor(from: PDFDocument, to: PDFDocument) {
    this.from = from;
    this.to = to;
  }

  /** Undefined when nothing of the value is kept. */
  value(value: PDFObject | undefined, shape: Shape | null): PDFObject | undefined {
    if (value instanceof PDFRef) return this.reference(value, shape);
    if (value instanceof PDFInvalidObject) throw new PdfRefused("a part of a page is not readable");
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
    if (value instanceof PDFDict) return this.entries(value, shape);
    if (value instanceof PDFStream) return this.stream(value, shape);
    return undefined;
  }

  entries(value: PDFDict, shape: Shape): PDFDict {
    const dict = PDFDict.withContext(this.to.context);
    for (const [name, item] of value.entries()) {
      const key = name.decodeText();
      const inner = Object.hasOwn(shape, key) ? shape[key] : shape["*"];
      const kept = inner === undefined ? undefined : this.value(item, inner);
      if (kept) dict.set(PDFName.of(key), kept);
    }
    return dict;
  }

  private stream(value: PDFStream, shape: Shape): PDFStream {
    const data = value.getContents();
    const dict = this.entries(value.dict, { ...shape, ...FILTER });
    if (dict.has(PDFName.of("Filter"))) return PDFRawStream.of(dict, data);
    dict.delete(PDFName.of("DecodeParms"));
    dict.set(PDFName.of("Filter"), PDFName.of("FlateDecode"));
    return PDFRawStream.of(dict, new Uint8Array(deflateSync(data)));
  }

  private reference(ref: PDFRef, shape: Shape | null): PDFRef | undefined {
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

/** Draws what the fields of the form show on their pages. One that cannot be drawn is left out, the others are not. */
function drawForm(document: PDFDocument): void {
  if (!document.catalog.get(PDFName.of("AcroForm"))) return;
  try {
    const form = document.getForm();
    try {
      form.updateFieldAppearances();
    } catch {
      // A text the standard fonts cannot write: the fields that have a drawing keep it.
    }
    form.flatten({ updateFieldAppearances: false });
  } catch {
    // The pages are copied without the form.
  }
}

/** The copy that may be stored. Throws when the file cannot be read, is encrypted, has no page or more than `maxPages`. */
export async function rebuildPdf(bytes: Uint8Array, maxPages: number): Promise<Uint8Array> {
  const from = await PDFDocument.load(bytes, { updateMetadata: false });
  const count = from.getPageCount();
  if (count < 1 || count > maxPages) throw new PdfRefused(`${count} pages`);
  drawForm(from);
  const to = await PDFDocument.create({ updateMetadata: false });
  const copier = new Copier(from, to);
  for (const page of from.getPages()) {
    const source = PDFDict.withContext(from.context);
    for (const key of Object.keys(PAGE)) {
      const name = PDFName.of(key);
      const value = INHERITED.has(key)
        ? page.node.getInheritableAttribute(name)
        : page.node.get(name);
      if (value) source.set(name, value);
    }
    const copy = to.addPage().node;
    // The entries of a new page of the library go first.
    for (const key of Object.keys(PAGE)) copy.delete(PDFName.of(key));
    for (const [key, value] of copier.entries(source, PAGE).entries()) copy.set(key, value);
    if (!copy.get(PDFName.of("MediaBox"))) copy.set(PDFName.of("MediaBox"), to.context.obj(LETTER));
  }
  return to.save({ addDefaultPage: false, updateFieldAppearances: false });
}
