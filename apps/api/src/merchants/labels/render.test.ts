import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import { render } from "./render.ts";
import type { Label, LabelsModel } from "./model.ts";

// PRO-06: the model becomes a PDF, whose drawing commands are read back.
const label: Label = {
  name: "Amel B.",
  phone: "+216 50 ••• 000",
  address: "Rue Ibn Khaldoun",
  landmark: "près de la pharmacie",
  city: "Tunis",
  barcode: "FG-7K4M-2QXP-1",
  count: null,
};
const model = (labels: Label[], lang: LabelsModel["lang"] = "fr"): LabelsModel => ({
  lang,
  title: "Étiquettes",
  recipient: "Destinataire",
  documentDate: new Date("2026-11-02T09:00:00Z"),
  labels,
});
const pages = (pdf: Buffer) => pdf.toString("latin1").match(/\/Type \/Page\b/g)?.length;

const PAGE = { width: 297.64, height: 419.53, margin: 18 };
/** The bars start here (points from the top). */
const BARS_TOP = 303;

/** What the first page draws, in points from the top left: the start of each text run and each filled rectangle. */
function drawn(pdf: Buffer) {
  const source = pdf.toString("latin1");
  let page = "";
  for (const m of source.matchAll(/stream\n/g)) {
    try {
      const body = inflateSync(pdf.subarray(m.index + 7)).toString("latin1");
      if (/ re\n/.test(body) && / Tm\n/.test(body)) {
        page = body;
        break;
      }
    } catch {
      // Not a compressed stream (an "endstream" also matches).
    }
  }
  const numbers = (line: string) => line.split(" ").map(Number);
  return {
    texts: [...page.matchAll(/^1 0 0 1 (\S+) (\S+) Tm$/gm)].map((m) => ({
      x: Number(m[1]),
      y: PAGE.height - Number(m[2]),
    })),
    bars: [...page.matchAll(/^(.+) re$/gm)].map((m) => {
      const [x, y, w, h] = numbers(m[1]!);
      return { x: x!, y: y!, w: w!, h: h! };
    }),
  };
}

const LONG_AR = "نهج طويل جدا ".repeat(100);
const extreme: Label = {
  ...label,
  name: "A".repeat(500),
  address: LONG_AR,
  landmark: LONG_AR,
  city: LONG_AR,
  count: "3 / 10",
};

describe("PRO-06: render", () => {
  it("PRO-06: one A6 page per label, embedded fonts, no Helvetica", async () => {
    for (const lang of ["fr", "ar"] as const) {
      const pdf = await render(model([label, label, label], lang));
      const source = pdf.toString("latin1");
      expect(pages(pdf)).toBe(3);
      expect(source).toContain("/MediaBox [0 0 297.64 419.53]");
      expect(source).not.toContain("Helvetica");
    }
  });

  it("PRO-06: the logo is embedded once for the whole file", async () => {
    const images = (pdf: Buffer) => pdf.toString("latin1").match(/\/Subtype \/Image/g)?.length;
    expect(images(await render(model(Array.from({ length: 5 }, () => label))))).toBe(1);
  });

  it("PRO-06: the same data gives the same bytes", async () => {
    expect((await render(model([label]))).equals(await render(model([label])))).toBe(true);
  });

  it("PRO-06: very long fields stay above the bars, on one page", async () => {
    for (const lang of ["fr", "ar"] as const) {
      const pdf = await render(model([extreme], lang));
      expect(pages(pdf)).toBe(1);
      const { texts } = drawn(pdf);
      expect(texts.length).toBeGreaterThan(8);
      // The last text is the code under the bars.
      for (const { y } of texts.slice(0, -1)) expect(y).toBeLessThan(BARS_TOP - 6);
    }
  });

  it("PRO-06: the bars are at least 0.33 mm and 20 mm high, with 10 modules of quiet zone, and a scanner reads them", async () => {
    const { bars } = drawn(await render(model([label])));
    const unit = Math.min(...bars.map((b) => b.w));
    expect(unit).toBeGreaterThanOrEqual((0.33 * 72) / 25.4);
    expect(Math.min(...bars.map((b) => b.h))).toBeGreaterThanOrEqual((20 * 72) / 25.4);
    const end = Math.max(...bars.map((b) => b.x + b.w));
    expect(Math.min(...bars.map((b) => b.x))).toBeGreaterThanOrEqual(10 * unit);
    expect(PAGE.width - end).toBeGreaterThanOrEqual(10 * unit);

    // The page width at 203 dpi, a common label printer.
    const scale = 203 / 72;
    const width = Math.round(PAGE.width * scale);
    const height = 60;
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    for (const b of bars)
      for (let x = Math.round(b.x * scale); x < Math.round((b.x + b.w) * scale); x++)
        for (let y = 0; y < height; y++) data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
    const wasm = await readFile(
      createRequire(import.meta.url).resolve("zxing-wasm/reader/zxing_reader.wasm"),
    );
    await prepareZXingModule({
      overrides: { wasmBinary: new Uint8Array(wasm).buffer },
      fireImmediately: true,
    });
    const [read] = await readBarcodes({ data, width, height, colorSpace: "srgb" } as ImageData, {
      formats: ["Code128"],
    });
    expect(read?.text).toBe(label.barcode);
  });

  it("PRO-06: a character the fonts lack is left out, so nothing runs off the label", async () => {
    const odd = "Amel \u{1F600}\u{1F381}\u{1F600}\u{1F381} \u0007\u0001 B";
    for (const lang of ["fr", "ar"] as const) {
      const { texts } = drawn(
        await render(model([{ ...label, name: odd, address: odd, landmark: odd }], lang)),
      );
      for (const { x } of texts) {
        expect(x).toBeGreaterThanOrEqual(PAGE.margin - 0.01);
        expect(x).toBeLessThan(PAGE.width - PAGE.margin);
      }
      const plain = drawn(await render(model([{ ...label, name: "Amel  B" }], lang)));
      expect(texts[1]!.y).toBe(plain.texts[1]!.y);
    }
  });

  it("PRO-06: a stored text of any length costs what the lines drawn cost", async () => {
    // Before the bound, one 10 000-character word took 46 s and stopped every other request.
    const start = performance.now();
    for (const long of ["A".repeat(100_000), "ن".repeat(100_000), "a ".repeat(50_000)])
      await render(model([{ ...label, name: long, address: long, landmark: long, city: long }]));
    expect(performance.now() - start).toBeLessThan(5_000);
  }, 60_000);

  it("PRO-06: other work gets its turn while many labels are drawn", async () => {
    let turns = 0;
    const timer = setInterval(() => turns++, 1);
    await render(model(Array.from({ length: 100 }, () => label)));
    clearInterval(timer);
    expect(turns).toBeGreaterThanOrEqual(3);
  });

  it("PRO-06: a label with no field but the barcode still renders", async () => {
    const bare = { ...label, name: null, phone: null, address: null, landmark: null, city: null };
    expect(pages(await render(model([bare])))).toBe(1);
  });
});
