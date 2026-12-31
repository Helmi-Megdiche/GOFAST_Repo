import { describe, expect, it } from "vitest";
import { CSV_BOM, csvCell, csvFile } from "./csv";

// One CSV writer for every file of the platform: it opens in columns in French Excel, and no cell runs as a formula.

describe("csvCell", () => {
  it("leaves a plain value alone, a comma too, Arabic and an accented name", () => {
    for (const v of ["abc", "16,660 TND", "Hélène Bénédicte", "محمد بن علي"])
      expect(csvCell(v)).toBe(v);
  });

  it("quotes a `;`, a quote, a tab, CR or LF, and doubles inner quotes", () => {
    expect(csvCell("a;b")).toBe('"a;b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("a\tb")).toBe('"a\tb"');
    expect(csvCell("a\rb")).toBe('"a\rb"');
    expect(csvCell("a\nb")).toBe('"a\nb"');
  });

  it.each(["=1+1", "+1", "-1", "@x", " =1", "\u00a0+1", "\tx", "\rx", "\nx"])(
    "guards %j with a leading apostrophe",
    (v) => {
      expect(csvCell(v).replace(/^"/, "")).toMatch(/^'/);
    },
  );

  it("quotes a guarded value that also needs quotes", () => {
    expect(csvCell("=A1;B1")).toBe(`"'=A1;B1"`);
  });

  it("guards a formula after a separator or a line break inside a cell, where a spreadsheet may cut it", () => {
    expect(csvCell("vu;=1+1")).toBe(`"vu;'=1+1"`);
    expect(csvCell("vu,=1+1")).toBe("vu,'=1+1");
    expect(csvCell("vu; @x;-2")).toBe(`"vu; '@x;'-2"`);
    expect(csvCell("vu\t+1")).toBe(`"vu\t'+1"`);
    expect(csvCell("vu\n+1")).toBe(`"vu\n'+1"`);
    expect(csvCell('x;"=1+1;')).toBe(`"x;""'=1+1;"`);
    expect(csvCell("x,\u00a0=1")).toBe("x,\u00a0'=1");
    expect(csvCell("a-b, c=d")).toBe("a-b, c=d");
  });
});

// SEC8: some spreadsheets read the other widths of a sign as the sign.
describe("SEC8 csvCell: the other forms of = + - @", () => {
  const FORMS = ["＝", "＋", "－", "＠", "﹦", "﹢", "﹣", "﹫", "⁼", "⁺", "₌", "₊", "⩵"];

  it.each(FORMS)("SEC8: guards a cell that starts with %s and keeps its own text", (sign) => {
    expect(csvCell(`${sign}1+1`)).toBe(`'${sign}1+1`);
    expect(csvCell(` \u3000${sign}1`)).toBe(`' \u3000${sign}1`);
    expect(csvCell(`vu;${sign}1`)).toBe(`"vu;'${sign}1"`);
    expect(csvCell(`vu, ${sign}1`)).toBe(`vu, '${sign}1`);
    expect(csvCell(`a${sign}b`)).toBe(`a${sign}b`);
  });

  it.each(["\t", "\r", "\n"])("SEC8: a cell that starts with %j is guarded", (start) => {
    expect(csvCell(`${start}１２`)).toBe(`"'${start}１２"`);
  });

  it.each(["\u200b", "\u2060", "\u200e", "\u202e", "\u2066", "\u061c", "\ufeff", " \u200b "])(
    "SEC8: a sign behind %j, which shows nothing, is guarded",
    (hidden) => {
      for (const sign of ["=", "+", "-", "@", "＝"]) {
        expect(csvCell(`${hidden}${sign}1`)).toBe(`'${hidden}${sign}1`);
        expect(csvCell(`vu,${hidden}${sign}1`)).toBe(`vu,${hidden}'${sign}1`);
      }
      // A tab counts at the very start only, as without the hidden character.
      if (hidden.trim() === hidden || hidden === "\ufeff")
        expect(csvCell(`${hidden}\tx`)).toBe(`"'${hidden}\tx"`);
      expect(csvCell(`${hidden}abc, ${hidden}d=e`)).toBe(`${hidden}abc, ${hidden}d=e`);
    },
  );

  it("SEC8: other compatibility characters are neither guarded nor rewritten", () => {
    for (const v of ["１２ rue", "ﬁche", "№ 5", "ﷺ", "½ kg", "ﻣﺤﻤﺪ", "é".normalize("NFD")])
      expect(csvCell(v)).toBe(v);
  });
});

describe("csvFile", () => {
  it("starts with the BOM, separates with `;` and ends every row with CRLF, the last one too", () => {
    expect(CSV_BOM).toBe("\uFEFF");
    expect(
      csvFile([
        ["a", "b"],
        ["c;d", "e"],
      ]),
    ).toBe('\uFEFFa;b\r\n"c;d";e\r\n');
  });

  it("writes a number as it is, unguarded, and null as an empty cell", () => {
    expect(csvFile([[-5000, 0, null, ""]])).toBe("\uFEFF-5000;0;;\r\n");
  });

  it("keeps a blank row blank", () => {
    expect(csvFile([["a"], [""], ["b"]])).toBe("\uFEFFa\r\n\r\nb\r\n");
  });

  it("gives the BOM alone for no row", () => expect(csvFile([])).toBe("\uFEFF"));

  it.each([1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])(
    "refuses %s: money is never a float",
    (n) => {
      expect(() => csvFile([[n]])).toThrow(/integer/);
    },
  );
});

describe("GH-682: a cell of line breaks", () => {
  it("is read in linear time, and a sign at its end is still guarded", () => {
    const breaks = "\n".repeat(1_000_000);
    // quadratic work would outlast the test by far
    expect(csvCell(`a${breaks}b`)).toBe(`"a${breaks}b"`);
    expect(csvCell(`a${breaks}=1`)).toBe(`"a${breaks}'=1"`);
  });
});
