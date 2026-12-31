import { describe, expect, it } from "vitest";
import {
  BANK_LIMITS,
  bankLineKey,
  bankReferenceRuns,
  bankRuns,
  detectDelimiter,
  parseBankAmount,
  parseBankDay,
  parseDelimited,
  readBankLines,
  type BankColumns,
} from "./bank-statement";

const TODAY = "2026-12-20";
const signed: BankColumns = {
  delimiter: ";",
  first_row: 2,
  date: 0,
  date_format: "dmy",
  decimal: ",",
  label: 1,
  reference: 2,
  amount: { kind: "signed", column: 3 },
};
const HEADER = "Date;Libellé;Référence;Montant";

const PARTS = 50;
/**
 * Characters read for each character of the text, at most, a little above the exact counts of 25 Dec 2026: 5.4 to cut a text, 8.5 to
 * read its lines, 16.0 when one cell holds it all, 0.5 to find the delimiter (only the first 20 000 characters are read).
 */
const MOST = { cut: 7, lines: 10, oneCell: 18, delimiter: 1 };
/** Methods that look at one character, or at a few. Any other method of a string counts its whole length, `slice` what it copies. */
const SHORT = ["at", "charAt", "charCodeAt", "codePointAt", "endsWith", "startsWith"];

/**
 * The work a reader does on a text, counted and not timed, so that a busy machine changes nothing: each character it takes from the
 * text or from a long piece of it, and the length of each string given to a string method or to a regular expression. It stops the
 * reader above `budget`. Not counted: characters taken one by one from a cell already cut, and a regular expression that goes back
 * over its own text.
 */
function workOf(text: string, read: (text: string) => unknown, budget: number): number {
  let work = 0;
  const count = (characters: number) => {
    work += characters;
    if (work > budget) throw new Error(`more than ${budget} characters read of ${text.length}`);
  };
  const strings = String.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const counted = (piece: string): string =>
    new Proxy(Object(piece) as object, {
      get(_, key) {
        if (key === "length") return piece.length;
        if (typeof key === "string") {
          if (Number.isInteger(Number(key))) {
            count(1);
            return piece[Number(key)];
          }
          if (key !== "toString" && key !== "valueOf")
            return (...args: unknown[]) => {
              const result = strings[key]!.apply(piece, args);
              // A long copy of the text is still the text.
              return typeof result === "string" && result.length > BANK_LIMITS.quotedCell
                ? counted(result)
                : result;
            };
        }
        // Used whole: by a regular expression, a loop, a comparison.
        count(piece.length);
        const whole = (piece as unknown as Record<PropertyKey, unknown>)[key];
        return typeof whole === "function" ? whole.bind(piece) : () => piece;
      },
    }) as unknown as string;

  // A native method that calls another one counts once.
  let inside = false;
  const undo: (() => void)[] = [];
  const wrap = (
    owner: object,
    name: string,
    cost: (self: unknown, args: unknown[], result: unknown) => number,
  ) => {
    const before = Object.getOwnPropertyDescriptor(owner, name)!;
    const method = before.value as (...args: unknown[]) => unknown;
    const value = function (this: unknown, ...args: unknown[]) {
      if (inside) return method.apply(this, args);
      inside = true;
      let result: unknown;
      try {
        result = method.apply(this, args);
      } finally {
        inside = false;
      }
      count(cost(this, args, result));
      return result;
    };
    Object.defineProperty(owner, name, { ...before, value });
    undo.push(() => Object.defineProperty(owner, name, before));
  };
  const lengthOf = (value: unknown) => String(value).length;
  for (const name of Object.getOwnPropertyNames(String.prototype)) {
    if (["constructor", "length", "toString", "valueOf"].includes(name)) continue;
    wrap(String.prototype, name, (self, _, result) =>
      SHORT.includes(name) ? 1 : name === "slice" ? lengthOf(result) : lengthOf(self),
    );
  }
  for (const name of ["exec", "test"]) wrap(RegExp.prototype, name, (_, [cell]) => lengthOf(cell));
  try {
    read(counted(text));
  } finally {
    for (const back of undo) back();
  }
  return work;
}
/**
 * The longest text takes the same work for each character as a text fifty times shorter, and never more than `most`. A reader that goes
 * back over the text fails both, one that became several times slower at every size fails the second.
 */
function expectLinear(
  text: (characters: number) => string,
  read: (text: string) => unknown,
  most: number,
) {
  const long = text(BANK_LIMITS.characters);
  const short = text(BANK_LIMITS.characters / PARTS);
  const whole = workOf(long, read, 20 * most * long.length) / long.length;
  const part = workOf(short, read, 20 * most * short.length) / short.length;
  expect(whole).toBeLessThan(most);
  expect(whole).toBeLessThan(part * 1.1);
}

/** Not a measure: vitest's own limit of 5 s could fail one of these tests on a busy machine. */
const HANG_MS = 60_000;

describe("FIN-11 detectDelimiter", () => {
  it.each([";", ",", "\t", "|"] as const)("finds %j", (d) => {
    const text = [
      ["Date", "Label", "Amount"],
      ["01/12/2026", "TEST ONE", "12"],
      ["02/12/2026", "TEST TWO", "13"],
    ]
      .map((r) => r.join(d))
      .join("\n");
    expect(detectDelimiter(text)).toBe(d);
  });

  it("is not fooled by decimal commas, quoted delimiters or a title block", () => {
    expect(detectDelimiter("01/12/2026;VIR A;1,500\n02/12/2026;VIR B;2,500")).toBe(";");
    expect(detectDelimiter('a,b,c\n"x;y;z;w",2,3\n"x;y;z;w",5,6')).toBe(",");
    expect(
      detectDelimiter("Banque test, agence test\n\nDate;Libellé;Montant\n1;a;1,5\n2;b;2"),
    ).toBe(";");
  });

  it("answers ; for a text with no delimiter", () => {
    expect(detectDelimiter("abc\ndef")).toBe(";");
    expect(detectDelimiter("")).toBe(";");
  });
});

describe("FIN-11 parseDelimited", () => {
  it("reads quotes, doubled quotes and line breaks inside quotes", () => {
    expect(parseDelimited('a;"b;""c""\r\nd";e\r\nf;g;h', ";")).toEqual([
      ["a", 'b;"c"\r\nd', "e"],
      ["f", "g", "h"],
    ]);
  });

  it("reads CRLF, LF and CR, removes the BOM, keeps empty lines, adds no row for the last break", () => {
    expect(parseDelimited("\uFEFFa,b\rc,d\n\ne,\r\n", ",")).toEqual([
      ["a", "b"],
      ["c", "d"],
      [""],
      ["e", ""],
    ]);
  });

  it("keeps a quote inside a cell and an unclosed quote", () => {
    expect(parseDelimited('a 5" b;c', ";")).toEqual([['a 5" b', "c"]]);
    expect(parseDelimited('a;"b;c', ";")).toEqual([["a", '"b', "c"]]);
    expect(parseDelimited("", ";")).toEqual([]);
  });

  it("opens a quoted cell only when its closing quote ends the cell, within 2 000 characters", () => {
    expect(parseDelimited('"ab" c;d', ";")).toEqual([['"ab" c', "d"]]);
    expect(parseDelimited('"a;b";"c"\n"d"', ";")).toEqual([["a;b", "c"], ["d"]]);
    const long = "x;".repeat(1000);
    expect(parseDelimited(`"${long}";z`, ";")).toEqual([[long, "z"]]);
    expect(parseDelimited(`"${long}y";z`, ";")[0]!.length).toBeGreaterThan(1000);
  });

  it("an unclosed quote on two rows of sixty loses no row", () => {
    const text = Array.from({ length: 60 }, (_, i) => {
      const n = i + 1;
      const label = n === 40 || n === 46 ? `"VIR ${n}` : `VIR ${n}`;
      return `${String((i % 28) + 1).padStart(2, "0")}/11/2026;${label};;${n},000`;
    }).join("\n");
    const read = readBankLines(text, { ...signed, first_row: 1 }, TODAY);
    expect(read.lines).toHaveLength(60);
    expect(read.skipped).toEqual([]);
    read.lines.forEach((line, i) => {
      expect(line.day).toBe(`2026-11-${String((i % 28) + 1).padStart(2, "0")}`);
      expect(line.amount_millimes).toBe((i + 1) * 1000);
    });
  });

  it.each([
    ["quotes only", '"'],
    ["unclosed cells", '"a;'],
    ["doubled quotes", '"a;""'],
    ["triple quotes", '""";'],
    ["closed cells", '";'],
    ["unclosed lines", '"abc\n'],
  ])(
    "stays linear on 700 000 characters of %s",
    (_, shape) => {
      expectLinear(
        (n) => shape.repeat(Math.floor(n / shape.length)),
        (text) => parseDelimited(text, ";"),
        MOST.cut,
      );
    },
    HANG_MS,
  );
  it(
    "stays linear on one quote never closed before 700 000 characters",
    () => {
      expectLinear(
        (n) => `"${"a;".repeat(n / 2)}`,
        (text) => parseDelimited(text, ";"),
        MOST.cut,
      );
    },
    HANG_MS,
  );
});

describe("FIN-11 parseBankDay", () => {
  it.each([
    ["05/12/2026", "dmy"],
    ["5-12-2026", "dmy"],
    ["05.12.26", "dmy"],
    ["05 12 2026", "dmy"],
    ["05122026", "dmy"],
    ["05/12/2026 14:30:00", "dmy"],
    ["٠٥/١٢/٢٠٢٦", "dmy"],
    ["12/05/2026", "mdy"],
    ["12052026", "mdy"],
    ["2026-12-05", "ymd"],
    ["2026-12-05T23:59:00Z", "ymd"],
    ["20261205", "ymd"],
    [" 26/12/05 ", "ymd"],
  ] as const)("reads %s as %s", (cell, format) => {
    expect(parseBankDay(cell, format)).toBe("2026-12-05");
  });

  it.each([
    "31/02/2026",
    "29/02/2026",
    "00/12/2026",
    "05/13/2026",
    "05/12-2026",
    "05/12/202",
    "05/12/2026 abc",
    "5122026",
    "",
    "Total",
  ])("refuses %j", (cell) => {
    expect(parseBankDay(cell, "dmy")).toBeNull();
  });

  it("knows leap years", () => {
    expect(parseBankDay("29/02/2028", "dmy")).toBe("2028-02-29");
  });
});

describe("FIN-11 parseBankAmount", () => {
  it.each([
    ["1,500", ",", 1500],
    ["1,500", ".", 1_500_000],
    ["1.500", ".", 1500],
    ["1.500", ",", 1_500_000],
    ["1 234,567", ",", 1_234_567],
    ["1\u00a0234,5", ",", 1_234_500],
    ["1\u202f234\u202f567", ",", 1_234_567_000],
    ["1'234.50", ".", 1_234_500],
    ["1.234.567,800", ",", 1_234_567_800],
    ["1,234.5", ".", 1_234_500],
    ["-48,500", ",", -48_500],
    ["48,500-", ",", -48_500],
    ["+48,500", ",", 48_500],
    ["(48,500)", ",", -48_500],
    ["48,500 TND", ",", 48_500],
    ["DT 48,500", ",", 48_500],
    ["-48,500 د.ت", ",", -48_500],
    ["(48.5) dt", ".", -48_500],
    ["٤٨٫٥", ".", 48_500],
    ["\u221248,500", ",", -48_500],
    ["0,000", ",", 0],
    ["-0", ",", 0],
    ["12", ",", 12_000],
  ] as const)("reads %j with decimal %j", (cell, decimal, millimes) => {
    expect(parseBankAmount(cell, decimal)).toBe(millimes);
  });

  it("answers null for a blank cell", () => {
    expect(parseBankAmount("", ",")).toBeNull();
    expect(parseBankAmount(" \u00a0 ", ".")).toBeNull();
  });

  it.each([
    "abc",
    "-",
    "TND",
    "1,2345",
    "12,34,5",
    "1 23,5",
    "1234 567",
    "1.234 567,0",
    "--5",
    "-5-",
    "(-5)",
    "5 EUR",
    "12,",
    "1e3",
    "9999999999999999",
  ])("cannot read %j", (cell) => {
    expect(parseBankAmount(cell, ",")).toBeUndefined();
  });
});

describe("FIN-11 readBankLines", () => {
  it("reads a signed layout, a title block above the header and footer rows", () => {
    const text = [
      "Banque de test",
      "Compte 000 TEST",
      "",
      HEADER,
      '01/12/2026;"VIR  RECU\nCLIENT TEST";REF 001;1 200,500',
      "02/12/2026;FRAIS;;-3,000",
      ";;;",
      "",
      ";Solde final;;5 000,000",
      "Fin du relevé;;;",
    ].join("\r\n");
    expect(readBankLines(text, { ...signed, first_row: 5 }, TODAY)).toEqual({
      lines: [
        {
          row: 5,
          day: "2026-12-01",
          label: "VIR RECU CLIENT TEST",
          reference: "REF 001",
          amount_millimes: 1_200_500,
        },
        { row: 6, day: "2026-12-02", label: "FRAIS", reference: null, amount_millimes: -3000 },
      ],
      skipped: [
        { row: 9, reason: "date" },
        { row: 10, reason: "date" },
      ],
      blank: 2,
    });
  });

  it("gives each refused row its reason", () => {
    const text = [
      HEADER,
      "31/02/2026;A;;1,000",
      "21/12/2026;B;;1,000",
      "20/12/2026;C;;0,000",
      "20/12/2026;D;;",
      "20/12/2026;E;;abc",
      "20/12/2026;  ;;1,000",
      "20/12/2026;F;;1,000",
    ].join("\n");
    const read = readBankLines(text, signed, TODAY);
    expect(read.skipped).toEqual([
      { row: 2, reason: "date" },
      { row: 3, reason: "future" },
      { row: 4, reason: "amount" },
      { row: 5, reason: "amount" },
      { row: 6, reason: "amount" },
      { row: 7, reason: "label" },
    ]);
    expect(read.lines.map((l) => l.label)).toEqual(["F"]);
    expect(read.blank).toBe(0);
  });

  it("reads debit and credit columns, the sign inside ignored", () => {
    const columns: BankColumns = {
      ...signed,
      reference: null,
      amount: { kind: "split", debit: 2, credit: 3 },
    };
    const text = [
      "Date;Libellé;Débit;Crédit",
      "01/12/2026;A;-5,000;",
      "01/12/2026;B;5,000;0,000",
      "01/12/2026;C;;7,500",
      "01/12/2026;D;1,000;2,000",
      "01/12/2026;E;0;",
      "01/12/2026;F;x;2,000",
    ].join("\n");
    const read = readBankLines(text, columns, TODAY);
    expect(read.lines.map((l) => [l.label, l.amount_millimes, l.reference])).toEqual([
      ["A", -5000, null],
      ["B", -5000, null],
      ["C", 7500, null],
    ]);
    expect(read.skipped.map((s) => s.reason)).toEqual(["amount", "amount", "amount"]);
  });

  it("reads an amount with a direction column, dot decimals and commas between cells", () => {
    const columns: BankColumns = {
      delimiter: ",",
      first_row: 2,
      date: 0,
      date_format: "ymd",
      decimal: ".",
      label: 1,
      reference: null,
      amount: { kind: "direction", column: 2, direction: 3 },
    };
    const words = ["C", "cr", "Credit", "Crédit", "+", "D", "DR", "db", "Debit", "Débit", "-", "X"];
    const text = ["Date,Label,Amount,Sens", ...words.map((w) => `2026-12-01,L,-2.500,${w}`)];
    const read = readBankLines(text.join("\n"), columns, TODAY);
    expect(read.lines.map((l) => l.amount_millimes)).toEqual([
      2500, 2500, 2500, 2500, 2500, -2500, -2500, -2500, -2500, -2500, -2500,
    ]);
    expect(read.skipped).toEqual([{ row: 13, reason: "amount" }]);
  });

  it("SEC8: a label and a reference are read clean, Arabic as it was typed", () => {
    const text = `${HEADER}\n01/12/2026;\u202eVIR${"\u0301".repeat(20)} \u2066مُحَمَّد\u2069;R\u200e1;1`;
    expect(readBankLines(text, signed, TODAY).lines[0]).toMatchObject({
      label: `VIR${"\u0301".repeat(8)} مُحَمَّد`,
      reference: "R1",
    });
  });

  it("removes control characters and lone surrogates, cuts label and reference by characters", () => {
    const text = `${HEADER}\n01/12/2026;A\u0000B\t\tC\ud800;${"r".repeat(150)};1\n01/12/2026;${"😀".repeat(400)};  ;1`;
    const [first, second] = readBankLines(text, signed, TODAY).lines;
    expect(first?.label).toBe("A B C");
    expect(first?.reference).toBe("r".repeat(BANK_LIMITS.reference));
    expect(second?.label).toBe("😀".repeat(BANK_LIMITS.label));
    expect(second?.reference).toBeNull();
  });

  it(
    "stays linear up to 700 000 characters, in many rows or in one cell",
    () => {
      const row = '01/12/2026;"VIR ""TEST""; CLIENT";REF00001;1 200,500\n';
      const rows = (n: number) => `${HEADER}\n${row.repeat(Math.floor((n - 40) / row.length))}`;
      const read = (text: string) => readBankLines(text, signed, TODAY);
      expectLinear(rows, read, MOST.lines);
      expect(read(rows(BANK_LIMITS.characters)).lines.length).toBeGreaterThan(10_000);
      expectLinear(rows, detectDelimiter, MOST.delimiter);
      expectLinear((n) => `${HEADER}\n"${"a".repeat(n)}`, read, MOST.oneCell);
    },
    HANG_MS,
  );
});

describe("FIN-11 bankLineKey", () => {
  it("keeps upper-case letters and digits, label and reference apart", () => {
    expect(bankLineKey("Vir. reçu  client-test", "ref 00/1")).toBe("VIRREÇUCLIENTTEST|REF001");
    expect(bankLineKey("vir reçu client test", "REF001")).toBe(
      bankLineKey("VIR REÇU CLIENT TEST", "ref-001"),
    );
    expect(bankLineKey("تحويل ١٢", null)).toBe("تحويل12|");
    expect(bankLineKey("AB", "C")).not.toBe(bankLineKey("A", "BC"));
  });
});

describe("FIN-11 bankRuns", () => {
  it("cuts into runs of letters and runs of digits, upper case, Latin digits", () => {
    expect(bankRuns("vir-88102 31/12")).toEqual(["VIR", "88102", "31", "12"]);
    expect(bankRuns("VIR88102")).toEqual(["VIR", "88102"]);
    expect(bankRuns("تحويل ٨٨١٠٢ مَرْجع")).toEqual(["تحويل", "88102", "مرجع"]);
    expect(bankRuns(" -/ ")).toEqual([]);
  });
});

describe("FIN-11 bankReferenceRuns", () => {
  it("joins the runs of a reference that can match, and refuses a short, digitless or many-run one", () => {
    expect(bankReferenceRuns("vir 2026-0042")).toBe("VIR 2026 0042");
    expect(bankReferenceRuns("AB-1")).toBeNull();
    expect(bankReferenceRuns("ABCDEFG")).toBeNull();
    expect(bankReferenceRuns("A1".repeat(5))).toBe("A 1 ".repeat(5).trim());
    expect(bankReferenceRuns("A1".repeat(5) + "B")).toBeNull();
  });
});

describe("GH-682: the currency of an amount cell", () => {
  it("is looked for in linear time", () => {
    // quadratic work would outlast the test by far
    expect(parseBankAmount(`1${" ".repeat(700_000)}1`, ",")).toBeUndefined();
  });

  it("is still taken off with the spaces around it", () => {
    for (const cell of ["48,500   TND", "TND   48,500", "48,500 \u00a0د. ت.", "-48,500\tDT"])
      expect(Math.abs(parseBankAmount(cell, ",")!), cell).toBe(48_500);
  });
});
