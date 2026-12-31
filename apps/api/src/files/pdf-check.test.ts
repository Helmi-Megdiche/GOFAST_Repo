import { deflateSync } from "node:zlib";
import PDFDocument from "pdfkit";
import { describe, expect, it } from "vitest";
import { PROVISIONAL } from "../provisional.ts";
import { pdfRefused } from "./pdf-check.ts";

// SEC9 (FE-05): a PDF that is encrypted, or carries a script or launch action, is refused at upload; honest papers are not.

const MB = 1024 * 1024;
const limits = PROVISIONAL.pdfCheck;
const refused = async (bytes: Buffer) => pdfRefused(bytes, limits);

type Part = string | Buffer;
const pdf = (...parts: Part[]) =>
  Buffer.concat(
    ["%PDF-1.7\n%âãÏÓ\n", ...parts, "\ntrailer <</Size 9/Root 1 0 R>>\nstartxref\n9\n%%EOF\n"].map(
      (p) => (typeof p === "string" ? Buffer.from(p, "latin1") : p),
    ),
  );
const object = (text: string, n = 1) => `${n} 0 obj\n${text}\nendobj\n`;
const stream = (keys: string, data: Buffer, n = 5) =>
  Buffer.concat([
    Buffer.from(`${n} 0 obj\n<<${keys}/Length ${data.length}>>\nstream\n`, "latin1"),
    data,
    Buffer.from("\nendstream\nendobj\n"),
  ]);
const flate = (keys: string, text: Part, n = 5) =>
  stream(
    `${keys}/Filter/FlateDecode`,
    deflateSync(typeof text === "string" ? Buffer.from(text, "latin1") : text),
    n,
  );
const packed = (text: string) => flate("/Type/ObjStm/N 1/First 4", `9 0 ${text}`);
/** Bytes that do not compress, the same at each run. */
const noise = (size: number) => {
  const out = Buffer.alloc(size);
  let x = 123_456_789;
  for (let i = 0; i < size; i += 1) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
};

const ACTIONS: [string, string][] = [
  ["a script", "<</S/JavaScript/JS(app.alert\\(1\\))>>"],
  ["a script, spaced", "<< /S /JavaScript /JS 7 0 R >>"],
  ["the key of a script alone", "<</Next<</JS <FEFF0061>>>>>"],
  ["a list of scripts", "<</Names<</JavaScript 7 0 R>>>>"],
  ["a launch", "<</S/Launch/F(a.txt)>>"],
  ["a script in hex spelling", "<</S/#4AavaScrip#74/J#53(1)>>"],
  ["the key in hex spelling, small letters", "<</#4a#53 (1)>>"],
  ["a launch in hex spelling", "<</S /L#61unch>>"],
];

describe("SEC9 a PDF that is refused", () => {
  it.each(ACTIONS)("SEC9: %s, in plain bytes", async (_, text) => {
    expect(await refused(pdf(object(text)))).toBe(true);
  });

  it.each(ACTIONS)("SEC9: %s, in a compressed object stream", async (_, text) => {
    expect(await refused(pdf(packed(text)))).toBe(true);
    expect(await refused(pdf(flate("/N 1/First 4", `9 0 ${text}`)))).toBe(true);
  });

  it("SEC9: an action in the last of many streams", async () => {
    const parts = Array.from({ length: 40 }, (_, i) => flate("", `BT (page ${i}) Tj ET`, 20 + i));
    expect(await refused(pdf(...parts))).toBe(false);
    expect(await refused(pdf(...parts, packed(ACTIONS[0]![1])))).toBe(true);
  });

  it("SEC9: an encrypted one, said by the trailer or by a cross-reference stream", async () => {
    expect(await refused(pdf(object("<</Type/Catalog>>"), "trailer <</Encrypt 8 0 R>>"))).toBe(
      true,
    );
    expect(await refused(pdf("trailer <</Encrypt<</Filter/Standard>>>>"))).toBe(true);
    expect(await refused(pdf(flate("/Type/XRef/Encrypt 8 0 R/W[1 2 1]", "\0\0\0\0")))).toBe(true);
    // Another name that starts the same way.
    expect(await refused(pdf(object("<</EncryptMetadata false>>")))).toBe(false);
  });

  it("SEC9: a compressed stream that is damaged or cut", async () => {
    const whole = deflateSync(Buffer.from("BT (abc) Tj ET".repeat(100)));
    expect(
      await refused(pdf(stream("/Filter/FlateDecode", whole.subarray(0, whole.length - 12)))),
    ).toBe(true);
    expect(await refused(pdf(stream("/Filter/FlateDecode", Buffer.from("not compressed"))))).toBe(
      true,
    );
    expect(await refused(pdf(stream("/Filter/FlateDecode", Buffer.alloc(0))))).toBe(false);
  });

  it("SEC9: an object stream that cannot be read: another filter, or a predictor", async () => {
    const keys = "/Type/ObjStm/N 1/First 4";
    expect(await refused(pdf(stream(`${keys}/Filter/LZWDecode`, noise(50))))).toBe(true);
    expect(
      await refused(pdf(stream(`${keys}/Filter[/ASCIIHexDecode/FlateDecode]`, Buffer.from("78>")))),
    ).toBe(true);
    expect(
      await refused(pdf(flate(`${keys}/DecodeParms<</Predictor 12/Columns 4>>`, "9 0 <<>>"))),
    ).toBe(true);
    expect(await refused(pdf(flate(keys, "9 0 <</A 1>>")))).toBe(false);
  });

  it("SEC9: one stream over its limit, all of them over theirs, too many of them", async () => {
    const zeros = (size: number) => flate("", Buffer.alloc(size, 32));
    expect(await refused(pdf(zeros(limits.streamBytes)))).toBe(false);
    expect(await refused(pdf(zeros(limits.streamBytes + 1)))).toBe(true);
    expect(
      await refused(pdf(...Array.from({ length: 3 }, () => zeros(limits.streamBytes - 9)))),
    ).toBe(true);
    const many = Array.from({ length: limits.totalBytes / limits.streamCost + 1 }, () =>
      flate("", "q Q"),
    );
    expect(await refused(pdf(...many))).toBe(true);
    expect(await refused(pdf(...many.slice(0, 2_000)))).toBe(false);
  });
});

describe("SEC9 a form template (XFA) with a script", () => {
  const template = (inside: string) =>
    `<template xmlns="http://www.xfa.org/schema/xfa-template/3.3/"><field>${inside}</field></template>`;
  const both = (xml: Part) => [
    pdf(flate("", xml)),
    pdf(stream("", typeof xml === "string" ? Buffer.from(xml) : xml)),
  ];

  it.each([
    ["its element", template('<event><script contentType="application/x-javascript">1</script>')],
    ["with a prefix", template("<t:script>1</t:script>")],
    ["after an open parenthesis", template("(<script\n>1</script>")],
    ["in two bytes a letter", Buffer.from(template("<t:script>1</t:script>"), "utf16le")],
  ])("SEC9: %s is refused, compressed or not", async (_, xml) => {
    for (const bytes of both(xml)) expect(await refused(bytes)).toBe(true);
  });

  it("SEC9: a template without a script is accepted", async () => {
    const xml = template("<caption>script :script </caption><scripts/><description>");
    for (const bytes of both(xml)) expect(await refused(bytes)).toBe(false);
  });
});

describe("SEC9 a PDF that is accepted", () => {
  const made = (draw: (doc: PDFKit.PDFDocument) => void, compress = true) =>
    new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ compress });
      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);
      draw(doc);
      doc.end();
    });

  it.each([true, false])(
    "SEC9: one of the library of the invoices, with an opening page, a link and an outline (compressed: %s)",
    async (compress) => {
      const bytes = await made((doc) => {
        const root = (doc as unknown as { _root: { data: Record<string, unknown> } })._root;
        root.data.OpenAction = [doc.page.dictionary, "Fit"];
        doc.text("Attestation d'assurance", {
          link: "https://exemple.tn/JS/page",
          underline: true,
        });
        doc.outline.addItem("Page 1");
        doc.addPage().text("Page 2");
      }, compress);
      expect(bytes.includes("/OpenAction")).toBe(true);
      expect(await refused(bytes)).toBe(false);
    },
  );

  it("SEC9: a form, and actions with no script", async () => {
    expect(
      await refused(
        pdf(
          object("<</Type/Catalog/AcroForm<</Fields[]>>/OpenAction<</S/GoTo/D[3 0 R/Fit]>>>>"),
          object("<</AA<</O<</S/Named/N/NextPage>>>>/JSomething 1/LaunchPad 2>>", 2),
          packed("<</S/URI/URI(https://exemple.tn/)>>"),
        ),
      ),
    ).toBe(false);
  });

  it("SEC9: a scanned page: an image bigger than the limit of the other streams", async () => {
    const image = flate(
      "/Type/XObject/Subtype/Image/Width 6000/Height 4000/ColorSpace/DeviceGray/BitsPerComponent 8",
      Buffer.alloc(limits.streamBytes + MB),
    );
    expect(await refused(pdf(image))).toBe(false);
    // Its bytes are not a page's: a damaged image is the reader's concern.
    expect(await refused(pdf(stream("/Subtype/Image/Filter/FlateDecode", noise(500))))).toBe(false);
    expect(await refused(pdf(stream("/Subtype/Image/Filter/DCTDecode", noise(4 * MB))))).toBe(
      false,
    );
    expect(await refused(pdf(stream("/Length1 900/Filter/FlateDecode", noise(500))))).toBe(false);
  });

  it("SEC9: the letters JS and /JS in the text of a page, compressed", async () => {
    const page = "BT (JS) Tj (/JS \\(1\\) (a) /JavaScript /Launch) Tj [(/JS 5)-20(x)] TJ ET";
    expect(await refused(pdf(flate("", page)))).toBe(false);
    expect(await refused(pdf(flate("/Type/XObject/Subtype/Form", page)))).toBe(false);
  });

  it("SEC9: words of a title or of a link, uncompressed", async () => {
    expect(await refused(pdf(object("<</Title(Cours HTML/JavaScript, JS et /JS)>>")))).toBe(false);
  });

  it("SEC9: a page packed by two filters is not read", async () => {
    expect(
      await refused(pdf(stream("/Filter[/ASCII85Decode/FlateDecode]", Buffer.from("GhVa~>")))),
    ).toBe(false);
  });
});

/** Files of 5 MB made to be slow. */
const slow = () => {
  const fill = (one: Buffer | string) => {
    const b = typeof one === "string" ? Buffer.from(one, "latin1") : one;
    return pdf(Buffer.alloc(5 * MB - 200, b));
  };
  return {
    "one stream full of parentheses": pdf(flate("", "(/JS 1".repeat(2_700_000))),
    "pages of texts": pdf(...[1, 2].map(() => flate("", "(/JavaScript )".repeat(1_100_000)))),
    "two streams at the limit": pdf(
      flate("", noise(1000).toString("latin1").repeat(16_000)),
      flate("", "/J".repeat(8_000_000)),
    ),
    "tiny streams": fill(flate("", "q")),
    "the word stream": fill("stream\n"),
    "objects never closed": fill("1 0 obj <<(stream\n"),
    parentheses: fill("("),
    slashes: fill("/"),
    spaces: fill(" "),
    "names and spaces": fill(`/JS${" ".repeat(500)}`),
    comments: fill("%\r"),
    noise: pdf(noise(5 * MB - 200)),
  };
};

describe("SEC9 the time of a check", () => {
  it("SEC9: the worst files of 5 MB end within a second or two", async () => {
    for (const [name, bytes] of Object.entries(slow())) {
      const from = performance.now();
      await refused(bytes);
      const ms = performance.now() - from;
      if (process.env.PDF_TIMES) console.info(name, bytes.length, Math.round(ms));
      // Many times what it takes, for a busy machine.
      expect(ms, name).toBeLessThan(5_000);
    }
  }, 60_000);

  it("SEC9: the loop of the API keeps turning during a check, also of several files sent together", async () => {
    const files = slow();
    const held = async (work: () => Promise<unknown>) => {
      let [longest, turns, last] = [0, 0, performance.now()];
      const timer = setInterval(() => {
        const now = performance.now();
        [longest, turns, last] = [Math.max(longest, now - last), turns + 1, now];
      }, 1);
      await work();
      longest = Math.max(longest, performance.now() - last);
      clearInterval(timer);
      return { longest, turns };
    };
    const cases: [string, Buffer[]][] = [
      ...Object.entries(files).map(([name, bytes]): [string, Buffer[]] => [name, [bytes]]),
      ["five together", Array.from({ length: 5 }, () => files["pages of texts"])],
    ];
    for (const [name, together] of cases) {
      const { longest, turns } = await held(() => Promise.all(together.map(refused)));
      if (process.env.PDF_TIMES) console.info("held", name, Math.round(longest), turns);
      // About ten times what it takes, for a busy machine.
      expect(longest, name).toBeLessThan(250);
      if (together[0] === files["pages of texts"]) expect(turns, name).toBeGreaterThan(5);
    }
  }, 60_000);
});
