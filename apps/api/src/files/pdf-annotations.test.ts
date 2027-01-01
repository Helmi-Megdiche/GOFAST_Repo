import { deflateSync, inflateSync } from "node:zlib";
import {
  degrees,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  type PDFRawStream,
  PDFStream,
} from "@cantoo/pdf-lib";
import { describe, expect, it } from "vitest";
import { PdfRefused, readContent } from "./pdf-annotations.ts";
import { rebuildPdf } from "./pdf-rebuild.ts";

// SEC10 (FE-05, ESP-06, FE-06): what a reader shows over a page is drawn on the page of the copy, at the same place.

type Annotation = Record<string, unknown>;
const RED = "1 0 0 rg 0 0 10 10 re f";

/** One page of 200 x 100 with these annotations. `N`: the box and the matrix of its appearance; `states`: a set of them. */
async function page(
  annotations: (Annotation & {
    N?: { BBox?: number[]; Matrix?: number[]; Group?: Annotation; text?: string } | null;
    states?: string[];
  })[],
  o: { rotate?: number; content?: string; form?: Annotation } = {},
): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const { context } = doc;
  const sheet = doc.addPage([200, 100]);
  if (o.rotate) sheet.setRotation(degrees(o.rotate));
  sheet.node.set(
    PDFName.of("Contents"),
    context.register(context.stream(o.content ?? "q 1 0 0 1 5 5 cm Q")),
  );
  const drawing = (n: NonNullable<(typeof annotations)[number]["N"]>, text: string) =>
    context.register(
      context.stream(text, {
        ...{ Type: "XObject", Subtype: "Form" },
        ...(n.BBox ? { BBox: n.BBox } : {}),
        ...(n.Matrix ? { Matrix: n.Matrix } : {}),
        ...(n.Group ? { Group: n.Group } : {}),
      } as never),
    );
  const list = annotations.map(({ N = { BBox: [0, 0, 10, 10] }, states, ...rest }) =>
    context.register(
      context.obj({
        ...{ Type: "Annot", Subtype: "Stamp", Rect: [20, 30, 60, 50], F: 4 },
        ...rest,
        ...(N && {
          AP: {
            N: states
              ? Object.fromEntries(states.map((s) => [s, drawing(N, `% ${s}\n${RED}`)]))
              : drawing(N, N.text ?? RED),
          },
        }),
      } as never),
    ),
  );
  sheet.node.set(PDFName.of("Annots"), context.obj(list));
  if (o.form) doc.catalog.set(PDFName.of("AcroForm"), context.obj({ Fields: list, ...o.form }));
  return doc.save({ updateFieldAppearances: false });
}

const text = (s: PDFStream) => inflateSync((s as PDFRawStream).getContents()).toString("latin1");
/** What the copy draws after the content of its page, and the drawings it names. */
async function drawn(bytes: Uint8Array) {
  const doc = await PDFDocument.load(await rebuildPdf(bytes, 50));
  const { node } = doc.getPage(0);
  expect(node.has(PDFName.of("Annots"))).toBe(false);
  expect(doc.catalog.has(PDFName.of("AcroForm"))).toBe(false);
  const contents = node.Contents();
  const parts =
    contents instanceof PDFArray
      ? contents.asArray().map((p) => text(doc.context.lookup(p) as PDFStream))
      : [];
  const commands = (parts.at(-1) ?? "")
    .trim()
    .split("\n")
    .filter((l) => l.startsWith("q "));
  const drawings = node.Resources()?.lookup(PDFName.of("XObject"));
  const shown = commands.map((c) => {
    const name = PDFName.of(/\/(\S+) Do/.exec(c)![1]!);
    const found = (drawings as unknown as { lookup(n: PDFName): PDFStream }).lookup(name);
    expect(found.dict.get(PDFName.of("Subtype"))).toBe(PDFName.of("Form"));
    return text(found);
  });
  return {
    commands,
    shown,
    parts,
    matrix: commands.map((c) => /q (?:\S+ gs )?(.*) cm/.exec(c)![1]),
  };
}
const refused = (bytes: Promise<Uint8Array>) =>
  expect(bytes.then((b) => rebuildPdf(b, 50))).rejects.toThrow(PdfRefused);

describe("SEC10 the place of an appearance", () => {
  it.each([
    ["its box fills the rectangle", {}, "4 0 0 2 20 30"],
    ["a rectangle written from another corner", { Rect: [60, 50, 20, 30] }, "4 0 0 2 20 30"],
    ["a box that starts elsewhere", { N: { BBox: [5, 5, 15, 25] } }, "4 0 0 1 0 25"],
    [
      "turned by its own matrix",
      { N: { BBox: [0, 0, 10, 20], Matrix: [0, 1, -1, 0, 0, 0] } },
      "2 0 0 2 60 30",
    ],
    ["a box without a width", { N: { BBox: [0, 0, 0, 10] } }, "1 0 0 2 20 30"],
  ])("SEC10: %s", async (_, annotation, matrix) => {
    expect((await drawn(await page([annotation]))).matrix).toEqual([matrix]);
  });

  it("SEC10: one that does not turn with its page stays upright at its upper left corner", async () => {
    const upright = { F: 4 | 16 };
    expect((await drawn(await page([{}], { rotate: 90 }))).matrix).toEqual(["4 0 0 2 20 30"]);
    expect((await drawn(await page([upright], { rotate: 90 }))).matrix).toEqual(["0 4 -2 0 40 50"]);
    expect((await drawn(await page([upright]))).matrix).toEqual(["4 0 0 2 20 30"]);
  });
});

describe("SEC10 what is drawn", () => {
  it("SEC10: every kind that a reader shows, in its order; not the small window of a note", async () => {
    const kinds = ["Widget", "FreeText", "Ink", "Stamp", "Popup", "Highlight", "Text"];
    const bytes = await page(
      kinds.map((k) => ({ Subtype: k, N: { BBox: [0, 0, 1, 1], text: `% ${k}` } })),
    );
    expect((await drawn(bytes)).shown).toEqual(
      kinds.filter((k) => k !== "Popup").map((k) => `% ${k}`),
    );
  });

  it("SEC10: what is hidden stays hidden: Hidden, NoView, no size, Invisible for a kind no reader knows", async () => {
    for (const hidden of [
      { F: 2 },
      { F: 32 },
      { Subtype: "Other", F: 1 },
      { Rect: [20, 30, 20, 30] },
    ])
      expect((await drawn(await page([hidden, {}]))).shown, JSON.stringify(hidden)).toEqual([RED]);
  });

  it("SEC10: the Invisible flag hides no standard kind", async () => {
    for (const Subtype of ["FreeText", "Widget", "Stamp", "Caret"])
      expect((await drawn(await page([{ Subtype, F: 1 }]))).shown, Subtype).toEqual([RED]);
  });

  it("SEC10: the state of a box says which drawing of the set", async () => {
    const box = { Subtype: "Widget", FT: "Btn", states: ["Yes", "Off"] };
    const shown = async (over: Annotation) =>
      (await drawn(await page([{ ...box, ...over }]))).shown;
    expect(await shown({ AS: "Yes", V: "Yes" })).toEqual([`% Yes\n${RED}`]);
    expect(await shown({ AS: "Off" })).toEqual([`% Off\n${RED}`]);
    expect(await shown({ AS: "Off", states: ["Yes"] })).toEqual([]);
    // Without a state it is read as Off.
    expect(await shown({})).toEqual([`% Off\n${RED}`]);
    // Its set has a value, which names another box.
    expect(await shown({ Parent: { V: "Other" } })).toEqual([`% Off\n${RED}`]);
  });

  it("SEC10: the content of the page cannot move what is drawn over it", async () => {
    const open = await drawn(await page([{}], { content: "q 2 0 0 2 9 9 cm q" }));
    expect(open.parts[0]).toBe("q\n");
    expect(open.parts.at(-1)!.trim().split("\n")[0]!.trim()).toBe("Q Q Q");
    // One that closes more than it opened: a reader passes over what is in surplus, so it closes nothing in the copy either.
    const closed = await drawn(await page([{}], { content: "Q 2 0 0 2 9 9 cm Q Q q Q (Q) Tj" }));
    expect(closed.parts.map((p) => p.trim())).toEqual([
      "q",
      "2 0 0 2 9 9 cm     q Q (Q) Tj",
      `Q \nq 4 0 0 2 20 30 cm /Shown0 Do Q`,
    ]);
  });

  it("SEC10: a content that ends inside a text or an image is refused when something is drawn over it", async () => {
    for (const content of [
      ...["BT (a) Tj", "BI /W 1 ID abc", "BI /W 1", "(a", "<41", "[(a)", "/P <</A 1"],
      // Closed by the end of something else, or by nothing.
      ...["[ >>", "/P << ]", "[ << ] >>", "1 ]", ">>"],
      // A command inside a value or the keys of an image.
      ...["[ q ] Q .5 0 0 .5 0 0 cm", "/P <</A 1 q >> BDC Q", "BT [ET]", "BI q ID abc EI Q"],
      // The end of an image is not sure enough to take a command away after it.
      "BI /W 1 ID abc EI Q",
    ]) {
      await refused(page([{}], { content }));
      expect((await drawn(await page([], { content }))).shown).toEqual([]);
    }
  });

  it("SEC10: a content that cannot be read whole is refused when something is drawn over it", async () => {
    const contents: [string, Buffer, object][] = [
      ["cut", deflateSync("0 g ".repeat(500)).subarray(0, 12), { Filter: "FlateDecode" }],
      ["a filter that is not read", Buffer.from("q"), { Filter: "Crypt" }],
      [
        "a predictor",
        deflateSync("\0q"),
        { Filter: "FlateDecode", DecodeParms: { Predictor: 12, Columns: 1 } },
      ],
    ];
    const over = async (annotations: Annotation[], data: Buffer, keys: object) => {
      const doc = await PDFDocument.load(await page(annotations));
      const { node } = doc.getPage(0);
      const part = doc.context.register(doc.context.stream(data, keys as never));
      // One part among others.
      const whole = doc.context.register(doc.context.stream("q"));
      node.set(PDFName.of("Contents"), doc.context.obj([whole, part]));
      return doc.save({ updateFieldAppearances: false });
    };
    for (const [, data, keys] of contents) {
      await refused(over([{}], data, keys));
      expect(await rebuildPdf(await over([], data, keys), 50)).toBeInstanceOf(Uint8Array);
    }
    // An empty one is whole.
    expect(
      (await drawn(await over([{}], Buffer.alloc(0), { Filter: "FlateDecode" }))).shown,
    ).toEqual([RED]);
  });

  it("SEC10: the text stays readable under a highlight that does not say how it mixes", async () => {
    const [plain, other] = (await drawn(await page([{ Subtype: "Highlight" }, {}]))).commands;
    expect(plain).toBe("q /Marker0 gs 4 0 0 2 20 30 cm /Shown0 Do Q");
    expect(other).toBe("q 4 0 0 2 20 30 cm /Shown1 Do Q");
  });

  it("SEC10: a highlight is drawn without a group of its own, another drawing keeps it", async () => {
    const Group = { S: "Transparency" };
    const groups = async (Subtype: string) => {
      const bytes = await page([{ Subtype, N: { BBox: [0, 0, 10, 10], Group } }]);
      const doc = await PDFDocument.load(await rebuildPdf(bytes, 50));
      const drawings = doc.getPage(0).node.Resources()!.lookup(PDFName.of("XObject"), PDFDict);
      return drawings.lookup(PDFName.of("Shown0"), PDFStream).dict.has(PDFName.of("Group"));
    };
    expect(await groups("Highlight")).toBe(false);
    expect(await groups("Stamp")).toBe(true);
  });

  it("SEC10: a page without annotations keeps its content as one stream", async () => {
    expect((await drawn(await page([]))).parts).toEqual([]);
  });
});

describe("SEC10 a form that cannot be drawn as its sender saw it is refused", () => {
  const field = { Subtype: "Widget", N: null };
  it("SEC10: one that leaves its drawings to the reader", async () => {
    await refused(page([{}], { form: { NeedAppearances: true } }));
    expect((await drawn(await page([{}], { form: { NeedAppearances: false } }))).shown).toEqual([
      RED,
    ]);
  });

  it("SEC10: a field with a value and no drawing", async () => {
    for (const V of ["Yes", 7, ["a"], { Type: "Sig" }]) await refused(page([{ ...field, V }]));
    // The value may be said by the field above.
    await refused(page([{ ...field, Parent: { V: "Yes" } }]));
  });

  it("SEC10: a box without a state whose value names one of its drawings: readers do not agree on it", async () => {
    const box = { ...field, N: undefined, states: ["Yes"], V: "Yes" };
    await refused(page([box]));
    await refused(page([{ ...box, FT: "Btn" }]));
    await refused(page([{ ...box, FT: "Btn", states: ["Yes", "Off"] }]));
    const kid = { ...field, N: undefined, Parent: { FT: "Btn", V: "Two" } };
    await refused(
      page([
        { ...kid, states: ["One", "Off"] },
        { ...kid, states: ["Two", "Off"] },
      ]),
    );
    // Only the ticked one of the set has its state.
    const set = page([
      { ...kid, states: ["One", "Off"] },
      { ...kid, states: ["Two", "Off"], AS: "Two" },
    ]);
    expect((await drawn(await set)).shown).toEqual([`% Off\n${RED}`, `% Two\n${RED}`]);
  });

  it("SEC10: a value written as a text names a drawing as a name does, by its place in the list of options too", async () => {
    const { PDFString } = await import("@cantoo/pdf-lib");
    const [yes, zero, red] = ["Yes", "0", "Red"].map((t) => PDFString.of(t));
    const box = { ...field, N: undefined, FT: "Btn", states: ["Yes", "Off"] };
    await refused(page([{ ...box, V: yes }]));
    await refused(page([{ ...box, Parent: { V: yes } }]));
    const Opt = [red, PDFString.of("Blue")];
    const first = { ...box, states: ["0", "Off"] };
    const second = { ...box, states: ["1", "Off"] };
    await refused(page([{ ...first, Parent: { V: zero, Opt } }]));
    await refused(page([{ ...first, Parent: { V: red, Opt } }]));
    // It names another box, or none.
    for (const V of [red, PDFString.of("Off")])
      expect((await drawn(await page([{ ...second, Parent: { V, Opt } }]))).shown).toEqual([
        `% Off\n${RED}`,
      ]);
    // With its state there is no doubt.
    expect((await drawn(await page([{ ...box, V: yes, AS: "Yes" }]))).shown).toEqual([
      `% Yes\n${RED}`,
    ]);
  });

  it("SEC10: a button without a state that has a ticked drawing only, whatever its value", async () => {
    const box = { ...field, N: undefined, FT: "Btn", states: ["Yes"] };
    for (const over of [{}, { V: "Off" }, { V: "Other" }])
      await refused(page([{ ...box, ...over }]));
    expect((await drawn(await page([{ ...box, AS: "Off" }]))).shown).toEqual([]);
  });

  it("SEC10: a choice said by its place in the list only", async () => {
    await refused(page([{ ...field, FT: "Ch", I: [1] }]));
    for (const over of [{ I: [] }, { I: [1], N: undefined }, { I: [1], FT: "Tx" }])
      expect((await drawn(await page([{ ...field, FT: "Ch", ...over }]))).shown).toEqual(
        "N" in over ? [RED] : [],
      );
  });

  it("SEC10: a text or a choice with a value is never excused by a state", async () => {
    for (const FT of ["Tx", "Ch"]) {
      const text = { ...field, FT, V: ["a"] };
      await refused(page([text]));
      await refused(page([{ ...text, AS: "Off" }]));
      await refused(page([{ ...text, N: undefined, states: [] }]));
      await refused(page([{ ...text, N: undefined, states: ["Off"], AS: "Off" }]));
    }
  });

  it.each(["FreeText", "Ink", "Stamp", "Line", "Square", "Circle", "Polygon", "PolyLine"])(
    "SEC10: what a person wrote or drew without a drawing of it (%s)",
    async (Subtype) => {
      await refused(page([{ Subtype, N: null }]));
      // A flat line has a rectangle without a height.
      await refused(page([{ Subtype, N: null, Rect: [20, 30, 60, 30] }]));
      // Hidden, it shows nothing.
      expect((await drawn(await page([{ Subtype, N: null, F: 2 }]))).shown).toEqual([]);
    },
  );

  it("SEC10: not a link, a note's icon or window, nor a marked text without a drawing", async () => {
    const kinds = ["Link", "Popup", "Text", "Highlight", "Underline", "StrikeOut", "Squiggly"];
    const bytes = await page(kinds.map((Subtype) => ({ Subtype, N: null })));
    expect((await drawn(bytes)).shown).toEqual([]);
  });

  it("SEC10: not a field that is empty, hidden or shows nothing by itself", async () => {
    for (const over of [
      {},
      { V: "Off" },
      { V: [] },
      { V: "Yes", F: 2 },
      { V: "Yes", AS: "Off", FT: "Btn" },
    ])
      expect((await drawn(await page([{ ...field, ...over }]))).shown).toEqual([]);
    // A signature that shows nothing on the page.
    const signature = { ...field, V: { Type: "Sig" }, Rect: [0, 0, 0, 0] };
    expect((await drawn(await page([signature]))).shown).toEqual([]);
  });
});

it("SEC10: the states a content leaves open", async () => {
  const { context } = await PDFDocument.create();
  const open = (content: string) => readContent([context.stream(content)]).open;
  expect(open("")).toBe(0);
  expect(open("q q Q")).toBe(1);
  expect(open("q")).toBe(1);
  expect(open("Q Q Q q")).toBe(1);
  expect(open("(q \\) q (q) q) Tj [(q)] TJ % q q\nq/q gs /Q Do")).toBe(1);
  expect(open("q <51> Tj [<71>] TJ /P <</A [1]/B <71>>> BDC ID Q")).toBe(0);
  expect(open("q BI /W 1 ID q q EIq q EI Q BT ET")).toBe(0);
});
