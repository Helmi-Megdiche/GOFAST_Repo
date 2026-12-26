import { setImmediate } from "node:timers/promises";
import PDFDocument from "pdfkit";
import { PRINT_COLORS } from "@fastgo/ui/print-colors";
import { barModules, drawBars } from "../../pdf/barcode.ts";
import { canvas, open, type Box, type Style, type TextValue } from "../../pdf/canvas.ts";
import { THERMAL_LOGO } from "./logo-thermal.ts";
import { LOGO } from "./logo.ts";
import type { Label, LabelFormat, LabelsModel } from "./model.ts";

// PRO-06 (P09): one page per label, A6 or 100 × 150 mm thermal: one drawing, two layouts. Arabic mirrors the label (pdf/canvas.ts); the
// logo, the barcode and the phone are never mirrored.

type Layout = {
  /** The page in points. */
  size: [number, number];
  /** The width the text is laid out on. */
  width: number;
  margin: number;
  /** The text and the bars, where a style names no other. */
  ink: string;
  logo: { png: Buffer; width: number };
  /** Baseline of "n / total". */
  countY: number;
  rule: { y: number; width: number; color: string };
  caption: { y: number; style: Style };
  /** First baseline of the recipient's block. */
  top: number;
  name: Style;
  phone: Style;
  address: Style;
  landmark: Style;
  city: Style;
  bars: {
    top: number;
    height: number;
    /** The left edge of the bars and the width of one module, for a code `modules` wide. */
    fit(modules: number): { x: number; unit: number };
  };
  code: Style;
  /** Asks the print dialog not to scale the pages. */
  noScaling: boolean;
};

const A6: Layout = {
  size: [297.64, 419.53],
  width: 297.64,
  margin: 18,
  ink: PRINT_COLORS.ink,
  logo: { png: LOGO.png, width: 140 },
  countY: 38,
  rule: { y: 58, width: 0.8, color: PRINT_COLORS.line },
  caption: { y: 78, style: { size: 10, color: PRINT_COLORS.muted } },
  top: 104,
  name: { size: 21, bold: true },
  phone: { size: 15 },
  address: { size: 14 },
  landmark: { size: 12, color: PRINT_COLORS.muted },
  city: { size: 16, bold: true },
  bars: {
    top: 303,
    // 25 mm.
    height: 72,
    // Centered on the page, with at least 12 modules of quiet zone on each side; 1.5 pt (0.53 mm) at most, so a short code does not get
    // huge bars.
    fit: (modules) => {
      const unit = Math.min((297.64 - 2 * 18) / modules, 297.64 / (modules + 24), 1.5);
      return { x: (297.64 - modules * unit) / 2, unit };
    },
  },
  code: { size: 13, bold: true },
  noScaling: false,
};

/** One dot of a 203 dpi label printer (8 per mm), in points. */
const DOT = 72 / 25.4 / 8;
/** 100 mm. */
const THERMAL_DOTS = 800;

// A thermal head is on or off: everything is pure black, or a driver would turn it into dots. What must stay sharp sits on whole dots.
const THERMAL: Layout = {
  // 100 × 150 mm.
  size: [283.46, 425.2],
  width: THERMAL_DOTS * DOT,
  // 4 mm.
  margin: 32 * DOT,
  ink: PRINT_COLORS.black,
  // One pixel of the image per dot.
  logo: { png: THERMAL_LOGO.png, width: THERMAL_LOGO.width * DOT },
  countY: 32,
  rule: { y: 136 * DOT, width: 3 * DOT, color: PRINT_COLORS.black },
  caption: { y: 66, style: { size: 11 } },
  top: 92,
  name: { size: 22, bold: true },
  phone: { size: 16 },
  address: { size: 15 },
  landmark: { size: 13 },
  city: { size: 18, bold: true },
  bars: {
    top: 880 * DOT,
    // 27 mm.
    height: 216 * DOT,
    // A module is a whole number of dots (3, then 2 or 1 for a longer code, with 10 modules blank on each side), and so is the left edge.
    fit: (modules) => {
      const dots = Math.max(1, Math.min(3, Math.floor(THERMAL_DOTS / (modules + 20))));
      return { x: Math.floor((THERMAL_DOTS - modules * dots) / 2) * DOT, unit: dots * DOT };
    },
  },
  code: { size: 15, bold: true },
  noScaling: true,
};

const LAYOUTS: Record<LabelFormat, Layout> = { a6: A6, thermal: THERMAL };

/** Pages drawn before the event loop gets a turn (about 50 ms). */
const PAGES_PER_TURN = 20;

export async function render(model: LabelsModel, format: LabelFormat = "a6"): Promise<Buffer> {
  const layout = LAYOUTS[format];
  const { margin, rule, bars } = layout;
  const width = layout.width - 2 * margin;
  const rtl = model.lang === "ar";
  const doc = new PDFDocument({
    size: layout.size,
    margin: 0,
    autoFirstPage: false,
    // No default font: pdfkit would open it by its path, then parse it again at every `font("latin")` (a second per page or so).
    font: "",
    lang: model.lang,
    displayTitle: true,
    info: { Title: model.title, CreationDate: model.documentDate, ModDate: model.documentDate },
  });
  const done = open(doc);
  if (layout.noScaling) {
    // Scaled to "fit the page", the bars would leave the printer's dots. pdfkit made this dictionary for `displayTitle`.
    const { _root } = doc as unknown as {
      _root: { data: { ViewerPreferences: { data: Record<string, unknown> } } };
    };
    _root.data.ViewerPreferences.data.PrintScaling = "None";
  }
  const { left, direction, widthOf, wrap, ...text } = canvas(doc, {
    width: layout.width,
    margin,
    rtl,
  });
  const line: typeof text.line = (content, dir, box, y, s) =>
    text.line(content, dir, box, y, { color: layout.ink, ...s });
  // Opened once, so the file holds one copy of the image.
  const logo = (doc as unknown as { openImage(src: Buffer): Buffer }).openImage(layout.logo.png);
  const full: Box = { at: 0, width };

  /** At most `max` lines from baseline `y`, the last one ending with "…" when text is left out. Returns the baseline after them. */
  const capped = (value: TextValue, y: number, max: number, s: Style): number => {
    const dir = direction(value);
    const lines = wrap(value.text, dir, width, s, max + 1);
    if (lines.length > max) {
      const last = Array.from(lines[max - 1]!);
      while (last.length > 0 && widthOf(`${last.join("")}…`, dir, s) > width) last.pop();
      lines.splice(max - 1, lines.length, `${last.join("").trimEnd()}…`);
    }
    for (const content of lines) {
      line(content, dir, full, y, s);
      y += s.size! * 1.35;
    }
    return y;
  };

  const barcode = (text: string) => {
    const modules = barModules(text);
    drawBars(doc, text, {
      ...bars.fit(modules),
      y: bars.top,
      height: bars.height,
      color: layout.ink,
    });
    const textWidth = widthOf(text, "ltr", layout.code);
    const box: Box = { at: (width - textWidth) / 2, width: textWidth };
    line(text, "ltr", box, bars.top + bars.height + 20, layout.code);
  };

  const page = (label: Label) => {
    doc.addPage();
    const logoWidth = layout.logo.width;
    doc.image(logo, left({ at: 0, width: logoWidth }), margin, { width: logoWidth });
    if (label.count)
      line(
        label.count,
        direction({ text: label.count }),
        { at: logoWidth, width: width - logoWidth, align: "end" },
        layout.countY,
        { size: 13, bold: true },
      );
    doc
      .moveTo(margin, rule.y)
      .lineTo(layout.width - margin, rule.y)
      .lineWidth(rule.width)
      .strokeColor(rule.color)
      .stroke();

    const { caption } = layout;
    line(model.recipient, direction({ text: model.recipient }), full, caption.y, caption.style);
    // Each block is capped, so the longest of all ends above the bars.
    let y = layout.top;
    if (label.name) y = capped({ text: label.name }, y, 2, layout.name);
    if (label.phone) y = capped({ text: label.phone, ltr: true }, y, 1, layout.phone) + 6;
    if (label.address) y = capped({ text: label.address }, y, 3, layout.address);
    if (label.landmark) y = capped({ text: label.landmark }, y + 2, 2, layout.landmark);
    if (label.city) capped({ text: label.city }, y + 7, 1, layout.city);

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
