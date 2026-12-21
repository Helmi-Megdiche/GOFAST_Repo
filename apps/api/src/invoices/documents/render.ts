import { createRequire } from "node:module";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { directionOf, visualRuns, type Direction } from "./bidi.ts";
import type { DocumentModel, Field, Value } from "./model.ts";

// INV7 (ESP-05): a document model as an A4 PDF, after the C05 and A20 mockups. Arabic mirrors the page: the start side is the right one, and
// numbers, amounts and codes stay left to right. The fonts are embedded; no standard PDF font is used.

const require = createRequire(import.meta.url);
const file = (path: string): string => require.resolve(`@expo-google-fonts/${path}`);
const FONTS = {
  latin: file("inter/400Regular/Inter_400Regular.ttf"),
  latinBold: file("inter/600SemiBold/Inter_600SemiBold.ttf"),
  arabic: file("noto-sans-arabic/400Regular/NotoSansArabic_400Regular.ttf"),
  arabicBold: file("noto-sans-arabic/600SemiBold/NotoSansArabic_600SemiBold.ttf"),
};

/** Print colors of the mockups (`--n`, `--t2`, `--ln`, `--o`). A PDF reads no CSS variable. */
const INK = [42, 48, 60] as [number, number, number];
const SOFT = [90, 99, 114] as [number, number, number];
const RULE = [217, 221, 227] as [number, number, number];
const ACCENT = [240, 114, 30] as [number, number, number];

const PAGE = { width: 595.28, height: 841.89, margin: 48 };
const WIDTH = PAGE.width - 2 * PAGE.margin;
const FOOTER_TOP = PAGE.height - PAGE.margin - 24;
const QR_SIDE = 84;

type Style = { size?: number; bold?: boolean; color?: [number, number, number] };
/** A column measured from the start side of the page, and which of its sides the text holds to. */
type Box = { at: number; width: number; align?: "start" | "end" };

export function render(model: DocumentModel): Promise<Buffer> {
  const rtl = model.lang === "ar";
  const base: Direction = rtl ? "rtl" : "ltr";
  const doc = new PDFDocument({
    size: "A4",
    margin: 0,
    font: FONTS.latin,
    lang: model.lang,
    displayTitle: true,
    info: {
      Title: `${model.title} ${model.number.value.text}`,
      CreationDate: model.documentDate,
      ModDate: model.documentDate,
    },
  });
  for (const [name, path] of Object.entries(FONTS)) doc.registerFont(name, path);
  const done = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  /** The physical left edge of a column that starts `at` points from the start side. */
  const left = ({ at, width }: Box): number => PAGE.margin + (rtl ? WIDTH - at - width : at);

  const measure = (text: string, dir: Direction, s: Style) =>
    visualRuns(text, dir).map((run) => {
      doc.font(`${run.font}${s.bold ? "Bold" : ""}`).fontSize(s.size ?? 10);
      return { ...run, width: doc.widthOfString(run.text) };
    });
  const widthOf = (text: string, dir: Direction, s: Style): number =>
    measure(text, dir, s).reduce((sum, run) => sum + run.width, 0);

  /**
   * Words onto lines no wider than the column, in reading order (before the runs are reordered). A non-breaking space is not split on, so an
   * amount stays whole; a word wider than the column (a long reference) is cut.
   */
  const wrap = (text: string, dir: Direction, width: number, s: Style): string[] => {
    const lines: string[] = [];
    const fits = (line: string) => widthOf(line, dir, s) <= width;
    for (const word of text.split(/[ \t\r\n]+/).filter(Boolean)) {
      const last = lines[lines.length - 1];
      if (last !== undefined && fits(`${last} ${word}`)) {
        lines[lines.length - 1] = `${last} ${word}`;
        continue;
      }
      let rest = word;
      while (rest.length > 1 && !fits(rest)) {
        // The longest start that fits, by halving: a stored text can be long.
        let cut = 1;
        for (let low = 2, high = rest.length - 1; low <= high;) {
          const middle = (low + high) >> 1;
          if (fits(rest.slice(0, middle))) {
            cut = middle;
            low = middle + 1;
          } else high = middle - 1;
        }
        lines.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      lines.push(rest);
    }
    return lines;
  };

  /** Draws a value at baseline `y` and returns the baseline after it. */
  const text = (value: Value, box: Box, y: number, s: Style = {}): number => {
    // A code, amount or number reads left to right whatever the page; other text by its own first letter.
    const dir: Direction = value.ltr ? "ltr" : directionOf(value.text, base);
    const size = s.size ?? 10;
    const onRight = (box.align === "end") !== rtl;
    const lines = wrap(value.text, dir, box.width, s);
    for (const line of lines) {
      const runs = measure(line, dir, s);
      const total = runs.reduce((sum, run) => sum + run.width, 0);
      let x = left(box) + (onRight ? box.width - total : 0);
      for (const run of runs) {
        doc
          .font(`${run.font}${s.bold ? "Bold" : ""}`)
          .fontSize(size)
          .fillColor(s.color ?? INK)
          .text(run.text, x, y, { lineBreak: false, baseline: "alphabetic" });
        x += run.width;
      }
      y += size * 1.6;
    }
    return y;
  };
  const label = (value: string, box: Box, y: number, s: Style = {}): number =>
    text({ text: value }, box, y, { size: 9, color: SOFT, ...s });

  const rule = (y: number) => {
    doc
      .moveTo(PAGE.margin, y)
      .lineTo(PAGE.width - PAGE.margin, y)
      .lineWidth(0.7)
      .strokeColor(RULE)
      .stroke();
  };
  /** A new page when the next block does not fit above the footer. */
  const room = (y: number, height: number): number => {
    if (y + height <= FOOTER_TOP) return y;
    doc.addPage();
    return PAGE.margin + 20;
  };

  const half: Box = { at: 0, width: WIDTH / 2 - 12 };
  const other: Box = { at: WIDTH / 2 + 12, width: WIDTH / 2 - 12 };
  const full: Box = { at: 0, width: WIDTH };

  // Head: the accent bar, the title at the start side, the number and date at the end side.
  doc.rect(left({ at: 0, width: 72 }), PAGE.margin - 12, 72, 4).fill(ACCENT);
  let y = PAGE.margin + 24;
  text({ text: model.title }, half, y, { size: 20, bold: true });
  let meta = PAGE.margin + 12;
  for (const field of [model.number, model.date]) {
    meta = label(field.label, { ...other, align: "end" }, meta);
    meta = text(field.value, { ...other, align: "end" }, meta, { bold: true }) + 4;
  }
  y = Math.max(y + 20, meta) + 8;
  rule(y);
  y += 22;

  // Seller and buyer, side by side.
  const party = (p: DocumentModel["seller"], box: Box): number => {
    let at = label(p.label, box, y);
    for (const [i, line] of p.lines.entries()) at = text(line, box, at, { bold: i === 0 });
    if (p.taxId) {
      at = label(p.taxId.label, box, at + 2);
      at = text(p.taxId.value, box, at);
    }
    return at;
  };
  y = Math.max(party(model.seller, half), party(model.buyer, other)) + 12;

  for (const [i, field] of model.extra.entries()) {
    const box = i % 2 === 0 ? half : other;
    const next = text(field.value, box, label(field.label, box, y), { bold: true });
    if (i % 2 === 1 || i === model.extra.length - 1) y = next + 8;
  }

  // Table: the last column holds to the end side.
  const { headers, rows } = model.table;
  if (rows.length > 0) {
    const last = 110;
    const first = headers.length === 2 ? WIDTH - last : 130;
    const middle = (WIDTH - last - first) / Math.max(1, headers.length - 2);
    const columns: Box[] = headers.map((_, i) =>
      i === headers.length - 1
        ? { at: WIDTH - last, width: last, align: "end" as const }
        : i === 0
          ? { at: 0, width: first - 8 }
          : { at: first + (i - 1) * middle, width: middle - 8 },
    );
    const head = (at: number): number => {
      headers.forEach((h, i) => label(h, columns[i]!, at, { bold: true }));
      rule(at + 8);
      return at + 26;
    };
    y = head(room(y + 10, 60));
    for (const row of rows) {
      const height = Math.max(...row.map((cell) => cell.length)) * 16 + 12;
      const at = room(y, height);
      y = at === y ? y : head(at);
      const bottom = Math.max(
        ...row.map((cell, i) =>
          cell.reduce(
            (line, value, n) =>
              text(value, columns[i]!, line, n === 0 ? {} : { size: 9, color: SOFT }),
            y,
          ),
        ),
      );
      rule(bottom - 6);
      y = bottom + 10;
    }
  }

  // Totals at the end side; the last line is the one that counts.
  y = room(y + 6, model.totals.length * 20);
  const totalLabel: Box = { at: WIDTH - 300, width: 180 };
  const totalValue: Box = { at: WIDTH - 110, width: 110, align: "end" };
  for (const [i, field] of model.totals.entries()) {
    const strong = i === model.totals.length - 1;
    const style: Style = strong ? { size: 12, bold: true } : {};
    const a = label(field.label, totalLabel, y, strong ? { ...style, color: INK } : style);
    const b = text(field.value, totalValue, y, style);
    y = Math.max(a, b) + 3;
  }

  const stacked = (field: Field, box: Box, at: number): number =>
    text(field.value, box, label(field.label, box, at), { bold: true });
  if (model.settlement.length > 0) {
    y = room(y + 16, 44);
    const boxes = [half, other];
    y = Math.max(...model.settlement.map((f, i) => stacked(f, boxes[i % 2]!, y))) + 4;
  }

  // El Fatoora: the sentence and identifier at the start side, the QR at the end side.
  if (model.ttn) {
    const { qr, reference } = model.ttn;
    y = room(y + 8, qr ? QR_SIDE + 36 : 60);
    rule(y);
    y += 22;
    const beside: Box = { at: 0, width: qr ? WIDTH - QR_SIDE - 24 : WIDTH };
    let at = text({ text: model.ttn.text }, beside, y);
    if (reference) at = stacked(reference, beside, at + 4);
    if (qr) {
      const { modules } = QRCode.create(qr, { errorCorrectionLevel: "M" });
      const cell = QR_SIDE / modules.size;
      const x0 = left({ at: WIDTH - QR_SIDE, width: QR_SIDE });
      const top = y - 10;
      for (let row = 0; row < modules.size; row++)
        for (let col = 0; col < modules.size; col++)
          if (modules.get(row, col)) doc.rect(x0 + col * cell, top + row * cell, cell, cell);
      doc.fill(INK);
      label(
        model.ttn.qrLabel ?? "",
        { at: WIDTH - 160, width: 160, align: "end" },
        top + QR_SIDE + 14,
        {
          size: 8,
        },
      );
      at = Math.max(at, top + QR_SIDE + 24);
    }
    y = at;
  }

  rule(FOOTER_TOP + 4);
  label(model.footer, full, FOOTER_TOP + 22);
  doc.end();
  return done;
}
