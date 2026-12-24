import { setImmediate } from "node:timers/promises";
import PDFDocument from "pdfkit";
import type { components } from "@fastgo/contract";
import { formatDate } from "@fastgo/i18n/format";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import { PRINT_COLORS } from "@fastgo/ui/print-colors";
import { canvas, open, type Box, type Style, type TextValue } from "../../pdf/canvas.ts";

// XB4 (BO-17, T31): the tables of a report on screen as an A4 file. Every cell is the text sent, so the file cannot give another figure.
// Arabic mirrors the page (pdf/canvas.ts). PROVISIONAL (the cahier gives no layout): the look of the invoice documents.

export type ReportPdf = components["schemas"]["ReportPdfRequest"];
type Table = ReportPdf["tables"][number];

const catalogs = { fr, en, ar } as const;
const SOFT = PRINT_COLORS.muted;
const RULE = PRINT_COLORS.line;
const ACCENT = PRINT_COLORS.accent;

const A4 = { short: 595.28, long: 841.89 };
const MARGIN = 40;
/** The most columns of a page held upright. */
const UPRIGHT_COLUMNS = 7;
/** Between the text of two columns. */
const GAP = 8;
/** A column asks for no more than this before the space is shared, so one long cell does not squeeze the others. */
const WIDEST = 190;
/** How many of a column's longest texts are measured to share the width. */
const SAMPLE = 12;
/** The time worked, in milliseconds, before other requests get a turn. */
const TURN = 20;
/** The most lines of one cell; what is over is marked with an ellipsis. */
const CELL_LINES = 6;
/** The longest piece of a word: a longer one is cut there first, as finding where it must be cut costs a measure per try. */
const PIECE = 30;

const LONG_WORD = new RegExp(`(\\S{${PIECE}})(?=\\S)`, "gu");
/** Marks a cut inside a word (a noncharacter: no font has it, so it takes no width), so that two pieces on one line are joined again without a space. */
const CUT = "\uFDD0";
const pieces = (text: string): string => text.replaceAll(CUT, "").replace(LONG_WORD, `$1${CUT} `);
const joined = (line: string): string => line.replaceAll(`${CUT} `, "").replaceAll(CUT, "");

export async function renderReport(report: ReportPdf): Promise<Buffer> {
  const t = catalogs[report.lang].apiPdf.report;
  const rtl = report.lang === "ar";
  const upright = report.tables.every((table) => table.columns.length <= UPRIGHT_COLUMNS);
  const page = upright
    ? { width: A4.short, height: A4.long }
    : { width: A4.long, height: A4.short };
  const width = page.width - 2 * MARGIN;
  /** Nothing of a table or of the note goes below: the footer is there. */
  const bottom = page.height - MARGIN - 18;

  // The title of the screen, from the same key.
  const title = catalogs[report.lang].backoffice.reports[report.report].title;
  const readAt = new Date(report.generated_at);
  const doc = new PDFDocument({
    size: "A4",
    layout: upright ? "portrait" : "landscape",
    margin: 0,
    // No default font, as in the invoice documents.
    font: "",
    lang: report.lang,
    displayTitle: true,
    // The footer says how many pages there are: it is written once they all exist.
    bufferPages: true,
    info: {
      Title: `${title} ${report.from} ${report.to}`,
      CreationDate: readAt,
      ModDate: readAt,
    },
  });
  const done = open(doc);
  const { left, direction, widthOf, wrap, line } = canvas(doc, {
    width: page.width,
    margin: MARGIN,
    rtl,
  });

  let turn = performance.now();
  const breathe = async () => {
    if (performance.now() - turn < TURN) return;
    await setImmediate();
    turn = performance.now();
  };

  const rule = (y: number) => {
    doc
      .moveTo(MARGIN, y)
      .lineTo(page.width - MARGIN, y)
      .lineWidth(0.7)
      .strokeColor(RULE)
      .stroke();
  };

  /** A value cut into the lines of a column; what is over `max` lines is marked with an ellipsis. */
  type Lines = { dir: "ltr" | "rtl"; lines: string[] };
  const cut = (value: TextValue, size: number, max: number, s: Style = {}): Lines => {
    const dir = direction(value);
    const lines = wrap(pieces(value.text), dir, size, s, max + 1).map(joined);
    if (lines.length > max) {
      lines.length = max;
      lines[max - 1] = `${lines[max - 1]}…`;
    }
    return { dir, lines };
  };
  const leading = (s: Style) => (s.size ?? 10) * 1.45;
  /** Draws the lines from the top `y` and returns the height they take. */
  const draw = ({ dir, lines }: Lines, box: Box, y: number, s: Style = {}): number => {
    lines.forEach((text, i) => line(text, dir, box, y + (s.size ?? 10) + i * leading(s), s));
    return lines.length * leading(s);
  };
  const full: Box = { at: 0, width };
  /** A wrapped paragraph over the whole width; it returns the top after it. */
  const paragraph = (text: string, y: number, s: Style = {}): number =>
    y + draw(cut({ text }, width, 20, s), full, y, s);

  // Head: the accent bar, the title, the period and when the figures were read.
  doc.rect(left({ at: 0, width: 72 }), MARGIN - 12, 72, 4).fill(ACCENT);
  const day = (value: string) => formatDate(`${value}T12:00:00Z`, report.lang);
  let y = paragraph(title, MARGIN, { size: 18, bold: true }) + 2;
  y = paragraph(t.period.replace("{from}", day(report.from)).replace("{to}", day(report.to)), y);
  y = paragraph(t.readAt.replace("{time}", formatDate(readAt, report.lang, "dateTime")), y, {
    size: 9,
    color: SOFT,
  });
  y += 4;
  rule(y);
  y += 14;

  const style: Style = { size: upright ? 9 : 8 };
  const headStyle: Style = { ...style, bold: true, color: SOFT };

  /**
   * The width of each column: what its longest texts take when there is room, never under its longest word while there is room for that.
   * The first column is the widest of a table with room to spare.
   */
  const widths = async ({ columns, rows }: Table): Promise<number[]> => {
    const wanted: { min: number; natural: number }[] = [];
    for (const [i, column] of columns.entries()) {
      await breathe();
      const longest = rows
        .map((row) => pieces(row[i]!))
        .sort((a, b) => b.length - a.length)
        .slice(0, SAMPLE);
      let min = 0;
      let natural = 0;
      for (const [n, text] of [pieces(column.label), ...longest].entries()) {
        const s = n === 0 ? headStyle : style;
        const dir = direction({ text, ltr: n > 0 && column.numeric });
        for (const word of text.split(/[ \t\r\n]+/))
          min = Math.max(min, widthOf(word, dir, s) + 0.5);
        // A header may wrap: only the cells ask for their whole width.
        if (n > 0) natural = Math.max(natural, widthOf(text, dir, s) + 0.5);
      }
      min = Math.min(min, WIDEST) + GAP;
      wanted.push({ min, natural: Math.max(min, Math.min(natural, WIDEST) + GAP) });
    }
    const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
    const others = wanted.slice(1).map((w) => w.natural);
    wanted[0]!.natural = Math.max(wanted[0]!.natural, (1.6 * sum(others)) / others.length);
    const min = sum(wanted.map((w) => w.min));
    const natural = sum(wanted.map((w) => w.natural));
    if (natural <= width) {
      const spare = width - natural;
      return wanted.map(
        (w, i) => w.natural + (i === 0 ? spare / 2 : spare / 2 / (wanted.length - 1)),
      );
    }
    if (min >= width) return wanted.map((w) => (w.min * width) / min);
    return wanted.map((w) => w.min + ((width - min) * (w.natural - w.min)) / (natural - min));
  };

  for (const table of report.tables) {
    await breathe();
    const columns = await widths(table);
    let at = 0;
    const boxes: Box[] = columns.map((w, i) => {
      const box: Box = {
        at: at + (i === 0 ? 0 : GAP / 2),
        width: w - (i === 0 || i === columns.length - 1 ? GAP / 2 : GAP),
        align: table.columns[i]!.numeric ? "end" : "start",
      };
      at += w;
      return box;
    });

    const heading: Style = { size: 11, bold: true };
    const name = cut({ text: table.title }, width, 4, heading);
    const headers = table.columns.map((c, i) =>
      cut({ text: c.label }, boxes[i]!.width, 8, headStyle),
    );
    const headHeight = Math.max(...headers.map((h) => h.lines.length)) * leading(headStyle) + 8;
    const titleHeight = name.lines.length * leading(heading) + 4;
    const cells = (row: string[]): Lines[] =>
      row.map((text, i) =>
        cut({ text, ltr: table.columns[i]!.numeric }, boxes[i]!.width, CELL_LINES, style),
      );
    const height = (row: Lines[]) =>
      Math.max(1, ...row.map((c) => c.lines.length)) * leading(style) + 6;
    const header = () => {
      headers.forEach((h, i) => draw(h, boxes[i]!, y, headStyle));
      y += headHeight;
      rule(y - 4);
    };

    // The title goes on only with its header and first row.
    let row = table.rows.length > 0 ? cells(table.rows[0]!) : null;
    if (y + titleHeight + headHeight + (row ? height(row) : leading(style)) > bottom) {
      doc.addPage();
      y = MARGIN;
    }
    draw(name, full, y, heading);
    y += titleHeight;
    header();
    if (!row) y = paragraph(t.empty, y, { ...style, color: SOFT });
    for (let i = 0; row;) {
      const h = height(row);
      if (y + h > bottom) {
        doc.addPage();
        y = MARGIN;
        header();
      }
      row.forEach((c, n) => draw(c, boxes[n]!, y, style));
      y += h;
      rule(y - 3);
      await breathe();
      const next = table.rows[++i];
      row = next ? cells(next) : null;
    }
    y += 16;
  }

  if (report.note.trim()) {
    const s: Style = { size: 8, color: SOFT };
    const { dir, lines } = cut({ text: report.note }, width, 30, s);
    // Kept in one piece: 1000 characters, the most the contract takes, are far from a page.
    if (y + lines.length * leading(s) > bottom) {
      doc.addPage();
      y = MARGIN;
    }
    draw({ dir, lines }, full, y, s);
  }

  const { count } = doc.bufferedPageRange();
  for (let i = 0; i < count; i++) {
    doc.switchToPage(i);
    // In Arabic the two numbers stay in their left to right order.
    const numbers = `${i + 1} / ${count}`;
    const text = t.page.replace("{page} / {total}", rtl ? `\u2066${numbers}\u2069` : numbers);
    rule(page.height - MARGIN - 8);
    line(text, direction({ text }), { at: 0, width, align: "end" }, page.height - MARGIN + 6, {
      size: 8,
      color: SOFT,
    });
  }
  doc.end();
  return done;
}
