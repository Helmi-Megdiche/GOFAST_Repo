import { strToU8, zipSync } from "fflate";
import type { Cell, ColumnKind, ReportTable } from "./report-tables";

// BO-17 T31: a small .xlsx writer for the reports of A29 (one sheet per table). Figures are numbers, texts are inline strings, never
// formulas.

export type Workbook = {
  /** Written above every table: the title of the report, its period and the time of the read. */
  heading: string[];
  tables: ReportTable[];
  rightToLeft: boolean;
};

const SHEET_NAME_MAX = 31;

/** The characters XML 1.0 forbids, lone surrogates included. */
const FORBIDDEN = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;

const xml = (text: string): string =>
  text
    .replace(FORBIDDEN, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\r/g, "&#13;");

/** Unique whatever the case, at most 31 characters, without []:*?/\ and without a quote at either end. */
export function sheetNames(titles: string[]): string[] {
  const taken = new Set<string>();
  return titles.map((title) => {
    const base = title.replace(FORBIDDEN, "").replace(/[[\]:*?/\\]/g, " ");
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? "" : ` (${n})`;
      const name =
        (base.slice(0, SHEET_NAME_MAX - suffix.length).replace(/^['\s]+|['\s]+$/g, "") || "Sheet") +
        suffix;
      if (taken.has(name.toLowerCase())) continue;
      taken.add(name.toLowerCase());
      return name;
    }
  });
}

/** Millimes as dinars with exactly 3 decimals, worked on the digits: no float. */
export function dinars(millimes: number): string {
  const digits = String(Math.abs(millimes)).padStart(4, "0");
  return `${millimes < 0 ? "-" : ""}${digits.slice(0, -3)}.${digits.slice(-3)}`;
}

// The styles, in the order of <cellXfs>.
const HEADER = 1;
const STYLE = {
  count: 2,
  money: 3,
  date: 4,
  average: 5,
  rate0: 6,
  rate1: 7,
  title: 8,
  figureHeader: 9,
} as const;

const STYLES = `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="5"><numFmt numFmtId="164" formatCode="#,##0.000&quot; TND&quot;"/><numFmt numFmtId="165" formatCode="yyyy-mm-dd"/><numFmt numFmtId="166" formatCode="0.0"/><numFmt numFmtId="167" formatCode="0%"/><numFmt numFmtId="168" formatCode="0.0%"/></numFmts><fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="14"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFD9D9D9"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="10"><xf xfId="0"/><xf xfId="0" fontId="1" fillId="2" applyFont="1" applyFill="1"/><xf xfId="0" numFmtId="3" applyNumberFormat="1"/><xf xfId="0" numFmtId="164" applyNumberFormat="1"/><xf xfId="0" numFmtId="165" applyNumberFormat="1"/><xf xfId="0" numFmtId="166" applyNumberFormat="1"/><xf xfId="0" numFmtId="167" applyNumberFormat="1"/><xf xfId="0" numFmtId="168" applyNumberFormat="1"/><xf xfId="0" fontId="2" applyFont="1"/><xf xfId="0" fontId="1" fillId="2" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="right"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

/** A1, B1 ... Z1, AA1. */
function reference(column: number, row: number): string {
  let letters = "";
  for (let n = column + 1; n > 0; n = Math.floor((n - 1) / 26))
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return `${letters}${row}`;
}

const textXml = (ref: string, text: string, style = 0): string =>
  `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xml(text)}</t></is></c>`;
const numberXml = (ref: string, value: string, style: number): string =>
  `<c r="${ref}" s="${style}"><v>${value}</v></c>`;

/** Days since 1899-12-30, the day 0 of a spreadsheet. */
const serialDay = (date: string): number =>
  (Date.parse(`${date}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86_400_000;

/** A rate in percent as a fraction, moving the point in the digits (45.3 -> 0.453). */
const fraction = (percent: number, decimals: number): string =>
  (percent / 100).toFixed(decimals + 2);

function cellXml(ref: string, cell: Cell, kind: ColumnKind): string {
  const { value, decimals = 0 } = cell;
  // An empty figure stays empty: the dash of the screen would be a text among numbers.
  if (value === null) return "";
  if (typeof value === "string")
    return kind === "date"
      ? numberXml(ref, String(serialDay(value)), STYLE.date)
      : textXml(ref, value);
  if (kind === "money") return numberXml(ref, dinars(value), STYLE.money);
  if (kind === "rate")
    return numberXml(ref, fraction(value, decimals), decimals ? STYLE.rate1 : STYLE.rate0);
  if (kind === "average") return numberXml(ref, value.toFixed(1), STYLE.average);
  return numberXml(ref, String(value), STYLE.count);
}

function sheetXml(table: ReportTable, heading: string[], rightToLeft: boolean): string {
  // The heading, one empty row, then the column labels, kept on screen while the rows scroll.
  const header = heading.length + 2;
  const rows = [
    ...heading.map(
      (line, i) =>
        `<row r="${i + 1}">${textXml(reference(0, i + 1), line, i === 0 ? STYLE.title : 0)}</row>`,
    ),
    `<row r="${header}">${table.columns
      .map((c, i) =>
        textXml(
          reference(i, header),
          c.label,
          c.kind === "text" || c.kind === "date" ? HEADER : STYLE.figureHeader,
        ),
      )
      .join("")}</row>`,
    ...table.rows.map((cells, r) => {
      const row = header + 1 + r;
      return `<row r="${row}">${cells
        .map((cell, i) => cellXml(reference(i, row), cell, table.columns[i]!.kind))
        .join("")}</row>`;
    }),
  ];
  const widths = table.columns.map((column, i) => {
    const longest = Math.max(column.label.length, ...table.rows.map((r) => r[i]!.text.length));
    return `<col min="${i + 1}" max="${i + 1}" width="${Math.min(50, Math.max(10, longest + 3))}" customWidth="1"/>`;
  });
  return `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><sheetViews><sheetView workbookViewId="0"${
    rightToLeft ? ' rightToLeft="1"' : ""
  }><pane ySplit="${header}" topLeftCell="A${header + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A${header + 1}" sqref="A${header + 1}"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/><cols>${widths.join("")}</cols><sheetData>${rows.join("")}</sheetData><pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/></worksheet>`;
}

const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const RELATIONS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006";
const TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml";

export function xlsxFile({ heading, tables, rightToLeft }: Workbook): Uint8Array<ArrayBuffer> {
  const names = sheetNames(tables.map((t) => t.title));
  const relation = (id: number, type: string, target: string) =>
    `<Relationship Id="rId${id}" Type="${RELATIONS}/${type}" Target="${target}"/>`;
  const relationships = (list: string) =>
    `<Relationships xmlns="${PACKAGE}/relationships">${list}</Relationships>`;
  const parts: Record<string, string> = {
    "[Content_Types].xml": `<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${TYPE}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${TYPE}.styles+xml"/>${names
      .map(
        (_, i) =>
          `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${TYPE}.worksheet+xml"/>`,
      )
      .join("")}</Types>`,
    "_rels/.rels": relationships(relation(1, "officeDocument", "xl/workbook.xml")),
    "xl/workbook.xml": `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${RELATIONS}"><sheets>${names
      .map((name, i) => `<sheet name="${xml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
      .join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": relationships(
      names.map((_, i) => relation(i + 1, "worksheet", `worksheets/sheet${i + 1}.xml`)).join("") +
        relation(names.length + 1, "styles", "styles.xml"),
    ),
    "xl/styles.xml": STYLES,
  };
  tables.forEach((table, i) => {
    parts[`xl/worksheets/sheet${i + 1}.xml`] = sheetXml(table, heading, rightToLeft);
  });
  return zipSync(
    Object.fromEntries(
      Object.entries(parts).map(([path, body]) => [path, strToU8(DECLARATION + body)]),
    ),
  );
}
