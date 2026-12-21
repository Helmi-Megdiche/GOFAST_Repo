import { strToU8, zipSync } from "fflate";

/** A cell of a test workbook: text (inline), a number, a shared string, a number written as given, or none. */
export type Cell = string | number | null | { shared: string } | { raw: string };

const escape = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const xml = (body: string) => strToU8(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`);

/** Tests only: the smallest real .xlsx that holds `rows` on its first sheet (an empty row is left out, as Excel does). */
export function xlsxOf(rows: Cell[][]): Buffer {
  const shared: string[] = [];
  const sheet = rows
    .map((row, r) => {
      const cells = row
        .map((v, c) => {
          const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
          if (v === null) return "";
          if (typeof v === "number") return `<c r="${ref}"><v>${v}</v></c>`;
          if (typeof v === "string")
            return `<c r="${ref}" t="inlineStr"><is><t>${escape(v)}</t></is></c>`;
          if ("raw" in v) return `<c r="${ref}"><v>${v.raw}</v></c>`;
          shared.push(v.shared);
          return `<c r="${ref}" t="s"><v>${shared.length - 1}</v></c>`;
        })
        .join("");
      return cells ? `<row r="${r + 1}">${cells}</row>` : "";
    })
    .join("");
  return Buffer.from(
    zipSync({
      // the second tab comes first in the archive: the workbook decides which sheet is the first
      "xl/worksheets/sheet2.xml": xml("<worksheet><sheetData/></worksheet>"),
      "xl/workbook.xml": xml(
        '<workbook xmlns:r="urn:r"><sheets><sheet name="Commandes" sheetId="1" r:id="rId7"/><sheet name="Aide" sheetId="2" r:id="rId8"/></sheets></workbook>',
      ),
      "xl/_rels/workbook.xml.rels": xml(
        '<Relationships><Relationship Id="rId8" Target="worksheets/sheet2.xml"/><Relationship Id="rId7" Target="worksheets/sheet1.xml"/></Relationships>',
      ),
      "xl/sharedStrings.xml": xml(
        `<sst>${shared.map((s) => `<si><t>${escape(s)}</t></si>`).join("")}</sst>`,
      ),
      "xl/worksheets/sheet1.xml": xml(`<worksheet><sheetData>${sheet}</sheetData></worksheet>`),
    }),
  );
}
