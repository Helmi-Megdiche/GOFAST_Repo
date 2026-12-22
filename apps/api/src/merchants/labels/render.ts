import { setImmediate } from "node:timers/promises";
import PDFDocument from "pdfkit";
import { code128 } from "@fastgo/domain";
import { PRINT_COLORS } from "@fastgo/ui/print-colors";
import { canvas, open, type Box, type Style, type TextValue } from "../../pdf/canvas.ts";
import { LOGO } from "./logo.ts";
import type { Label, LabelsModel } from "./model.ts";

// PRO-06 (P09): one A6 page per label. Arabic mirrors the label (pdf/canvas.ts); the logo, the barcode and the phone are never mirrored.

/** A6 in points. */
const PAGE = { width: 297.64, height: 419.53, margin: 18 };
const WIDTH = PAGE.width - 2 * PAGE.margin;
const LOGO_WIDTH = 140;
/** The bars start here whatever the text above; 72 pt is 25 mm. */
const BARS = { top: 303, height: 72 };
/** The widest module (0.53 mm), so a short code does not get huge bars. */
const MAX_MODULE = 1.5;

/** Pages drawn before the event loop gets a turn (about 50 ms). */
const PAGES_PER_TURN = 20;

export async function render(model: LabelsModel): Promise<Buffer> {
  const rtl = model.lang === "ar";
  const doc = new PDFDocument({
    size: [PAGE.width, PAGE.height],
    margin: 0,
    autoFirstPage: false,
    // No default font: pdfkit would open it by its path, then parse it again at every `font("latin")` (a second per page or so).
    font: "",
    lang: model.lang,
    displayTitle: true,
    info: { Title: model.title, CreationDate: model.documentDate, ModDate: model.documentDate },
  });
  const done = open(doc);
  const { left, direction, widthOf, wrap, line } = canvas(doc, {
    width: PAGE.width,
    margin: PAGE.margin,
    rtl,
  });
  // Opened once, so the file holds one copy of the image.
  const logo = (doc as unknown as { openImage(src: Buffer): Buffer }).openImage(LOGO.png);
  const full: Box = { at: 0, width: WIDTH };

  /** At most `max` lines from baseline `y`, the last one ending with "…" when text is left out. Returns the baseline after them. */
  const capped = (value: TextValue, y: number, max: number, s: Style): number => {
    const dir = direction(value);
    const lines = wrap(value.text, dir, WIDTH, s, max + 1);
    if (lines.length > max) {
      const last = Array.from(lines[max - 1]!);
      while (last.length > 0 && widthOf(`${last.join("")}…`, dir, s) > WIDTH) last.pop();
      lines.splice(max - 1, lines.length, `${last.join("").trimEnd()}…`);
    }
    for (const content of lines) {
      line(content, dir, full, y, s);
      y += s.size! * 1.35;
    }
    return y;
  };

  const barcode = (text: string) => {
    const widths = code128(text);
    const modules = widths.reduce((sum, w) => sum + w, 0);
    // Centered on the page, with at least 12 modules of quiet zone on each side.
    const unit = Math.min(WIDTH / modules, PAGE.width / (modules + 24), MAX_MODULE);
    let x = (PAGE.width - modules * unit) / 2;
    widths.forEach((w, i) => {
      if (i % 2 === 0) doc.rect(x, BARS.top, w * unit, BARS.height);
      x += w * unit;
    });
    doc.fill(PRINT_COLORS.ink);
    const style: Style = { size: 13, bold: true };
    const width = widthOf(text, "ltr", style);
    line(text, "ltr", { at: (WIDTH - width) / 2, width }, BARS.top + BARS.height + 20, style);
  };

  const page = (label: Label) => {
    doc.addPage();
    const logoBox: Box = { at: 0, width: LOGO_WIDTH };
    doc.image(logo, left(logoBox), PAGE.margin, { width: LOGO_WIDTH });
    if (label.count)
      line(
        label.count,
        direction({ text: label.count }),
        { at: LOGO_WIDTH, width: WIDTH - LOGO_WIDTH, align: "end" },
        PAGE.margin + 20,
        { size: 13, bold: true },
      );
    doc
      .moveTo(PAGE.margin, 58)
      .lineTo(PAGE.width - PAGE.margin, 58)
      .lineWidth(0.8)
      .strokeColor(PRINT_COLORS.line)
      .stroke();

    line(model.recipient, direction({ text: model.recipient }), full, 78, {
      size: 10,
      color: PRINT_COLORS.muted,
    });
    // Each block is capped, so the longest of all ends above the bars.
    let y = 104;
    if (label.name) y = capped({ text: label.name }, y, 2, { size: 21, bold: true });
    if (label.phone) y = capped({ text: label.phone, ltr: true }, y, 1, { size: 15 }) + 6;
    if (label.address) y = capped({ text: label.address }, y, 3, { size: 14 });
    if (label.landmark)
      y = capped({ text: label.landmark }, y + 2, 2, { size: 12, color: PRINT_COLORS.muted });
    if (label.city) capped({ text: label.city }, y + 7, 1, { size: 16, bold: true });

    barcode(label.barcode);
  };

  for (const [i, label] of model.labels.entries()) {
    // Up to 500 pages: the other requests get their turn in between.
    if (i > 0 && i % PAGES_PER_TURN === 0) await setImmediate();
    page(label);
  }
  doc.end();
  return done;
}
