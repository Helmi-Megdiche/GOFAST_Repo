import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { countCell, moneyCell, rateCell, textCell, type ReportTable } from "./report-tables";
import { dinars, sheetNames, xlsxFile } from "./xlsx";

const TABLE: ReportTable = {
  title: "Par client",
  columns: [
    { label: "Client", kind: "text" },
    { label: "Commandes", kind: "count" },
    { label: "Part", kind: "rate" },
    { label: "CA", kind: "money" },
    { label: "Note", kind: "average" },
    { label: "Du", kind: "date" },
  ],
  rows: [
    [
      textCell("=1+1"),
      countCell(1250, "fr"),
      rateCell("45,3 %"),
      moneyCell(999, "fr"),
      { text: "4,8", value: 4.8, decimals: 1 },
      { text: "1er décembre 2026", value: "2026-12-01" },
    ],
    [
      textCell('A<&>"B\u0001\uD800'),
      countCell(0, "fr"),
      rateCell(null),
      moneyCell(1_234_567_005, "fr"),
      rateCell("99 %"),
      textCell(""),
    ],
  ],
};

const open = (rightToLeft = false, tables = [TABLE]): Record<string, string> =>
  Object.fromEntries(
    Object.entries(
      unzipSync(xlsxFile({ heading: ["Clients", "Du 1 au 2"], tables, rightToLeft })),
    ).map(([path, bytes]) => [path, strFromU8(bytes)]),
  );
const cell = (sheet: string, ref: string) =>
  new RegExp(`<c r="${ref}"[^>]*?>.*?</c>`).exec(sheet)?.[0];

describe("BO-17 T31 the Excel file of a report", () => {
  it("writes figures as numbers, amounts with three decimals from the millimes", () => {
    const sheet = open()["xl/worksheets/sheet1.xml"]!;
    // Two heading lines, an empty row, the labels, then the rows.
    expect(cell(sheet, "B5")).toBe('<c r="B5" s="2"><v>1250</v></c>');
    expect(cell(sheet, "C5")).toBe('<c r="C5" s="7"><v>0.453</v></c>');
    expect(cell(sheet, "D5")).toBe('<c r="D5" s="3"><v>0.999</v></c>');
    expect(cell(sheet, "D6")).toBe('<c r="D6" s="3"><v>1234567.005</v></c>');
    expect(cell(sheet, "E5")).toBe('<c r="E5" s="5"><v>4.8</v></c>');
    // 1 December 2026 as a spreadsheet day.
    expect(cell(sheet, "F5")).toBe('<c r="F5" s="4"><v>46357</v></c>');
    // Nothing to divide: the cell is left out.
    expect(cell(sheet, "C6")).toBeUndefined();
    expect(sheet).not.toContain("<f>");
  });
  it("keeps a text that looks like a formula as text, escaped, without what XML forbids", () => {
    const sheet = open()["xl/worksheets/sheet1.xml"]!;
    expect(cell(sheet, "A5")).toContain('t="inlineStr"');
    expect(cell(sheet, "A5")).toContain(">=1+1</t>");
    expect(cell(sheet, "A6")).toContain(">A&lt;&amp;&gt;&quot;B</t>");
  });
  it("freezes the labels, and turns the sheets right to left in Arabic", () => {
    expect(open()["xl/worksheets/sheet1.xml"]).toContain('ySplit="4"');
    expect(open()["xl/worksheets/sheet1.xml"]).not.toContain("rightToLeft");
    expect(open(true)["xl/worksheets/sheet1.xml"]).toContain('rightToLeft="1"');
  });
  it("names one sheet per table, uniquely and within the rules of a spreadsheet", () => {
    expect(
      sheetNames(["a/b:c*d?e[f]g\\h", "Total", "total", "x".repeat(40), "x".repeat(40), ""]),
    ).toEqual([
      "a b c d e f g h",
      "Total",
      "total (2)",
      "x".repeat(31),
      `${"x".repeat(27)} (2)`,
      "Sheet",
    ]);
    const files = open(false, [TABLE, TABLE]);
    expect(files["xl/workbook.xml"]).toContain('<sheet name="Par client (2)" sheetId="2"');
    expect(files["xl/worksheets/sheet2.xml"]).toBeDefined();
  });
  it("writes dinars from the digits", () => {
    expect([0, 5, 999, 1000, 48_500, -1_005].map(dinars)).toEqual([
      "0.000",
      "0.005",
      "0.999",
      "1.000",
      "48.500",
      "-1.005",
    ]);
  });
});
