import { inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { charactersOf } from "../../pdf/measured.test-util.ts";
import { pdfPages, scanPdf } from "../../pdf/scan.test-util.ts";
import { THERMAL_LOGO } from "./logo-thermal.ts";
import { render } from "./render.ts";
import type { Label, LabelFormat, LabelsModel } from "./model.ts";

vi.mock("../../pdf/bidi.ts", async (original) =>
  (await import("../../pdf/measured.test-util.ts")).countMeasured(original),
);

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
const FORMATS = ["a6", "thermal"] as const satisfies readonly LabelFormat[];
const MM = 72 / 25.4;
/** One dot of a 203 dpi label printer (8 per mm), in points. */
const DOT = MM / 8;

/** The content of the first page. */
function content(pdf: Buffer): string {
  for (const m of pdf.toString("latin1").matchAll(/stream\n/g)) {
    try {
      const body = inflateSync(pdf.subarray(m.index + 7)).toString("latin1");
      if (/ re\n/.test(body) && / Tm\n/.test(body)) return body;
    } catch {
      // Not a compressed stream (an "endstream" also matches).
    }
  }
  throw new Error("no page content");
}

/** What the first page draws, in points from the top left: the start of each text run and each filled rectangle. */
function drawn(pdf: Buffer) {
  const page = content(pdf);
  const { height, rects } = pdfPages(pdf)[0]!;
  return {
    texts: [...page.matchAll(/^1 0 0 1 (\S+) (\S+) Tm$/gm)].map((m) => ({
      x: Number(m[1]),
      y: height - Number(m[2]),
    })),
    bars: rects,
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

  it.each(FORMATS)("PRO-06: %s: the logo is embedded once for the whole file", async (format) => {
    const images = (pdf: Buffer) => pdf.toString("latin1").match(/\/Subtype \/Image/g)?.length;
    const five = model(Array.from({ length: 5 }, () => label));
    expect(images(await render(five, format))).toBe(1);
  });

  it.each(FORMATS)("PRO-06: %s: the same data gives the same bytes", async (format) => {
    const once = () => render(model([label]), format);
    expect((await once()).equals(await once())).toBe(true);
  });

  it("PRO-06: A6 is the default format", async () => {
    expect((await render(model([label]))).equals(await render(model([label]), "a6"))).toBe(true);
  });

  it.each(FORMATS)(
    "PRO-06: %s: very long fields stay above the bars, on one page",
    async (format) => {
      for (const lang of ["fr", "ar"] as const) {
        const pdf = await render(model([extreme], lang), format);
        expect(pages(pdf)).toBe(1);
        const { texts, bars } = drawn(pdf);
        const top = Math.min(...bars.map((b) => b.y));
        expect(texts.length).toBeGreaterThan(8);
        // The last text is the code under the bars.
        for (const { y } of texts.slice(0, -1)) expect(y).toBeLessThan(top - 6);
      }
    },
  );

  it("PRO-06: the bars are at least 0.33 mm and 20 mm high, with 10 modules of quiet zone, and a scanner reads them", async () => {
    const { bars } = drawn(await render(model([label])));
    const unit = Math.min(...bars.map((b) => b.w));
    expect(unit).toBeGreaterThanOrEqual((0.33 * 72) / 25.4);
    expect(Math.min(...bars.map((b) => b.h))).toBeGreaterThanOrEqual((20 * 72) / 25.4);
    const end = Math.max(...bars.map((b) => b.x + b.w));
    expect(Math.min(...bars.map((b) => b.x))).toBeGreaterThanOrEqual(10 * unit);
    expect(PAGE.width - end).toBeGreaterThanOrEqual(10 * unit);

    expect(await scanPdf(await render(model([label])))).toEqual([[label.barcode]]);
  });

  it.each(FORMATS)("PRO-06: %s: a character the fonts lack is left out", async (format) => {
    const odd = "Amel\u{1F600}\u{1F381}\u0007\u0001 B";
    for (const lang of ["fr", "ar"] as const) {
      const of = (text: string) =>
        render(model([{ ...label, name: text, address: text, landmark: text }], lang), format);
      expect((await of(odd)).equals(await of("Amel B"))).toBe(true);
    }
  });

  it("PRO-06: a stored text of any length costs what the lines drawn cost", async () => {
    // Before the bound, one 10 000-character word took 46 s and stopped every other request. The characters measured are counted, not the
    // time: a text 50 times longer costs about the same.
    const cost = (text: string) =>
      charactersOf(() =>
        render(model([{ ...label, name: text, address: text, landmark: text, city: text }])),
      );
    for (const c of ["A", "ن", "a ", "\u0301", "\u064e", "\u200b", "\u200d"]) {
      const [short, long] = [await cost(`a${c.repeat(1_000)}`), await cost(`a${c.repeat(50_000)}`)];
      expect(short, JSON.stringify(c)).toBeGreaterThan(0);
      expect(long / short, JSON.stringify(c)).toBeLessThan(2);
    }
  }, 60_000);

  it("PRO-06: other work gets its turn while many labels are drawn", async () => {
    let turns = 0;
    const timer = setInterval(() => turns++, 1);
    await render(model(Array.from({ length: 100 }, () => label)));
    clearInterval(timer);
    expect(turns).toBeGreaterThanOrEqual(3);
  });

  it.each(FORMATS)("PRO-06: %s: a label with no field but the barcode renders", async (format) => {
    const bare = { ...label, name: null, phone: null, address: null, landmark: null, city: null };
    expect(pages(await render(model([bare]), format))).toBe(1);
  });
});

describe("PRO-06: render on thermal 100 × 150 mm", () => {
  const whole = (points: number) => {
    const dots = points / DOT;
    expect(Math.abs(dots - Math.round(dots)), `${dots} dots`).toBeLessThan(0.05);
  };

  it("PRO-06: one 100 × 150 mm page per label, embedded fonts, no Helvetica", async () => {
    for (const lang of ["fr", "ar"] as const) {
      const pdf = await render(model([label, label, label], lang), "thermal");
      const all = pdfPages(pdf);
      expect(all).toHaveLength(3);
      for (const { width, height } of all) {
        expect(Math.abs(width / MM - 100)).toBeLessThan(0.01);
        expect(Math.abs(height / MM - 150)).toBeLessThan(0.01);
      }
      expect(pdf.toString("latin1")).toContain("/MediaBox [0 0 283.46 425.2]");
      expect(pdf.toString("latin1")).not.toContain("Helvetica");
    }
  });

  it("PRO-06: a scanner reads the barcode on every page", async () => {
    const codes = ["FG-7K4M-2QXP-1", "FG-7K4M-2QXP-10"];
    for (const lang of ["fr", "ar"] as const) {
      const pdf = await render(
        model(
          codes.map((barcode) => ({ ...label, barcode })),
          lang,
        ),
        "thermal",
      );
      expect(await scanPdf(pdf)).toEqual(codes.map((c) => [c]));
    }
  });

  it.each([
    ["FG-7K4M-2QXP-1", 3],
    ["FG-7K4M-2QXP-10", 3],
    ["FG-7K4M-2QXP-ABCDEFGHIJKL", 2],
    ["FG-7K4M-2QXP-ABCDEFGHIJKLMNOPQRSTUVWXYZABCD", 1],
  ])(
    "PRO-06: %s has bars on whole dots, %i per module, with a quiet zone",
    async (barcode, dots) => {
      for (const lang of ["fr", "ar"] as const) {
        const pdf = await render(model([{ ...label, barcode }], lang), "thermal");
        const { bars } = drawn(pdf);
        for (const b of bars) {
          for (const edge of [b.x, b.x + b.w, b.w, b.y]) whole(edge);
          expect(b.h).toBeGreaterThanOrEqual(25 * MM);
        }
        const unit = Math.min(...bars.map((b) => b.w));
        expect(Math.round(unit / DOT)).toBe(dots);
        for (const b of bars) {
          const modules = b.w / unit;
          expect(Math.abs(modules - Math.round(modules))).toBeLessThan(0.02);
        }
        const { width } = pdfPages(pdf)[0]!;
        const quiet = 10 * unit - 0.05 * DOT;
        expect(Math.min(...bars.map((b) => b.x))).toBeGreaterThanOrEqual(quiet);
        expect(width - Math.max(...bars.map((b) => b.x + b.w))).toBeGreaterThanOrEqual(quiet);
        expect(await scanPdf(pdf)).toEqual([[barcode]]);
      }
    },
  );

  it("PRO-06: the bars are never mirrored", async () => {
    const bars = async (lang: LabelsModel["lang"]) =>
      drawn(await render(model([label], lang), "thermal")).bars;
    expect(await bars("ar")).toEqual(await bars("fr"));
  });

  it("PRO-06: the one-colour logo is drawn at one pixel per dot, on a whole dot", async () => {
    for (const lang of ["fr", "ar"] as const) {
      const pdf = await render(model([label], lang), "thermal");
      expect(pdf.toString("latin1")).toContain(`/Width ${THERMAL_LOGO.width}`);
      const image = /^(\S+) 0 0 (\S+) (\S+) (\S+) cm\n\/I\d+ Do$/m.exec(content(pdf))!;
      const [w, h, x, bottom] = image.slice(1).map(Number) as [number, number, number, number];
      expect(w / DOT).toBeCloseTo(THERMAL_LOGO.width, 2);
      expect(-h / DOT).toBeCloseTo(THERMAL_LOGO.height, 2);
      whole(x);
      whole(bottom + h);
    }
  });

  it("PRO-06: everything is drawn in pure black: a thermal head prints nothing else", async () => {
    for (const lang of ["fr", "ar"] as const) {
      const page = content(await render(model([extreme], lang), "thermal"));
      const colours = [...page.matchAll(/^(\S+) (\S+) (\S+) (?:scn|SCN|rg|RG)$/gm)];
      expect(colours.length).toBeGreaterThan(5);
      for (const m of colours) expect(m.slice(1).map(Number)).toEqual([0, 0, 0]);
      expect(page).not.toMatch(/ (?:g|G|k|K)$/m);
    }
  });

  it("PRO-06: the code under the bars stays inside the 4 mm margin", async () => {
    const pdf = await render(model([extreme]), "thermal");
    const code = drawn(pdf).texts.at(-1)!;
    expect(code.x).toBeGreaterThanOrEqual(4 * MM);
    expect(code.y).toBeLessThanOrEqual((150 - 4) * MM);
  });

  it("PRO-06: the PDF asks not to be scaled when printed; A6 asks nothing", async () => {
    const source = async (format: LabelFormat) =>
      (await render(model([label]), format)).toString("latin1");
    expect(await source("thermal")).toContain("/PrintScaling /None");
    expect(await source("a6")).not.toContain("PrintScaling");
  });

  it("PRO-06: the format does not change the model", async () => {
    const given = model([extreme, label]);
    const before = structuredClone(given);
    await render(given, "thermal");
    expect(given).toEqual(before);
  });
});
