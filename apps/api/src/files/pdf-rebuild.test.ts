import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { deflateSync, inflateSync } from "node:zlib";
import {
  decodePDFRawStream,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  type PDFObject,
  PDFRawStream,
  PDFStream,
} from "@cantoo/pdf-lib";
import PDFKit from "pdfkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoiceModel } from "../invoices/documents/model.ts";
import { render as renderInvoice } from "../invoices/documents/render.ts";
import { render as renderLabels } from "../merchants/labels/render.ts";
import { rebuildPdf } from "./pdf-rebuild.ts";

// SEC10 (FE-05, ESP-06, FE-06): the PDF that is stored holds the pages of the one received and nothing else.

const MAX_PAGES = 50;
// Large files on a machine that may be busy.
vi.setConfig({ testTimeout: 120_000 });
const rebuilt = async (bytes: Uint8Array) => Buffer.from(await rebuildPdf(bytes, MAX_PAGES));

// The library writes what it leaves out to the console.
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => void vi.restoreAllMocks());

// ---- files written by hand -----------------------------------------------------------------------------

type Part = string | Buffer;
const join = (...parts: Part[]) =>
  Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : p)));
const PAGE_TEXT = "BT /F1 12 Tf 20 20 Td (Bonjour) Tj ET";
const stream = (keys: string, data: Buffer, n: number, word = "stream\n") =>
  join(`${n} 0 obj\n<<${keys}/Length ${data.length}>>\n${word}`, data, "\nendstream\nendobj\n");
const flate = (text: Part) => deflateSync(join(text));
const hex = (data: Buffer) => join(data.toString("hex"), ">");
/** A document of one page. `catalog` and `page` are entries added to them; `parts` are more objects, before the page or after it. */
const file = (o: { catalog?: string; page?: string; parts?: Part[]; trailer?: string }) =>
  join(
    "%PDF-1.7\n%\xe2\xe3\xcf\xd3\n",
    `1 0 obj\n<</Type/Catalog/Pages 2 0 R${o.catalog ?? ""}>>\nendobj\n`,
    "2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1>>\nendobj\n",
    `3 0 obj\n<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Contents 4 0 R
      /Resources<</Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>>>${o.page ?? ""}>>\nendobj\n`,
    stream("", Buffer.from(PAGE_TEXT), 4),
    ...(o.parts ?? []),
    `trailer <</Root 1 0 R/Size 99${o.trailer ?? ""}>>\nstartxref\n0\n%%EOF\n`,
  );

const SCRIPT = "<</S/JavaScript/JS(app.alert\\(1\\))>>";
const LAUNCH = "<</S/Launch/F(a.txt)>>";
const OPEN = { catalog: "/OpenAction 9 0 R" };
const packed = (text: string) => `9 0 ${text}`;
const OBJECTS = "/Type/ObjStm/N 1/First 4";

/** Each kind of document that carries something else than pages. */
const KINDS: [string, Buffer][] = [
  ["a script at the opening", file({ catalog: `/OpenAction${SCRIPT}` })],
  ["a launch at the opening", file({ catalog: `/OpenAction${LAUNCH}` })],
  [
    "names in hex spelling",
    file({ catalog: "/#4fpenAction<</S/#4aavaScript/#4a#53(1)>>/A#41<</WC 9 0 R>>" }),
  ],
  ["a launch in hex spelling", file({ catalog: "/OpenAction<</S/L#61unch/F(a)>>" })],
  ["actions of the document and of a page", file({ page: `/AA<</O${SCRIPT}/C${LAUNCH}>>` })],
  ["a tree of scripts", file({ catalog: `/Names<</JavaScript<</Names[(a)${SCRIPT}]>>>>` })],
  [
    "a type of action in an object of its own",
    file({
      ...{ catalog: "/OpenAction<</S 9 0 R/F(a.txt)>>" },
      parts: ["9 0 obj/Launch endobj\n"],
    }),
  ],
  [
    "a comment and rare white space in an action",
    file({
      catalog: "/OpenAction 8 0 R",
      parts: ["8 0 obj<</S 9 0 R%\x80\x81\n\0/JS(1)>>endobj\n9 0 obj/JavaScript endobj\n"],
    }),
  ],
  [
    "an object stream",
    file({ ...OPEN, parts: [stream(`${OBJECTS}/Filter/FlateDecode`, flate(packed(SCRIPT)), 5)] }),
  ],
  [
    "an object stream with two filters",
    file({
      ...OPEN,
      parts: [
        stream(`${OBJECTS}/Filter[/ASCIIHexDecode/FlateDecode]`, hex(flate(packed(SCRIPT))), 5),
      ],
    }),
  ],
  [
    "an object stream with a predictor",
    file({
      ...OPEN,
      parts: [
        stream(
          `${OBJECTS}/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 60>>`,
          flate(join("\0", packed(LAUNCH).padEnd(60))),
          5,
        ),
      ],
    }),
  ],
  [
    "an object stream, a key written twice",
    file({
      ...OPEN,
      parts: [
        stream(`${OBJECTS}/Filter/FlateDecode/Filter/ASCIIHexDecode`, hex(join(packed(SCRIPT))), 5),
      ],
    }),
  ],
  [
    "an object stream, a key again in a dictionary of its own",
    file({
      ...OPEN,
      parts: [
        stream(
          `${OBJECTS}/X<</Filter/FlateDecode>>/Filter/ASCIIHexDecode`,
          hex(join(packed(SCRIPT))),
          5,
        ),
      ],
    }),
  ],
  [
    "an object stream, a comment in its dictionary",
    file({
      ...OPEN,
      parts: [stream(`${OBJECTS}%stream\n/Filter/ASCIIHexDecode`, hex(join(packed(SCRIPT))), 5)],
    }),
  ],
  [
    "an object stream, a long dictionary",
    file({
      ...OPEN,
      parts: [
        stream(
          `${OBJECTS}/X(${"a".repeat(17_000)})/Filter/ASCIIHexDecode`,
          hex(join(packed(SCRIPT))),
          5,
        ),
      ],
    }),
  ],
  [
    "an object stream, a short key",
    file({ ...OPEN, parts: [stream(`${OBJECTS}/F/FlateDecode`, flate(packed(SCRIPT)), 5)] }),
  ],
  [
    "an object stream, words before its data",
    file({
      ...OPEN,
      parts: [stream(`${OBJECTS}/Filter/FlateDecode`, flate(packed(SCRIPT)), 5, "stream abc\n")],
    }),
  ],
  [
    "an object stream, a comment before its data",
    file({
      ...OPEN,
      parts: [stream(`${OBJECTS}/Filter/FlateDecode`, flate(packed(SCRIPT)), 5, "stream%x\n")],
    }),
  ],
  [
    "an object stream, an object in a text",
    file({
      ...OPEN,
      parts: [
        stream(
          `${OBJECTS}/X(1 0 obj <</Subtype/Image>>%)/Filter/FlateDecode`,
          flate(packed(SCRIPT)),
          5,
        ),
      ],
    }),
  ],
  [
    "a cross-reference stream",
    join(
      file({ parts: [`9 0 obj${SCRIPT}endobj\n`] }),
      "1 0 obj<</Type/Catalog/Pages 2 0 R/OpenAction 9 0 R>>endobj\n",
      stream(
        "/Type/XRef/Size 10/W[1 2 1]/Root 1 0 R/Filter/FlateDecode",
        flate("\0".repeat(40)),
        10,
      ),
      "startxref\n0\n%%EOF\n",
    ),
  ],
  [
    "a second revision",
    join(
      file({}),
      `1 0 obj<</Type/Catalog/Pages 2 0 R/OpenAction${SCRIPT}>>endobj\n`,
      "trailer<</Root 1 0 R/Size 99/Prev 0>>\nstartxref\n0\n%%EOF\n",
    ),
  ],
  [
    "a form in XML",
    file({
      catalog: "/AcroForm<</Fields[]/XFA 9 0 R>>/NeedsRendering true",
      parts: [stream("", join("<template><script>1</script></template>"), 9)],
    }),
  ],
  [
    "attached files",
    file({
      catalog: "/Names<</EmbeddedFiles<</Names[(a)9 0 R]>>>>/AF[9 0 R]",
      page: "/AF[9 0 R]",
      parts: [
        "9 0 obj<</Type/Filespec/F(a.exe)/EF<</F 10 0 R>>>>endobj\n",
        stream("/Type/EmbeddedFile", Buffer.from("MZ"), 10),
      ],
    }),
  ],
  [
    "annotations and a link",
    file({
      page: `/Annots[<</Type/Annot/Subtype/Link/Rect[0 0 9 9]/A${LAUNCH}>>
        <</Type/Annot/Subtype/FileAttachment/Rect[0 0 9 9]/FS 9 0 R>>]`,
      parts: ["9 0 obj<</Type/Filespec/F(a.exe)>>endobj\n"],
    }),
  ],
  [
    "actions under the resources, the contents and the group of a page",
    file({
      page: `/Metadata 9 0 R/PieceInfo<</A${SCRIPT}>>/B[9 0 R]/Group<</S/Transparency/A${SCRIPT}>>
        /Resources<</Properties<</P<</A${SCRIPT}>>>>/XObject<</X 8 0 R/Y 9 0 R>>/Font<</F1<</A${LAUNCH}>>>>>>`,
      parts: [
        stream(
          `/Subtype/Form/BBox[0 0 9 9]/AA${SCRIPT}/OPI${LAUNCH}/Ref<</F(b.pdf)/Page 1>>/OC 9 0 R/F(c.bin)`,
          Buffer.from("q Q"),
          8,
        ),
        `9 0 obj${SCRIPT}endobj\n`,
      ],
    }),
  ],
];

// ---- reading a copy again ------------------------------------------------------------------------------

const PAGE_KEYS =
  "Type Parent Contents Resources MediaBox CropBox BleedBox TrimBox ArtBox Rotate UserUnit Group";
/** The entries that would say or reach an action, a form, an annotation, an attached file or a tree of names. */
const NEVER = new Set(
  "OpenAction AA A JS JavaScript Annots AcroForm XFA Names EmbeddedFiles AF EF FS Metadata PieceInfo OPI Ref Properties OC F".split(
    " ",
  ),
);
/** The names given to fonts and drawings are the page's own. */
const NAMED = new Set([
  "Font",
  "XObject",
  "ExtGState",
  "ColorSpace",
  "Pattern",
  "Shading",
  "CharProcs",
]);
const keysOf = (dict: PDFDict) => dict.keys().map((k) => k.decodeText());

function readEverything(value: PDFObject, own = false): void {
  if (value instanceof PDFArray) value.asArray().forEach((v) => readEverything(v));
  const dict = value instanceof PDFStream ? value.dict : value instanceof PDFDict ? value : null;
  for (const [name, inner] of dict?.entries() ?? []) {
    const key = name.decodeText();
    if (!own) expect(NEVER.has(key), key).toBe(false);
    if (key === "S") expect(["/Transparency", "/Alpha", "/Luminosity"]).toContain(String(inner));
    readEverything(inner, NAMED.has(key));
  }
}

/** Every byte of the copy, its streams inflated. */
function plainBytes(pdf: Buffer): string {
  let text = pdf.toString("latin1");
  for (const m of pdf.toString("latin1").matchAll(/(?<!end)stream\r?\n/g))
    try {
      text += inflateSync(pdf.subarray(m.index + m[0].length)).toString("latin1");
    } catch {
      // Another filter: read by the library above.
    }
  return text;
}

async function expectPagesOnly(copy: Buffer): Promise<PDFDocument> {
  const doc = await PDFDocument.load(copy, { updateMetadata: false, throwOnInvalidObject: true });
  expect(keysOf(doc.catalog).sort()).toEqual(["Pages", "Type"]);
  expect(doc.context.trailerInfo.Info).toBeUndefined();
  for (const page of doc.getPages())
    for (const key of keysOf(page.node)) expect(PAGE_KEYS.split(" ")).toContain(key);
  for (const [, object] of doc.context.enumerateIndirectObjects()) readEverything(object);
  expect(plainBytes(copy)).not.toMatch(
    /\/(?:JavaScript|JS|Launch|OpenAction|AA|Annots?|AcroForm|XFA|Names|EmbeddedFiles?|Filespec|EF|URI)\b/,
  );
  return doc;
}

/** The drawing commands of a page. */
function drawing(doc: PDFDocument, page: number): string {
  const contents = doc.getPage(page).node.Contents();
  const parts = contents instanceof PDFArray ? contents.asArray() : [contents];
  return parts
    .map((p) => doc.context.lookup(p) as PDFRawStream)
    .map((s) => Buffer.from(decodePDFRawStream(s).decode()).toString("latin1"))
    .join("\n");
}
/** The data of every font and image of a document; `copy`: under the compression that the copy adds in front. */
const drawnWith = (doc: PDFDocument, copy = false) =>
  doc.context
    .enumerateIndirectObjects()
    .flatMap(([, o]) => (o instanceof PDFRawStream ? [o] : []))
    .filter(
      (s) =>
        s.dict.has(PDFName.of("Length1")) ||
        s.dict.get(PDFName.of("Subtype")) === PDFName.of("Image"),
    )
    .map((s) => (copy ? inflateSync(s.getContents()) : s.getContents()))
    .map((data) => createHash("sha256").update(data).digest("hex"))
    .sort();

describe("SEC10 a PDF that carries more than pages", () => {
  it.each(KINDS)("SEC10: %s: only the page is in the copy", async (_, bytes) => {
    const copy = await expectPagesOnly(await rebuilt(bytes));
    expect(copy.getPageCount()).toBe(1);
    expect(copy.getPage(0).getSize()).toEqual({ width: 200, height: 100 });
    expect(drawing(copy, 0)).toBe(PAGE_TEXT);
  });

  it("SEC10: no data stands in the copy as it came, whatever its filters say", async () => {
    const text = "9 0 obj<</Type/Catalog/Pages 2 0 R>>endobj ".repeat(9);
    for (const filter of [
      "/Filter[]",
      "/Filter null",
      "/Filter/DCTDecode",
      "/Filter[/FlateDecode]",
    ]) {
      const bytes = file({
        page: "/Resources<</XObject<</I 9 0 R>>>>",
        parts: [stream(`/Subtype/Image${filter}`, Buffer.from(text), 9)],
      });
      const copy = await rebuilt(bytes);
      expect(copy.includes("0 obj<</Type/Catalog"), filter).toBe(false);
      expect(plainBytes(copy), filter).toContain(text);
    }
  });

  it("SEC10: the values of a filter stay with it", async () => {
    const image = async (keys: string) => {
      const bytes = file({
        page: "/Resources<</XObject<</I 9 0 R>>>>",
        parts: [
          stream(`/Subtype/Image${keys}`, Buffer.from("data"), 9),
          "8 0 obj<</K -1>>endobj\n",
        ],
      });
      const doc = await PDFDocument.load(await rebuilt(bytes));
      const found = doc.context
        .enumerateIndirectObjects()
        .flatMap(([, o]) =>
          o instanceof PDFRawStream && o.dict.has(PDFName.of("Subtype")) ? [o] : [],
        );
      const read = (key: string) =>
        String(found[0]!.dict.get(PDFName.of(key))).replaceAll(/\s+/g, " ");
      return [read("Filter"), read("DecodeParms")];
    };
    expect(await image("")).toEqual(["/FlateDecode", "undefined"]);
    expect(await image("/Filter/DCTDecode")).toEqual(["[ /FlateDecode /DCTDecode ]", "undefined"]);
    for (const given of [
      "/Filter/CCITTFaxDecode/DecodeParms<</K -1>>",
      "/Filter/CCITTFaxDecode/DecodeParms 8 0 R",
      "/Filter[/CCITTFaxDecode]/DecodeParms[<</K -1>>]",
    ])
      expect(await image(given)).toEqual([
        "[ /FlateDecode /CCITTFaxDecode ]",
        "[ null << /K -1 >> ]",
      ]);
    expect(
      await image("/Filter[/ASCII85Decode/CCITTFaxDecode]/DecodeParms[null<</K -1>>]"),
    ).toEqual(["[ /FlateDecode /ASCII85Decode /CCITTFaxDecode ]", "[ null null << /K -1 >> ]"]);
  });

  it("SEC10: a drawing is an image or a form, and a group is one of transparency", async () => {
    const copy = await rebuilt(
      file({
        page: "/Group<</S/Other/I true>>/Resources<</XObject<</I 9 0 R/G 10 0 R>>>>",
        parts: [
          stream("/Type/XObject/Subtype/PS", Buffer.from("showpage"), 9),
          stream("/Subtype/Form/Group 11 0 R", Buffer.from("q Q"), 10),
          "11 0 obj<</S/Transparency/I true>>endobj\n",
        ],
      }),
    );
    const doc = await expectPagesOnly(copy);
    expect(doc.getPage(0).node.has(PDFName.of("Group"))).toBe(false);
    expect(plainBytes(copy)).not.toMatch(/\/PS\b/);
    expect(plainBytes(copy)).toMatch(/\/Subtype \/Form/);
    expect(plainBytes(copy)).toMatch(/\/S \/Transparency/);
  });

  it("SEC10: the check of these tests sees what it looks for", async () => {
    for (const [, bytes] of KINDS) await expect(expectPagesOnly(bytes)).rejects.toThrow();
  });
});

describe("SEC10 a PDF that is refused", () => {
  const refused = (bytes: Uint8Array) => expect(rebuildPdf(bytes, MAX_PAGES)).rejects.toThrow();
  const pages = async (n: number) => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < n; i += 1) doc.addPage([100, 100]);
    return doc.save();
  };

  it("SEC10: no document, or half of one", async () => {
    await refused(Buffer.from("%PDF-1.7\n"));
    await refused(Buffer.from("%PDF-1.7\n1 0 obj<</Type/Catalog>>endobj trailer<</Root 1 0 R>>"));
    await refused(file({}).subarray(0, 90));
  });

  it("SEC10: an encrypted one", async () => {
    await refused(file({ trailer: "/Encrypt<</Filter/Standard/V 1/R 2/P -4/O(a)/U(b)>>" }));
    const made = new PDFKit({ userPassword: "x" });
    const chunks: Buffer[] = [];
    made.on("data", (c: Buffer) => chunks.push(c));
    made.text("Bonjour").end();
    await new Promise((resolve) => made.on("end", resolve));
    await refused(Buffer.concat(chunks));
  });

  it("SEC10: no page, or more pages than the limit", async () => {
    await refused(
      join(
        "%PDF-1.7\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>",
      ),
    );
    await expectPagesOnly(await rebuilt(await pages(MAX_PAGES)));
    await refused(await pages(MAX_PAGES + 1));
  });
});

describe("SEC10 an honest PDF", () => {
  async function expectSame(bytes: Uint8Array): Promise<PDFDocument> {
    const before = await PDFDocument.load(bytes, { updateMetadata: false });
    const after = await expectPagesOnly(await rebuilt(bytes));
    const sizes = (d: PDFDocument) => d.getPages().map((p) => [p.getSize(), p.getRotation()]);
    expect(sizes(after)).toEqual(sizes(before));
    for (let i = 0; i < before.getPageCount(); i += 1)
      expect(drawing(after, i)).toBe(drawing(before, i));
    expect(drawnWith(after, true)).toEqual(drawnWith(before));
    return after;
  }

  it("SEC10: printed by Chromium, with an image, a link and a text in Arabic", async () => {
    const bytes = readFileSync(new URL("fixtures/chromium-print.pdf", import.meta.url));
    const copy = await expectSame(bytes);
    // The letters can still be read: each font keeps the table that says them.
    const tables = (d: PDFDocument) =>
      d.context
        .enumerateIndirectObjects()
        .filter(([, o]) => o instanceof PDFDict && o.has(PDFName.of("ToUnicode"))).length;
    expect(tables(copy)).toBeGreaterThan(0);
    expect(tables(copy)).toBe(tables(await PDFDocument.load(bytes)));
  });

  it("SEC10: an invoice of the platform", async () => {
    const invoice: Parameters<typeof invoiceModel>[0] = {
      id: "00000000-0000-4000-8000-000000000001",
      number: "FAC-2026-0000001",
      issued_at: "2026-10-28T09:00:00.000Z",
      customer_id: "00000000-0000-4000-8000-000000000002",
      net_millimes: 8000,
      vat_millimes: 1520,
      stamp_millimes: null,
      total_millimes: 9520,
      due_millimes: 0,
      status: "paid",
      buyer: { name: "Client Fictif", address: "نهج ابن خلدون", tax_number: null },
      lines: [
        {
          order_id: "00000000-0000-4000-8000-000000000003",
          tracking_number: "FG-TEST-0001",
          kind: "freight",
          parcel_index: null,
          service: "express",
          net_millimes: 8000,
          vat_rate: null,
        },
      ],
      el_fatoora: { status: "notSent", ttn_reference: null, qr_payload: null, accepted_at: null },
    };
    for (const lang of ["fr", "ar"] as const)
      await expectSame(await renderInvoice(invoiceModel(invoice, lang)));
  });

  it("SEC10: a label of the platform", async () => {
    await expectSame(
      await renderLabels({
        lang: "ar",
        title: "ملصقات",
        recipient: "المستلم",
        documentDate: new Date("2026-11-02T09:00:00Z"),
        labels: [
          {
            name: "أمل ب.",
            phone: "+216 50 ••• 000",
            address: "Rue Ibn Khaldoun",
            landmark: null,
            city: "Tunis",
            barcode: "FG-7K4M-2QXP-1",
            count: null,
          },
        ],
      }),
    );
  });

  it("SEC10: a form keeps on its page what was typed", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([300, 200]);
    const form = doc.getForm();
    const name = form.createTextField("nom");
    name.setText("Karim Fictif");
    name.addToPage(page, { x: 20, y: 100, width: 200, height: 20 });
    form.createCheckBox("accord").addToPage(page, { x: 20, y: 50 });
    form.getCheckBox("accord").check();
    const copy = await expectPagesOnly(await rebuilt(await doc.save()));
    // The page draws two objects, and the text is in one of them.
    expect(drawing(copy, 0).match(/\/Shown\d Do\b/g)).toEqual(["/Shown0 Do", "/Shown1 Do"]);
    const typed = Buffer.from("Karim Fictif").toString("hex").toUpperCase();
    expect(
      copy.context
        .enumerateIndirectObjects()
        .some(
          ([, o]) =>
            o instanceof PDFRawStream &&
            o.dict.get(PDFName.of("Subtype")) === PDFName.of("Form") &&
            Buffer.from(decodePDFRawStream(o).decode()).toString("latin1").includes(typed),
        ),
    ).toBe(true);
  });

  it("SEC10: a scan: one image near 5 MB stays the same to the bit", async () => {
    let x = 123_456_789;
    const noise = Buffer.from(
      Array.from(
        { length: 4_900_000 },
        () => ((x = (x * 1_103_515_245 + 12_345) & 0x7fffffff), x >> 16),
      ),
    );
    const image = stream(
      "/Type/XObject/Subtype/Image/Width 1400/Height 3500/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode",
      deflateSync(noise),
      9,
    );
    const bytes = file({ page: "/Resources<</XObject<</I 9 0 R>>>>", parts: [image] });
    const copy = await rebuilt(bytes);
    // What the compression in front of it costs.
    expect(copy.length).toBeLessThan(bytes.length + 3_000);
    const doc = await PDFDocument.load(copy);
    expect(drawnWith(doc, true)).toEqual(drawnWith(await PDFDocument.load(bytes)));
  });

  it("SEC10: a page keeps the name its content gives to a font, whatever its letters", async () => {
    const font = "/A#23x<</Type/Font/Subtype/Type1/BaseFont/Courier>>";
    const copy = await rebuilt(file({ page: `/Resources<</Font<<${font}>>>>` }));
    const fonts = (await PDFDocument.load(copy)).getPage(0).node.Resources()!;
    expect(fonts.lookup(PDFName.of("Font"), PDFDict).has(PDFName.of("A#23x"))).toBe(true);
  });

  it("SEC10: 30,000 small objects: copied without a pause, each object written by itself", async () => {
    const [pages, each] = [50, 300];
    const parts: Part[] = [];
    const kids: string[] = [];
    let n = 10;
    const object = (text: string) => (parts.push(`${n} 0 obj${text}endobj\n`), `${n++} 0 R`);
    for (let p = 0; p < pages; p += 1) {
      const states = Array.from({ length: each }, (_, i) => {
        const dash = object(`[[${i} ${p}]0]`);
        return `/G${i} ${object(`<</Type/ExtGState/LW ${i}/D ${dash}>>`)}`;
      });
      kids.push(
        object(`<</Type/Page/Parent 2 0 R/Resources<</ExtGState<<${states.join("")}>>>>>>`),
      );
    }
    const bytes = join(
      "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n",
      `2 0 obj<</Type/Pages/Kids[${kids.join(" ")}]/Count ${pages}/MediaBox[0 0 300 400]>>endobj\n`,
      ...parts,
      "trailer<</Root 1 0 R>>",
    );
    // The two causes of the speed. The library pauses with timers, about 1,500 of them for this file; packing objects takes most of the rest.
    const pauses = vi.spyOn(globalThis, "setTimeout");
    const copy = await rebuilt(bytes);
    expect(pauses).not.toHaveBeenCalled();
    expect(plainBytes(copy)).not.toMatch(/\/ObjStm\b/);
    const doc = await PDFDocument.load(copy);
    expect(doc.context.enumerateIndirectObjects().length).toBeGreaterThan(30_000);
  });

  it("SEC10: the size, the turn and the fonts said once for all pages stay", async () => {
    const bytes = join(
      "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n",
      "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 300 400]/Rotate 90/Resources<</Font<</A 5 0 R>>>>>>endobj\n",
      "3 0 obj<</Type/Page/Parent 2 0 R/Contents 4 0 R>>endobj\n",
      stream("", Buffer.from("BT /A 9 Tf (x) Tj ET"), 4),
      "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>",
    );
    const copy = await expectPagesOnly(await rebuilt(bytes));
    const page = copy.getPage(0);
    expect([page.getSize(), page.getRotation().angle]).toEqual([{ width: 300, height: 400 }, 90]);
    const fonts = page.node.Resources()!.lookup(PDFName.of("Font"), PDFDict);
    expect(fonts.lookup(PDFName.of("A"), PDFDict).get(PDFName.of("BaseFont"))).toBe(
      PDFName.of("Helvetica"),
    );
  });
});
