import { csvFile } from "@fastgo/domain";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { SheetError } from "./sheet.ts";
import { parseCsv } from "./csv.ts";
import { parseXlsx } from "./xlsx.ts";
import { xlsxOf } from "./xlsx-fixture.ts";

// MER5 (PRO-02, T08): the two file parsers of the order import.

const csv = (text: string) => parseCsv(Buffer.from(text, "utf8"), 1000);
const reason = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof SheetError) return e.reason;
    throw e;
  }
  return null;
};

describe("T08 parseCsv (RFC 4180)", () => {
  it("reads a comma file with a BOM, quotes, doubled quotes and a line break inside a cell", () => {
    expect(csv('\uFEFFnom,adresse\r\n"Ali, B","12 ""bis""\nRue"\r\nSana,x\r\n')).toEqual([
      { line: 1, cells: ["nom", "adresse"] },
      { line: 2, cells: ["Ali, B", '12 "bis"\nRue'] },
      { line: 3, cells: ["Sana", "x"] },
    ]);
  });
  it("takes the semicolon from the header line, keeps a comma as text, and numbers skipped empty lines", () => {
    expect(csv("nom;poids_kg\n\nAli;1,5\n;\nSana;2")).toEqual([
      { line: 1, cells: ["nom", "poids_kg"] },
      { line: 3, cells: ["Ali", "1,5"] },
      { line: 5, cells: ["Sana", "2"] },
    ]);
  });
  it("reads back a file made by the platform's CSV writer, cell for cell", () => {
    const rows = [
      ["nom", "adresse", "note"],
      ["Hélène B.", "12, rue de Marseille; Tunis", 'dit "bis"'],
      ["محمد", "ligne 1\nligne 2", "a\tb"],
    ];
    expect(csv(csvFile(rows)).map((r) => r.cells)).toEqual(rows);
  });
  it("refuses bytes that are not UTF-8 and a quote that never closes as unreadable", () => {
    expect(reason(() => parseCsv(Buffer.from([0x6e, 0x6f, 0x6d, 0x0a, 0xe9]), 10))).toBe(
      "unreadable",
    );
    expect(reason(() => csv('nom\n"Ali'))).toBe("unreadable");
  });
  it("stops past the maximum of data lines: exactly the maximum passes, empty lines not counted", () => {
    const rows = (n: number) => Buffer.from(`nom\n${"a\n\n".repeat(n)}`);
    expect(parseCsv(rows(3), 3)).toHaveLength(4);
    expect(reason(() => parseCsv(rows(4), 3))).toBe("tooManyLines");
  });
});

describe("T08 parseXlsx", () => {
  it("reads the first sheet of the workbook: shared and inline strings, numbers as written, gaps between cells and rows", () => {
    const bytes = xlsxOf([
      ["nom", "telephone", "poids_kg", "note"],
      [],
      [{ shared: "Société & <Co>" }, 20123456, 1.5, "a"],
      ["Sana", null, { raw: "1.1000000000000001" }],
    ]);
    expect(parseXlsx(bytes, 1000)).toEqual([
      { line: 1, cells: ["nom", "telephone", "poids_kg", "note"] },
      { line: 3, cells: ["Société & <Co>", "20123456", "1.5", "a"] },
      { line: 4, cells: ["Sana", "", "1.1"] },
    ]);
  });
  it("refuses a broken zip as unreadable and a zip that is no workbook as invalidType", () => {
    expect(reason(() => parseXlsx(Buffer.from("PK\x03\x04broken"), 10))).toBe("unreadable");
    expect(
      reason(() => parseXlsx(Buffer.from(zipSync({ "word/a.xml": strToU8("<a/>") })), 10)),
    ).toBe("invalidType");
  });
  it("never gives two rows one number, whatever the file says", () => {
    const bytes = Buffer.from(
      zipSync({
        "xl/workbook.xml": strToU8('<workbook><sheet r:id="r1"/></workbook>'),
        "xl/_rels/workbook.xml.rels": strToU8('<R><Relationship Id="r1" Target="s.xml"/></R>'),
        "xl/s.xml": strToU8(
          '<w><row r="0"><c><v>1</v></c></row><row r="1"><c><v>2</v></c></row><row><c><v>3</v></c></row></w>',
        ),
      }),
    );
    expect(parseXlsx(bytes, 10).map((r) => r.line)).toEqual([1, 2, 3]);
  });
  it("stops past the maximum of data lines", () => {
    const rows = [["nom"], ["a"], ["b"], ["c"]];
    expect(parseXlsx(xlsxOf(rows), 3)).toHaveLength(4);
    expect(reason(() => parseXlsx(xlsxOf(rows), 2))).toBe("tooManyLines");
  });
  it("refuses a zip bomb from its declared sizes, before it inflates anything", () => {
    const bomb = Buffer.from(
      zipSync({
        "xl/workbook.xml": strToU8('<workbook><sheet r:id="r1"/></workbook>'),
        "xl/_rels/workbook.xml.rels": strToU8(
          '<R><Relationship Id="r1" Target="worksheets/sheet1.xml"/></R>',
        ),
        "xl/worksheets/sheet1.xml": new Uint8Array(51 * 1024 * 1024),
      }),
    );
    expect(bomb.length).toBeLessThan(1024 * 1024);
    expect(reason(() => parseXlsx(bomb, 10))).toBe("tooLarge");
  });
  it("an entry that declares less than it holds is never inflated past its declared size", () => {
    const bytes = xlsxOf([["nom"], ["a".repeat(5000)]]);
    // the central directory of the sheet: its uncompressed size is at offset 24 of the header
    const at = bytes.lastIndexOf("xl/worksheets/sheet1.xml") - 46;
    expect(bytes.readUInt32LE(at)).toBe(0x02014b50);
    bytes.writeUInt32LE(10, at + 24);
    expect(reason(() => parseXlsx(bytes, 10))).toBe("unreadable");
  });
});
