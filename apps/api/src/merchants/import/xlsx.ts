import { unzipSync } from "fflate";
import { type Row, rowCollector, SheetError } from "./sheet.ts";
import { readXml } from "./xml.ts";

/**
 * What the parts we read may hold once inflated (PROVISIONAL, MER5, review S1): 1 000 lines of the import columns are about 1 MB of
 * sheet XML; 10 MB keeps a margin and bounds the parse (a 48 MB sheet held the event loop 1.4 s).
 */
export const MAX_UNCOMPRESSED_BYTES = 10 * 1024 * 1024;
/** Columns past this one are ignored (the columns of the import are among the first). */
const MAX_COLUMNS = 1000;

/**
 * Inflates only the named entries. The declared sizes are added up before anything is inflated, and fflate writes into a
 * buffer of the declared size, so an entry that lies cannot take more memory than it declared.
 */
function entries(bytes: Uint8Array, names: (name: string) => boolean): Map<string, string> {
  let declared = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: (f) => {
        if (!names(f.name)) return false;
        declared += f.originalSize;
        if (declared > MAX_UNCOMPRESSED_BYTES) throw new SheetError("tooLarge");
        return true;
      },
    });
  } catch (error) {
    if (error instanceof SheetError) throw error;
    throw new SheetError("unreadable");
  }
  return new Map(Object.entries(files).map(([n, b]) => [n, new TextDecoder().decode(b)]));
}

/** The path of the first sheet of the workbook, in the order the person sees the tabs. */
function firstSheet(workbook: string, rels: string): string {
  let id: string | undefined;
  readXml(workbook, {
    open: (name, a) => {
      if (name === "sheet") id ??= a["r:id"];
    },
  });
  let target: string | undefined;
  readXml(rels, {
    open: (name, a) => {
      if (name === "Relationship" && a.Id === id) target = a.Target;
    },
  });
  if (!target) throw new SheetError("unreadable");
  return target.startsWith("/") ? target.slice(1) : `xl/${target}`;
}

/** The text of each shared string; the phonetic guides (`rPh`) are not part of it. */
function sharedStrings(xml: string): string[] {
  const out: string[] = [];
  let text = "";
  let inT = false;
  let phonetic = false;
  readXml(xml, {
    open: (name) => {
      if (name === "si") text = "";
      else if (name === "rPh") phonetic = true;
      else if (name === "t") inT = !phonetic;
    },
    text: (t) => {
      if (inT) text += t;
    },
    close: (name) => {
      if (name === "si") out.push(text);
      else if (name === "rPh") phonetic = false;
      else if (name === "t") inT = false;
    },
  });
  return out;
}

/** `B12` is column 1 (A is 0). */
function columnOf(ref: string): number {
  let n = 0;
  for (const c of /^[A-Z]{0,4}/.exec(ref)![0]) n = n * 26 + c.charCodeAt(0) - 64;
  return n - 1;
}

/**
 * A number cell is a double, written with up to 17 digits (1.1 is often `1.1000000000000001`): it is read back as the
 * spreadsheet shows it (15 significant digits). The text then goes through the same decimal reader as a CSV cell.
 */
const shown = (raw: string): string => {
  const n = Number(raw);
  return raw.trim() !== "" && Number.isFinite(n) ? String(Number(n.toPrecision(15))) : raw;
};

/** The first sheet of an .xlsx file: shared strings, inline strings and numbers. Formulas give their cached value. */
export function parseXlsx(bytes: Uint8Array, maxDataLines: number): Row[] {
  const index = entries(
    bytes,
    (n) => n === "xl/workbook.xml" || n === "xl/_rels/workbook.xml.rels",
  );
  const workbook = index.get("xl/workbook.xml");
  // a zip with no workbook (a .docx, any archive) is not a spreadsheet
  if (workbook === undefined) throw new SheetError("invalidType");
  const path = firstSheet(workbook, index.get("xl/_rels/workbook.xml.rels") ?? "");
  const parts = entries(bytes, (n) => n === path || n === "xl/sharedStrings.xml");
  const sheet = parts.get(path);
  if (sheet === undefined) throw new SheetError("unreadable");
  const stringsXml = parts.get("xl/sharedStrings.xml");
  const strings = stringsXml === undefined ? [] : sharedStrings(stringsXml);

  const out = rowCollector(maxDataLines);
  let line = 0;
  let cells: string[] = [];
  let column = 0;
  let type = "n";
  let value = "";
  let reading = false;
  let phonetic = false;
  readXml(sheet, {
    open: (name, a) => {
      if (name === "row") {
        // rows go down the sheet: a row number that does not (or none) is the next one, so two lines never share one
        const r = /^[0-9]{1,7}$/.test(a.r ?? "") ? Number(a.r) : 0;
        line = r > line ? r : line + 1;
        cells = [];
        column = -1;
      } else if (name === "c") {
        column = a.r ? columnOf(a.r) : column + 1;
        type = a.t ?? "n";
        value = "";
      } else if (name === "rPh") phonetic = true;
      else if (name === "v" || name === "t") reading = !phonetic;
    },
    text: (t) => {
      if (reading) value += t;
    },
    close: (name) => {
      if (name === "v" || name === "t") reading = false;
      else if (name === "rPh") phonetic = false;
      else if (name === "c" && column >= 0 && column < MAX_COLUMNS) {
        while (cells.length < column) cells.push("");
        cells[column] =
          type === "s" ? (strings[Number(value)] ?? "") : type === "n" ? shown(value) : value;
      } else if (name === "row") out.add(line, cells);
    },
  });
  return out.rows;
}
