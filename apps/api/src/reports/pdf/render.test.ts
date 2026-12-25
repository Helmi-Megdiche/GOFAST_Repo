import { afterEach, describe, expect, it, vi } from "vitest";
import { charactersOf, measured } from "../../pdf/measured.test-util.ts";
import type * as Canvas from "../../pdf/canvas.ts";
import { renderReport, type ReportPdf } from "./render.ts";

vi.mock("../../pdf/bidi.ts", async (original) =>
  (await import("../../pdf/measured.test-util.ts")).countMeasured(original),
);

// XB4 (BO-17, T31): the tables of a report on screen as a PDF. What is drawn is recorded at the canvas; the look is checked on samples.
type Drawn = { text: string; dir: string; left: number; right: boolean; y: number; page: number };
const drawn: Drawn[] = [];

vi.mock("../../pdf/canvas.ts", async (original) => {
  const real = await original<typeof Canvas>();
  return {
    ...real,
    canvas: (doc: PDFKit.PDFDocument, page: Parameters<typeof real.canvas>[1]) => {
      const c = real.canvas(doc, page);
      let pages = 1;
      doc.on("pageAdded", () => pages++);
      return {
        ...c,
        line: (...args: Parameters<typeof c.line>) => {
          const [content, dir, box, y] = args;
          drawn.push({
            text: content,
            dir,
            left: c.left(box),
            right: (box.align === "end") !== page.rtl,
            y,
            page: pages,
          });
          c.line(...args);
        },
      };
    },
  };
});
afterEach(() => {
  drawn.length = 0;
});

const columns = (n: number) => [
  { label: "Zone", numeric: false },
  ...Array.from({ length: n - 1 }, (_, i) => ({ label: `Col${i + 1}`, numeric: true })),
];
const table = (title: string, n: number, rows: number) => ({
  title,
  columns: columns(n),
  rows: Array.from({ length: rows }, (_, r) => [
    `Zone ${r}`,
    ...Array.from({ length: n - 1 }, () => "12"),
  ]),
});
const request = (over: Partial<ReportPdf> = {}): ReportPdf => ({
  report: "results",
  lang: "fr",
  from: "2026-12-01",
  to: "2026-12-15",
  generated_at: "2026-12-15T11:00:00.000Z",
  tables: [table("Par zone", 3, 2)],
  note: "Ce que les chiffres comptent.",
  ...over,
});

const pages = (pdf: Buffer) => pdf.toString("latin1").match(/\/Type \/Page\b/g)!.length;
const mediaBox = (pdf: Buffer) =>
  /\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(pdf.toString("latin1"))!;
const texts = () => drawn.map((d) => d.text);

describe("BO-17 T31: the PDF of a report", () => {
  it("BO-17: the head, the tables, the note and the footer are drawn, with embedded fonts", async () => {
    const pdf = await renderReport(request());
    const source = pdf.toString("latin1");
    expect(source).toContain("Inter");
    expect(source).not.toContain("Helvetica");
    expect(pages(pdf)).toBe(1);
    expect(texts()).toEqual(
      expect.arrayContaining([
        "Réussite et échecs",
        "Du 1er décembre 2026 au 15 décembre 2026",
        // 11:00 UTC is noon in Tunis.
        expect.stringContaining("12\u00a0h\u00a000"),
        "Par zone",
        "Zone",
        "Col2",
        "Zone 1",
        "12",
        "Ce que les chiffres comptent.",
        "Page 1 / 1",
      ]),
    );
  });

  it("BO-17: upright up to 7 columns in every table, else on its side", async () => {
    const upright = await renderReport(request({ tables: [table("a", 7, 1), table("b", 2, 1)] }));
    expect(Number(mediaBox(upright)[1])).toBeLessThan(Number(mediaBox(upright)[2]));
    const side = await renderReport(request({ tables: [table("a", 2, 1), table("b", 8, 1)] }));
    expect(Number(mediaBox(side)[1])).toBeGreaterThan(Number(mediaBox(side)[2]));
  });

  it("BO-17: a long table goes on over pages with its header repeated and each page numbered", async () => {
    const pdf = await renderReport(request({ tables: [table("Long", 3, 120)] }));
    const n = pages(pdf);
    expect(n).toBeGreaterThan(2);
    for (let page = 1; page <= n; page++) {
      const here = drawn.filter((d) => d.page === page).map((d) => d.text);
      expect(here, `page ${page}`).toContain("Col1");
    }
    for (let page = 1; page <= n; page++) expect(texts()).toContain(`Page ${page} / ${n}`);
    for (let r = 0; r < 120; r++) expect(texts()).toContain(`Zone ${r}`);
  });

  it("BO-17: the note is never split over two pages", async () => {
    // Every length of the table puts the note at another height; "Start" opens it and "fin" closes it, lines apart.
    for (let rows = 34; rows < 42; rows++) {
      drawn.length = 0;
      await renderReport(
        request({ tables: [table("a", 3, rows)], note: `Start ${"mot ".repeat(120)}fin` }),
      );
      const first = drawn.find((d) => d.text.startsWith("Start "))!;
      const last = drawn.find((d) => d.text.endsWith(" fin"))!;
      expect(last.page, `${rows} rows`).toBe(first.page);
    }
  }, 30_000);

  it("BO-17: a table title never stays alone at the foot of a page", async () => {
    // Every length of the first table puts the second title at another height.
    for (let rows = 32; rows < 42; rows++) {
      drawn.length = 0;
      await renderReport(request({ tables: [table("First", 3, rows), table("Second", 3, 3)] }));
      const title = drawn.find((d) => d.text === "Second")!;
      const row = drawn.filter((d) => d.text === "Zone 0").at(-1)!;
      expect(row.page, `rows ${rows}`).toBe(title.page);
    }
  }, 30_000);

  it("BO-17: an empty table says so", async () => {
    await renderReport(request({ tables: [table("Vide", 3, 0)] }));
    expect(texts()).toContain("Aucune donnée.");
  });

  it("BO-17 R901: Arabic is mirrored, figures stay left to right at the end side", async () => {
    const tables = [
      {
        title: "حسب المنطقة",
        columns: [
          { label: "المنطقة", numeric: false },
          { label: "العدد", numeric: true },
        ],
        rows: [["تونس", "1 234"]],
      },
    ];
    const pdf = await renderReport(request({ lang: "ar", tables, note: "" }));
    expect(pdf.toString("latin1")).toContain("NotoSansArabic");
    const name = drawn.find((d) => d.text === "تونس")!;
    const figure = drawn.find((d) => d.text === "1 234")!;
    expect(name.left).toBeGreaterThan(figure.left);
    expect([name.right, figure.right]).toEqual([true, false]);
    expect(figure.dir).toBe("ltr");
    expect(texts()).toContain("النجاح والفشل");
  });

  it("BO-17: a long cell wraps and is drawn whole", async () => {
    const long = "mot ".repeat(50).trim();
    const tables = [{ title: "t", columns: columns(2), rows: [[long, "1"]] }];
    await renderReport(request({ tables }));
    const lines = texts().filter((t) => t.startsWith("mot"));
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join(" ")).toBe(long);
  });

  it("BO-17 T31: a word longer than a piece is drawn as sent when the column has room", async () => {
    const word = "societe-generale-de-distribution@exemple.tn";
    await renderReport(
      request({ tables: [{ title: word, columns: columns(2), rows: [[word, "1"]] }] }),
    );
    expect(texts().filter((t) => t === word)).toHaveLength(2);
  });

  it("BO-17: a long word leaves no empty line, whatever the width of its column", async () => {
    for (let n = 2; n <= 14; n++)
      for (const length of [31, 45, 61, 90]) {
        const word = "reference-2026".repeat(7).slice(0, length);
        const rows = [Array.from({ length: n }, () => word)];
        drawn.length = 0;
        await renderReport(request({ tables: [{ title: "t", columns: columns(n), rows }] }));
        expect(texts(), `${n} columns, ${length} characters`).not.toContain("");
        // Every column shows the whole word, over at most 6 lines.
        const shown = texts().filter((t) => t !== "" && word.includes(t));
        expect(shown.join("").length, `${n} columns, ${length} characters`).toBeGreaterThanOrEqual(
          n * Math.min(length, 40),
        );
      }
  }, 30_000);

  it("BO-17: the same request gives the same bytes", async () => {
    const [a, b] = [await renderReport(request()), await renderReport(request())];
    expect(a.equals(b)).toBe(true);
  });

  it("BO-17: a report of 100,000 characters in unbroken words lets the other requests run", async () => {
    // 100,000 characters in unbroken words, all different, in narrow columns.
    const word = (seed: number) =>
      Array.from({ length: 200 }, (_, i) =>
        String.fromCharCode(97 + ((seed * 31 + i * i * 7 + ((seed * i) >> 3)) % 26)),
      ).join("");
    const rows = Array.from({ length: 36 }, (_, r) =>
      Array.from({ length: 14 }, (_, c) => word(r * 14 + c + 1)),
    );
    // The characters measured are counted, not the time: in all, and between two turns of the other requests. The report gives a turn
    // every 20 ms of work, so its clock is driven by the count too: 1 ms for each 1 000 characters, on every machine.
    let longest = 0;
    let last = measured.characters;
    const turn = () => {
      longest = Math.max(longest, measured.characters - last);
      last = measured.characters;
    };
    let done = false;
    const tick = () => {
      turn();
      if (!done) setImmediate(tick);
    };
    const clock = vi
      .spyOn(performance, "now")
      .mockImplementation(() => measured.characters / 1_000);
    let all: number;
    try {
      setImmediate(tick);
      all = await charactersOf(() =>
        renderReport(request({ tables: [{ title: "t", columns: columns(14), rows }] })),
      );
    } finally {
      done = true;
      clock.mockRestore();
    }
    turn();
    // 406 077 and 28 674 on 25 Dec 2026; before the caps this took minutes.
    expect(all).toBeLessThan(600_000);
    expect(longest).toBeLessThan(40_000);
  }, 60_000);

  it("BO-17: other requests run while a long report is drawn", async () => {
    let turns = 0;
    let done = false;
    const tick = () => {
      turns++;
      if (!done) setImmediate(tick);
    };
    setImmediate(tick);
    await renderReport(request({ tables: [table("Long", 11, 500)] }));
    done = true;
    expect(turns).toBeGreaterThanOrEqual(4);
  }, 60_000);
});
