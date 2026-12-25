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
/** Characters read for each character of the text, at most. Exact counts, 25 Dec 2026: 5.4 to cut a text, 10 to read its lines. */
const CUT = 7;
const READ = 12;
const CELL_METHODS = [
  "normalize",
  "replace",
  "replaceAll",
  "slice",
  "toUpperCase",
  "trim",
] as const;

/**
 * The work a reader does on a text, counted and not timed, so that a busy machine changes nothing: the characters it reads from the
 * text one by one or by `slice`, and the characters it gives to the string methods for the cells it cut. It stops the reader above
 * `budget`. A reader that begins to use another method of the text must be given a cost here first.
 */
function workOf(text: string, read: (text: string) => unknown, budget: number): number {
  let work = 0;
  const count = (characters: number) => {
    work += characters;
    if (work > budget) throw new Error(`more than ${budget} characters read of ${text.length}`);
  };
  const counted = new Proxy(Object(text) as object, {
    get(_, key) {
      if (key === "length") return text.length;
      if (typeof key === "string" && /^\d+$/.test(key)) {
        count(1);
        return text[Number(key)];
      }
      if (key === "charCodeAt") {
        count(1);
        return (index: number) => text.charCodeAt(index);
      }
      // The method itself counts what it copies.
      if (key === "slice") return (from: number, to: number) => text.slice(from, to);
      throw new Error(`no cost is known for ${String(key)} of a text`);
    },
  }) as unknown as string;
  const methods = String.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const native = CELL_METHODS.map((name) => [name, methods[name]!] as const);
  for (const [name, method] of native)
    methods[name] = function (this: string, ...args) {
      const result = method.apply(this, args);
      count(name === "slice" ? (result as string).length : this.length);
      return result;
    };
  try {
    read(counted);
  } finally {
    for (const [name, method] of native) methods[name] = method;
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
  const whole = workOf(long, read, 10 * most * long.length) / long.length;
  const part = workOf(short, read, 10 * most * short.length) / short.length;
  expect(whole).toBeLessThan(most);
  expect(whole).toBeLessThan(part * 1.1);
}

/** Never a measure: vitest's own limit of 5 s, about seven times what the longest of these tests takes, could stop one on a busy machine. */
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
        CUT,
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
        CUT,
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
      expectLinear(rows, read, READ);
      expect(read(rows(BANK_LIMITS.characters)).lines.length).toBeGreaterThan(10_000);
      expectLinear(rows, detectDelimiter, READ);
      expectLinear((n) => `${HEADER}\n"${"a".repeat(n)}`, read, READ);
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
