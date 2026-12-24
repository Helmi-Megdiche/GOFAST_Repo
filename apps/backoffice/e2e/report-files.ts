import { readFile } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import { strFromU8, unzipSync } from "fflate";
import { parseCsv } from "./csv";

// The files of A29 (T31): the CSV, the Excel file (unzipped) and the body sent to POST /v1/reports/pdf.

export type PdfBody = {
  report: string;
  lang: string;
  from: string;
  to: string;
  generated_at: string;
  note: string;
  tables: { title: string; columns: { label: string; numeric: boolean }[]; rows: string[][] }[];
};
/** A cell read back: a text, a figure in the unit of the screen (a percentage, millimes), or nothing. */
type Value = string | number | null;

const MARKS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
export const plainText = (text: string) => text.replace(MARKS, "");
/** "45,3 %" is 45.3, "1 250" is 1250, "48,500 TND" is 48500 millimes. */
export function figure(text: string): number | null {
  const shown = plainText(text);
  if (!/\d/.test(shown)) return null;
  if (shown.includes("TND")) return Number(shown.replace(/\D/g, ""));
  return Number(shown.replace(/[^0-9,.]/g, "").replace(",", "."));
}

export async function download(page: Page, button: string) {
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: button }).click(),
  ]);
  return { name: file.suggestedFilename(), bytes: await readFile(await file.path()) };
}

const entities = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

/** The sheets of an .xlsx of `lib/xlsx`: its name, the lines of text, and the rows of every table. */
export function readXlsx(bytes: Buffer) {
  const files = unzipSync(new Uint8Array(bytes));
  const text = (path: string) => strFromU8(files[path]!);
  return [...text("xl/workbook.xml").matchAll(/<sheet name="([^"]*)" sheetId="(\d+)"/g)].map(
    ([, name, id]) => {
      const xml = text(`xl/worksheets/sheet${id}.xml`);
      // The labels are on the frozen row; the rows of the table follow.
      const header = Number(/ySplit="(\d+)"/.exec(xml)![1]);
      const rows = [...xml.matchAll(/<row r="(\d+)">(.*?)<\/row>/g)].map(([, r, body]) => {
        const cells: Value[] = [];
        for (const [, column, style, rest] of body!.matchAll(
          /<c r="([A-Z]+)\d+" s="(\d+)"(.*?)<\/c>/g,
        )) {
          const index = column!.charCodeAt(0) - 65;
          while (cells.length < index) cells.push(null);
          const string = /<t [^>]*>(.*?)<\/t>/s.exec(rest!)?.[1];
          if (string !== undefined) cells.push(entities(string));
          else {
            const value = Number(/<v>(.*?)<\/v>/.exec(rest!)![1]);
            // By style: 3 an amount in dinars, 4 a date, 6 and 7 a rate.
            cells.push(
              style === "3"
                ? Math.round(value * 1000)
                : style === "4"
                  ? new Date(Date.UTC(1899, 11, 30) + value * 86_400_000).toISOString().slice(0, 10)
                  : style === "6" || style === "7"
                    ? Math.round(value * 1000) / 10
                    : value,
            );
          }
        }
        return { number: Number(r), cells };
      });
      return {
        name: entities(name!),
        rightToLeft: xml.includes('rightToLeft="1"'),
        heading: rows.filter((r) => r.number < header).map((r) => r.cells[0] as string),
        labels: rows.find((r) => r.number === header)!.cells,
        rows: rows.filter((r) => r.number > header).map((r) => r.cells),
      };
    },
  );
}

/** Presses the three buttons, and checks that the Excel file and the PDF request hold the same tables. `pdfSent` gives the bodies received. */
export async function threeFiles(page: Page, pdfSent: () => PdfBody[]) {
  const csv = await download(page, "Exporter en CSV");
  const excel = await download(page, "Exporter en Excel");
  const pdfFile = await download(page, "Exporter en PDF");
  expect(pdfSent()).toHaveLength(1);
  const pdf = pdfSent()[0]!;
  const sheets = readXlsx(excel.bytes);
  expect(sheets.map((s) => s.labels)).toEqual(pdf.tables.map((t) => t.columns.map((c) => c.label)));
  pdf.tables.forEach((table, i) => {
    const { rows } = sheets[i]!;
    expect(rows).toHaveLength(table.rows.length);
    table.rows.forEach((row, r) =>
      row.forEach((text, c) => {
        const cell = rows[r]![c] ?? null;
        if (table.columns[c]!.numeric) expect(cell, `${table.title} ${r} ${c}`).toBe(figure(text));
        // A date is a real date in the sheet, and a written one in the PDF.
        else if (typeof cell === "string" && /^\d{4}-\d{2}-\d{2}$/.test(cell))
          expect(text).toContain(cell.slice(0, 4));
        else expect(plainText(String(cell ?? ""))).toBe(text);
      }),
    );
  });
  const text = csv.bytes.toString("utf8");
  expect(text.startsWith("\uFEFF")).toBe(true);
  const [header, ...lines] = parseCsv(text);
  return { csv: { ...csv, header: header!, lines }, excel, pdfFile, pdf, sheets };
}

/** Whether a row of the PDF starts with this label and holds all these figures. */
export function holds(pdf: PdfBody, label: string, figures: number[]): boolean {
  return pdf.tables.some((table) =>
    table.rows.some((row) => {
      if (row[0] !== plainText(label)) return false;
      const left = row.flatMap((text, i) =>
        table.columns[i]!.numeric && figure(text) !== null ? [figure(text)!] : [],
      );
      return figures.every((value) => {
        const at = left.indexOf(value);
        if (at >= 0) left.splice(at, 1);
        return at >= 0;
      });
    }),
  );
}

/** Every line of the CSV is in the tables of the PDF (and so of the Excel file). `skipped` are the columns that hold no figure. */
export function expectLinesHeld(
  csv: { header: string[]; lines: string[][] },
  pdf: PdfBody,
  skipped: (line: string[], header: string) => boolean = () => false,
) {
  for (const line of csv.lines) {
    // A formula is guarded by an apostrophe in the CSV only.
    const label = line[3]!.replace(/^'/, "");
    const figures = line.flatMap((value, i) =>
      i < 4 || value === "" || skipped(line, csv.header[i]!) ? [] : [figure(value)!],
    );
    expect(holds(pdf, label, figures), `${label}: ${figures.join(" ")}`).toBe(true);
  }
}
