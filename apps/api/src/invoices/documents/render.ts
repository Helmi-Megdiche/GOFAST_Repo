import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { PRINT_COLORS } from "@fastgo/ui/print-colors";
import { barModules, drawBars } from "../../pdf/barcode.ts";
import { canvas, open, type Box, type Style } from "../../pdf/canvas.ts";
import type { DocumentModel, Field } from "./model.ts";

// INV7 (ESP-05): a document model as an A4 PDF, after the C05 and A20 mockups. Arabic mirrors the page (pdf/canvas.ts).

/** Print colors from the design tokens (packages/ui, tested against tokens.css). pdfkit takes the hex strings as they are. */
const INK = PRINT_COLORS.ink;
const SOFT = PRINT_COLORS.muted;
const RULE = PRINT_COLORS.line;
const ACCENT = PRINT_COLORS.accent;

const PAGE = { width: 595.28, height: 841.89, margin: 48 };
const WIDTH = PAGE.width - 2 * PAGE.margin;
const FOOTER_TOP = PAGE.height - PAGE.margin - 24;
const QR_SIDE = 84;
/** 43 pt is 15 mm; a module is at most 0.39 mm and, for a parcel barcode, at least 0.33 mm (the cell is 88 mm wide). */
const BARCODE = { heading: 16, caption: 14, height: 43, below: 18, module: 1.1 };

export function render(model: DocumentModel): Promise<Buffer> {
  const rtl = model.lang === "ar";
  const doc = new PDFDocument({
    size: "A4",
    margin: 0,
    // No default font: pdfkit would parse it again at every `font("latin")`, so a long address would hold every other request.
    font: "",
    lang: model.lang,
    displayTitle: true,
    info: {
      Title: `${model.title} ${model.number.value.text}`,
      CreationDate: model.documentDate,
      ModDate: model.documentDate,
    },
  });
  const done = open(doc);
  const { left, text, line, direction, widthOf } = canvas(doc, {
    width: PAGE.width,
    margin: PAGE.margin,
    rtl,
  });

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
  y = Math.max(party(model.seller, half), party(model.buyer, other)) + (model.compact ? 6 : 12);

  for (const [i, field] of model.extra.entries()) {
    const box = i % 2 === 0 ? half : other;
    const next = text(field.value, box, label(field.label, box, y), { bold: true });
    if (i % 2 === 1 || i === model.extra.length - 1) y = next + (model.compact ? 2 : 8);
  }

  // Table: the last column holds to the end side.
  const { headers, rows } = model.table;
  if (rows.length > 0) {
    const gap = model.compact ? 1 : 10;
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
      return at + (model.compact ? 22 : 26);
    };
    y = head(room(y + (model.compact ? 4 : 10), 60));
    for (const row of rows) {
      const height = Math.max(...row.map((cell) => cell.length)) * 16 + gap + 2;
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
      rule(bottom - (model.compact ? 12 : 6));
      y = bottom + gap;
    }
  }

  // Totals at the end side; the one that counts is marked, else it is the last line.
  // With barcodes to fit below (the order slip), the cash on delivery stands on the total's line, at the start side, to spare the height.
  const inline = model.barcodes !== undefined && model.totals.length === 1;
  y = room(y + 6, inline && model.settlement.length > 0 ? 34 : model.totals.length * 20);
  const totalsTop = y;
  const totalLabel: Box = { at: WIDTH - 300, width: 180 };
  const totalValue: Box = { at: WIDTH - 110, width: 110, align: "end" };
  const marked = model.totals.findIndex((field) => field.strong);
  const main = marked === -1 ? model.totals.length - 1 : marked;
  for (const [i, field] of model.totals.entries()) {
    const strong = i === main;
    const style: Style = strong ? { size: 12, bold: true } : {};
    const a = label(field.label, totalLabel, y, strong ? { ...style, color: INK } : style);
    const b = text(field.value, totalValue, y, style);
    y = Math.max(a, b) + 3;
  }

  const stacked = (field: Field, box: Box, at: number): number =>
    text(field.value, box, label(field.label, box, at), { bold: true });
  if (inline && model.settlement[0]) {
    y = Math.max(y, stacked(model.settlement[0], { at: 0, width: WIDTH - 310 }, totalsTop - 4));
  } else if (model.settlement.length > 0) {
    y = room(y + 16, 44);
    const boxes = [half, other];
    y = Math.max(...model.settlement.map((f, i) => stacked(f, boxes[i % 2]!, y))) + 4;
  }

  // GES-10: the terms of a merchant quote. A line of two is never split over two pages.
  const details = model.details ?? [];
  for (let i = 0; i < details.length; i += 2) {
    y = room(y + (i === 0 ? 8 : 0), 44);
    const boxes = [half, other];
    y = Math.max(...details.slice(i, i + 2).map((f, n) => stacked(f, boxes[n]!, y))) + 8;
  }

  // LIV-05 BO-08: the parcel barcodes of the order slip, two to a line; a cell is never split over two pages.
  if (model.barcodes) {
    const { title, items } = model.barcodes;
    const cell = WIDTH / 2;
    const above = items.some((item) => item.caption) ? BARCODE.caption : 2;
    const height = above + BARCODE.height + BARCODE.below;
    const centered = (value: string, at: number, baseline: number, style: Style, ltr?: boolean) => {
      const dir = direction({ text: value, ...(ltr ? { ltr } : {}) });
      const width = widthOf(value, dir, style);
      line(value, dir, { at: at + (cell - width) / 2, width }, baseline, style);
    };
    for (let i = 0; i < items.length; i += 2) {
      // The heading stays with the first line.
      y = room(y + (i === 0 ? 8 : 0), height + (i === 0 ? BARCODE.heading : 0));
      if (i === 0) {
        label(title, full, y, { bold: true });
        rule(y + 8);
        y += BARCODE.heading;
      }
      items.slice(i, i + 2).forEach(({ caption, code }, column) => {
        const at = column * cell;
        if (caption) centered(caption, at, y + 9, { size: 9, color: SOFT });
        const modules = barModules(code);
        // At least 10 modules of quiet zone on each side, inside the cell.
        const unit = Math.min(cell / (modules + 20), BARCODE.module);
        drawBars(doc, code, {
          x: left({ at, width: cell }) + (cell - modules * unit) / 2,
          y: y + above,
          unit,
          height: BARCODE.height,
        });
        centered(code, at, y + above + BARCODE.height + 12, { size: 10, bold: true }, true);
      });
      // Air between two lines of cells, so a caption reads with its own bars.
      y += height + (i + 2 < items.length ? 8 : 0);
    }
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
