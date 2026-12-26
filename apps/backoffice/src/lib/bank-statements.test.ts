import { describe, expect, it } from "vitest";
import { readBankLines, parseDelimited, type BankColumns } from "@fastgo/domain";
import {
  accountNames,
  bankFiltersToSearch,
  bankRefusalOf,
  bankLineQuery,
  decodeStatement,
  guessColumns,
  guessStatement,
  previewWarnings,
  parseBankFilters,
  presetColumns,
  sumMillimes,
  summarize,
} from "./bank-statements";

const TODAY = "2026-12-20";
const bytes = (...b: number[]) => new Uint8Array(b);
const utf8 = (text: string) => new TextEncoder().encode(text);

describe("FIN-11 decodeStatement", () => {
  it("reads UTF-8, with or without its mark", () => {
    expect(decodeStatement(utf8("Libellé;مبلغ"))).toBe("Libellé;مبلغ");
    expect(decodeStatement(bytes(0xef, 0xbb, 0xbf, 0x41))).toBe("A");
  });
  it("reads UTF-16 by its mark, both orders", () => {
    expect(decodeStatement(bytes(0xff, 0xfe, 0x41, 0x00, 0xe9, 0x00))).toBe("Aé");
    expect(decodeStatement(bytes(0xfe, 0xff, 0x00, 0x41, 0x00, 0xe9))).toBe("Aé");
  });
  it("falls back to windows-1252 when the bytes are not UTF-8", () => {
    expect(decodeStatement(bytes(0x4c, 0x69, 0x62, 0x65, 0x6c, 0x6c, 0xe9, 0x20, 0x80))).toBe(
      "Libellé €",
    );
  });
});

const SIGNED = [
  "Date opération;Date valeur;Libellé;Référence;Montant",
  "01/12/2026;02/12/2026;VIR TEST ONE;VIR-88213;1 638,000",
  "03/12/2026;03/12/2026;FRAIS DE TENUE;;-12,500",
].join("\n");
const SPLIT = [
  "Relevé de compte d'essai",
  "Période : décembre",
  "",
  "Date\tDescription\tDébit\tCrédit",
  "2026-12-01\tVIR TEST TWO\t\t400.000",
  "2026-12-02\tAGIOS\t3.250\t",
].join("\n");
const DIRECTION = [
  "تاريخ,البيان,المبلغ,الاتجاه",
  "05.12.2026,تحويل تجريبي,320.000,C",
  "06.12.2026,عمولة,4.000,D",
].join("\n");

describe("FIN-11 guessColumns", () => {
  it("reads French headers, the operation date before the value date, comma decimals", () => {
    expect(guessColumns(SIGNED)).toEqual({
      delimiter: ";",
      first_row: 2,
      date: 0,
      date_format: "dmy",
      decimal: ",",
      label: 2,
      reference: 3,
      amount: { kind: "signed", column: 4 },
    });
  });
  it("finds the header below a title block and two columns for debit and credit", () => {
    expect(guessColumns(SPLIT)).toEqual({
      delimiter: "\t",
      first_row: 5,
      date: 0,
      date_format: "ymd",
      decimal: ".",
      label: 1,
      reference: null,
      amount: { kind: "split", debit: 2, credit: 3 },
    });
  });
  it("reads Arabic headers and a direction column", () => {
    const guessed = guessColumns(DIRECTION);
    expect(guessed).toMatchObject({
      delimiter: ",",
      first_row: 2,
      date: 0,
      date_format: "dmy",
      decimal: ".",
      label: 1,
      amount: { kind: "direction", column: 2, direction: 3 },
    });
    expect(readBankLines(DIRECTION, guessed, TODAY).lines.map((l) => l.amount_millimes)).toEqual([
      320_000, -4_000,
    ]);
  });
  it("guesses from the cells when no header says anything", () => {
    expect(guessColumns("12/13/2026;VIREMENT D'ESSAI LONG;25,000")).toMatchObject({
      first_row: 1,
      date: 0,
      date_format: "mdy",
      label: 1,
      amount: { kind: "signed", column: 2 },
    });
  });
  it("uses the delimiter the person chose", () => {
    expect(guessColumns("a;b\n1;2", "|").delimiter).toBe("|");
  });
});

describe("FIN-11 guessStatement", () => {
  const row = "01/12/2026;VIREMENT D'ESSAI;25,000;1 025,000";
  it("never takes a balance column as the amount", () => {
    for (const header of [
      "Date;Libellé;Somme;Solde",
      "Date;Label;Value;Balance",
      "التاريخ;البيان;القيمة;الرصيد",
      "Date;Texte;Somme;Solde",
      "Date;Libellé;Somme;Solde débit",
    ])
      expect(guessColumns(`${header}\n${row}`).amount, header).toEqual({
        kind: "signed",
        column: 2,
      });
  });
  it("knows mouvement, montant, amount and المبلغ", () => {
    for (const word of ["Mouvement", "Montant", "Amount", "المبلغ"]) {
      const guessed = guessStatement(`Date;Libellé;${word};Cumul\n${row}`);
      expect([word, guessed.columns.amount, guessed.uncertain]).toEqual([
        word,
        { kind: "signed", column: 2 },
        false,
      ]);
    }
    expect(guessColumns(`Date;Libellé mouvement;Montant;Cumul\n${row}`).label).toBe(1);
  });
  it("is uncertain without a header, or with several numeric columns and no known word", () => {
    expect(guessStatement(row).uncertain).toBe(true);
    expect(guessStatement("01/12/2026;VIREMENT;25,000").uncertain).toBe(true);
    expect(guessStatement(`Date;Libellé;Somme;Cumul\n${row}`).uncertain).toBe(true);
    expect(guessStatement("Date;Libellé;Somme\n01/12/2026;VIR;25,000").uncertain).toBe(true);
    expect(guessStatement(SPLIT).uncertain).toBe(false);
  });
  it("never takes a numeric column as the label", () => {
    expect(guessColumns("01/12/2026;99887766554433;VIR;25,000").label).toBe(2);
    expect(
      guessColumns("Date;Opération;Texte;Montant\n01/12/2026;99887766554433;VIR;25,000").label,
    ).toBe(2);
  });
});

describe("FIN-11 presetColumns", () => {
  const rows = [
    "Date;Date valeur;Libellé;Référence;Montant",
    "01/12/2026;02/12/2026;VIR TEST ONE;VIR-88213;1 638,000",
    "03/12/2026;03/12/2026;FRAIS DE TENUE;;-12,500",
  ];
  const titled = (title: number) =>
    [...Array.from({ length: title }, (_, i) => `Titre ${i}`), ...rows].join("\n");
  const last: BankColumns = {
    delimiter: ";",
    first_row: 4,
    date: 1,
    date_format: "dmy",
    decimal: ",",
    label: 2,
    reference: null,
    amount: { kind: "signed", column: 4 },
  };
  it.each([
    ["shorter", 0],
    ["equal", 2],
    ["longer", 5],
  ])("keeps the roles and finds the first row again under a %s title block", (_, title) => {
    const preset = presetColumns(titled(title), last);
    expect(preset).toEqual({
      columns: { ...last, first_row: title + 2 },
      uncertain: false,
      changed: false,
    });
    expect(readBankLines(titled(title), preset!.columns, TODAY).lines).toHaveLength(2);
  });
  it("is dropped without a header, or when the header's cells do not fit the roles", () => {
    expect(presetColumns(rows.slice(1).join("\n"), last)).toBeNull();
    // the amount column of the last file is now the reference, or a balance
    for (const header of [
      "Date;Date valeur;Libellé;Montant;Référence",
      "Date;Date valeur;Libellé;Référence;Solde",
    ])
      expect(presetColumns([header, ...rows.slice(1)].join("\n"), last), header).toBeNull();
    expect(presetColumns(DIRECTION, last)).toBeNull();
    expect(presetColumns(titled(0), { ...last, date: 2 })).toBeNull();
    expect(presetColumns(titled(0), undefined)).toBeNull();
  });
  const plain: BankColumns = {
    delimiter: ";",
    first_row: 2,
    date: 0,
    date_format: "dmy",
    decimal: ",",
    label: 1,
    reference: null,
    amount: { kind: "signed", column: 2 },
  };
  const file = (...lines: string[]) => ["Date;Libellé;Montant", ...lines].join("\n");
  it("finds the decimal mark and the order of the date again, and says when they changed", () => {
    const dots = file("01/12/2026;VIR A;150.250", "02/12/2026;VIR B;75.500");
    const preset = presetColumns(dots, plain)!;
    expect(preset).toEqual({
      columns: { ...plain, decimal: "." },
      uncertain: false,
      changed: true,
    });
    expect(sumMillimes(readBankLines(dots, preset.columns, TODAY).lines)).toBe(225_750);
    const monthFirst = file("12/01/2026;A;1,000", "12/02/2026;B;1,000", "12/13/2026;C;1,000");
    expect(presetColumns(monthFirst, plain)).toEqual({
      columns: { ...plain, date_format: "mdy" },
      uncertain: false,
      changed: true,
    });
  });
  it("keeps the last decimal mark and order of the date when the file does not say", () => {
    const quiet = file("01/12/2026;VIR A;150", "02/12/2026;VIR B;75");
    const last: BankColumns = { ...plain, date_format: "mdy", decimal: "." };
    expect(presetColumns(quiet, last)).toMatchObject({ columns: last, changed: false });
  });
  it("is uncertain when two columns of the header are named for the amount", () => {
    const two = "Date;Libellé;Montant devise;Montant\n01/12/2026;VIR A;10,000;34,000";
    expect(presetColumns(two, plain)?.uncertain).toBe(true);
    expect(guessStatement(two).uncertain).toBe(true);
  });
});

describe("FIN-11 the sign of the amounts", () => {
  const millimes = (text: string) =>
    readBankLines(text, guessColumns(text), TODAY).lines.map((l) => l.amount_millimes);
  it("never takes a column of dashes for the direction", () => {
    for (const header of ["Référence", "Commentaire", "Cheque No"])
      expect([
        header,
        ...millimes(
          `Date;Libellé;${header};Montant\n01/12/2026;VIR A;-;400,000\n02/12/2026;VIR B;-;150,000`,
        ),
      ]).toEqual([header, 400_000, 150_000]);
    // both signs, or letters, do say a direction
    expect(millimes("Date;Libellé;X;Montant\n01/12/2026;A;-;4,000\n02/12/2026;B;+;1,000")).toEqual([
      -4000, 1000,
    ]);
  });
  it.each([
    ["Débit", "Crédit"],
    ["Retrait", "Dépôt"],
    ["Retraits", "Versements"],
    ["Withdrawals", "Deposits"],
    ["Paid out", "Paid in"],
    ["مدين", "دائن"],
    ["المدين", "الدائن"],
    ["سحب", "إيداع"],
  ])("knows the pair %s and %s, also in a file of withdrawals only", (debit, credit) => {
    const text = `Date;Libellé;${debit};${credit}\n01/12/2026;A;200,000;\n03/12/2026;B;12,500;`;
    expect(guessStatement(text)).toMatchObject({
      columns: { amount: { kind: "split", debit: 2, credit: 3 } },
      uncertain: false,
    });
    expect(millimes(text)).toEqual([-200_000, -12_500]);
  });
  it.each(["Débit/Crédit", "Debit/Credit Indicator", "Credit Debit Indicator", "مدين/دائن"])(
    "reads a direction column named %s, also when the last statement had it",
    (name) => {
      const text = `Date;Libellé;Montant;${name}\n02/12/2026;A;5,000;D\n03/12/2026;B;-2,000;C`;
      const guessed = guessStatement(text);
      expect(guessed).toMatchObject({
        columns: { amount: { kind: "direction", column: 2, direction: 3 } },
        uncertain: false,
      });
      expect(millimes(text)).toEqual([-5000, 2000]);
      expect(presetColumns(text, guessed.columns)).toEqual({
        columns: guessed.columns,
        uncertain: false,
        changed: false,
      });
    },
  );
  it("reads one signed column named Débit/Crédit, and doubts it", () => {
    const text = "Date;Libellé;Débit/Crédit\n02/12/2026;A;-5,000\n03/12/2026;B;2,000";
    expect(guessStatement(text).uncertain).toBe(true);
    expect(millimes(text)).toEqual([-5000, 2000]);
  });
  it("never takes a number of slip, a fee or a day for money when the real columns are there", () => {
    for (const name of ["N° versement", "N° dépôt", "Bordereau de versement", "Référence retrait"])
      expect([
        name,
        ...millimes(
          `Date;Libellé;${name};Débit;Crédit\n01/12/2026;VIR;4521;;25,00\n02/12/2026;FRAIS;;5,50;`,
        ),
      ]).toEqual([name, 25_000, -5500]);
    expect(
      millimes(
        "Date;Libellé;Montant;Frais de retrait;Versement\n01/12/2026;VIR;25,000;1,000;\n02/12/2026;B;-2,000;;",
      ),
    ).toEqual([25_000, -2000]);
    expect(
      millimes(
        "Date opération;Date versement;Libellé;Débit;Crédit\n01/12/2026;02/12/2026;VIR;;25,000",
      ),
    ).toEqual([25_000]);
  });
  it.each([
    "Montant retrait;Montant dépôt",
    "Withdrawal amount;Deposit amount",
    "Montant débit;Montant versement",
    "Retrait;Dépôt;Montant total",
  ])("reads the two amount columns of %s, also as the last statement had them", (names) => {
    const text = `Date;Libellé;${names}\n01/12/2026;A;2,000;;2,000\n02/12/2026;B;;5,000;5,000`;
    const guessed = guessStatement(text);
    expect(guessed.uncertain).toBe(false);
    expect(millimes(text)).toEqual([-2000, 5000]);
    expect(presetColumns(text, guessed.columns)).toMatchObject({
      columns: guessed.columns,
      uncertain: false,
    });
  });
  it("keeps the amount column beside two columns of fees or counts", () => {
    for (const names of ["Frais de retrait;Frais de dépôt", "Nombre de retraits;Nombre de dépôts"])
      expect(millimes(`Date;Libellé;Montant;${names}\n01/12/2026;A;-25,000;1;2`)).toEqual([
        -25_000,
      ]);
  });
  it("keeps the amount column beside two columns of slip numbers", () => {
    for (const names of [
      "Bordereau de retrait;Bordereau de versement",
      "Bordereaux retraits;Bordereaux versements",
      "Bon de retrait;Bon de versement",
      "Reçu de retrait;Reçu de versement",
      "Withdrawal slip;Deposit slip",
      "Withdrawal receipt;Deposit receipt",
      "وصل سحب;وصل إيداع",
      "قسيمة السحب;قسيمة الإيداع",
      "Bordereau débit;Bordereau crédit",
      "Avis de débit;Avis de crédit",
      "Reçu retrait;Reçu versement",
      "Debit slip;Credit slip",
      "Credit advice;Debit advice",
      "قسائم السحب;قسائم الإيداع",
      "إشعار مدين;إشعار دائن",
    ]) {
      const text = `Date;Libellé;Montant;${names}\n01/12/2026;A;-25,000;4521;\n02/12/2026;B;40,000;;4522`;
      expect([names, ...millimes(text)]).toEqual([names, -25_000, 40_000]);
      // Slip numbers are a guess: said on the page, and silent once the account's last statement had these columns.
      const { columns, uncertain } = guessStatement(text);
      expect([names, uncertain]).toEqual([names, true]);
      expect([names, presetColumns(text, columns)?.uncertain]).toEqual([names, false]);
      const slips: BankColumns = { ...columns, amount: { kind: "split", debit: 3, credit: 4 } };
      expect([names, presetColumns(text, slips)?.uncertain ?? true]).toEqual([names, true]);
    }
  });
  it.each([
    "Retrait;Versement par bordereau",
    "Retraits par bons de caisse;Versements",
    "Retrait (bon de caisse);Dépôt (bordereau)",
    "Withdrawals / vouchers;Deposits / receipts",
    "Paid out;Paid in (receipts)",
    "Retraits;Versements reçus de tiers",
    "سحب;إيداع بوصل",
    "Débit;Versement par bordereau",
    "Total bordereau retrait;Total bordereau versement",
  ])("reads the amounts of %s, whose names only mention a paper", (names) => {
    for (const total of ["", ";Montant total"]) {
      const text = `Date;Libellé;${names}${total}\n01/12/2026;A;25,000;;25,000\n02/12/2026;B;;40,000;40,000`;
      expect(millimes(text)).toEqual([-25_000, 40_000]);
      expect(guessStatement(text).uncertain).toBe(false);
    }
  });
  it("keeps the pair when one side alone looks like slip numbers and nothing else names the amounts", () => {
    const text = "Date;Libellé;Retraits;Versements reçus\n01/12/2026;A;25;\n02/12/2026;B;;40";
    expect(millimes(text)).toEqual([-25_000, 40_000]);
    expect(guessStatement(text).uncertain).toBe(false);
  });
  it("doubts two columns that look like slip numbers when nothing else names the amounts", () => {
    for (const names of [
      "Bordereau de retrait;Bordereau de versement",
      "Retrait par chèque;Versement par bordereau",
      "Débit (avis);Crédit (avis)",
    ]) {
      const text = `Date;Libellé;${names}\n01/12/2026;A;1200;\n02/12/2026;B;;300`;
      const { columns, uncertain } = guessStatement(text);
      expect([names, uncertain, ...millimes(text)]).toEqual([names, true, -1_200_000, 300_000]);
      // The person confirmed them once: no word at the next import.
      expect(presetColumns(text, columns)).toMatchObject({ columns, uncertain: false });
    }
  });
  it("keeps the header of the table below a block of totals when its columns look like slip numbers", () => {
    const amounts =
      "Compte;Devise;Total débit;Total crédit\n123;TND;1200;300\nDate;Libellé;Versement par bordereau;Retrait par chèque\n01/12/2026;A;;1200\n02/12/2026;B;300;";
    const { columns, uncertain } = guessStatement(amounts);
    expect([uncertain, columns.first_row, ...millimes(amounts)]).toEqual([
      true,
      4,
      -1_200_000,
      300_000,
    ]);
    expect(presetColumns(amounts, columns)).toMatchObject({ columns, uncertain: false });
    const slips =
      "Du date;Compte;Total débit;Total crédit\n01/12/2026;123;25,000;40,000\nDate;Libellé;Bordereau de retrait;Bordereau de versement;Montant\n01/12/2026;A;445566;;-25,000\n02/12/2026;B;;445567;40,000";
    expect([guessStatement(slips).uncertain, ...millimes(slips)]).toEqual([true, -25_000, 40_000]);
  });
  it("reads a pair as before when one side alone looks like slip numbers, also when that side is empty at first", () => {
    for (const names of [
      "Montant retrait;Versement par bordereau",
      "Retrait;Versement par bordereau;Montant total",
      "Retrait par chèque;Versement par bordereau;Montant total",
    ]) {
      const total = names.includes("total");
      const row = (out: string, into: string) =>
        `01/12/2026;A;${out};${into}${total ? `;${out || into}` : ""}`;
      const text = [
        `Date;Libellé;${names}`,
        ...Array<string>(22).fill(row("25,000", "")),
        row("", "40,000"),
      ].join("\n");
      const { columns, uncertain } = guessStatement(text);
      expect([names, uncertain, columns.amount]).toEqual([
        names,
        false,
        { kind: "split", debit: 2, credit: 3 },
      ]);
      expect(millimes(text).at(-1)).toBe(40_000);
      expect(presetColumns(text, columns)).toMatchObject({ columns, uncertain: false });
    }
  });
  it("reads as a pair two columns named for papers that repeat the amounts in whole numbers", () => {
    const text =
      "Date;Libellé;Retrait par chèque;Versement par bordereau;Montant total\n01/12/2026;A;1200;;1 200,000\n02/12/2026;B;0;300;300,000";
    expect([guessStatement(text).uncertain, ...millimes(text)]).toEqual([
      false,
      -1_200_000,
      300_000,
    ]);
  });
  it("does not doubt a sound pair beside an empty column named for a paper", () => {
    const text =
      "Date;Libellé;Débit;Crédit;Bordereau de versement\n01/12/2026;A;25,000;;\n02/12/2026;B;;40,000;";
    expect([guessStatement(text).uncertain, ...millimes(text)]).toEqual([false, -25_000, 40_000]);
  });
  it("keeps the pair Retrait and Dépôt of the last statement, and doubts two debit columns", () => {
    const text = "Date;Libellé;Retrait;Dépôt\n01/12/2026;A;200,000;\n03/12/2026;B;;12,500";
    expect(presetColumns(text, guessColumns(text))).toMatchObject({ uncertain: false });
    const two = "Date;Libellé;Débit devise;Débit;Crédit\n01/12/2026;A;60,000;200,000;";
    expect(guessStatement(two).uncertain).toBe(true);
  });
  it("doubts the columns of the last statement when this file says another amount layout", () => {
    const last: BankColumns = {
      ...guessColumns("Date;Libellé;Montant\n01/12/2026;A;1,000"),
    };
    for (const word of ["Sens", "Type"])
      expect(
        presetColumns(
          `Date;Libellé;Montant;${word}\n01/12/2026;VIR;400,000;C\n03/12/2026;FRAIS;12,500;D`,
          last,
        )?.uncertain,
      ).toBe(true);
  });
  it("prefers montant to mouvement", () => {
    const text = "Date;Mouvement;Montant\n01/12/2026;VIR A;400,000\n02/12/2026;FRAIS;-1,000";
    expect(guessStatement(text)).toMatchObject({
      columns: { label: 1, amount: { kind: "signed", column: 2 } },
      uncertain: false,
    });
  });
});

describe("FIN-11 previewWarnings", () => {
  const warnings = (text: string, columns = guessColumns(text)) =>
    previewWarnings(text, columns, TODAY);
  const amounts = (...cells: string[]) =>
    ["Date;Libellé;Montant", ...cells.map((c) => `01/12/2026;VIR;${c}`)].join("\n");
  it("doubts amounts that are all in or all out, unless two columns say it", () => {
    expect(warnings(amounts("1,000", "2,000")).oneSide).toBe(true);
    expect(warnings(amounts("-1,000", "-2,000")).oneSide).toBe(true);
    expect(warnings(amounts("1,000", "-2,000")).oneSide).toBe(false);
    expect(warnings(amounts("1,000")).oneSide).toBe(false);
    const split = "Date;Libellé;Débit;Crédit\n01/12/2026;A;;1,000\n01/12/2026;B;;2,000";
    expect(warnings(split).oneSide).toBe(false);
  });
  it("doubts the decimal mark when the amounts disagree, or could be whole thousands", () => {
    expect(warnings(amounts("1.500", "2.000", "150,250")).decimalDoubt).toBe(true);
    expect(warnings(amounts("1,500", "350", "12,000")).decimalDoubt).toBe(true);
    expect(warnings(amounts("1 500,000", "350,000", "0", "-12,5")).decimalDoubt).toBe(false);
    expect(warnings(amounts("1.500,000", "2.000,500")).decimalDoubt).toBe(false);
    expect(warnings(amounts("1500", "350")).decimalDoubt).toBe(false);
  });
  it("sees a decimal comma that spilled into the empty last column, not an unnamed last column", () => {
    const spilled =
      "Date,Libellé,Montant,Référence\n01/12/2026,VIR A,25,500,\n02/12/2026,VIR B,30,250,";
    expect(warnings(spilled).wider).toBe(2);
    const ended = "Date,Libellé,Montant,\n01/12/2026,A,25,500\n02/12/2026,B,-30,250";
    expect(warnings(ended).wider).toBe(2);
    const grouped = "Date,Description,Amount,Reference\n01/12/2026,A,25,500.000,";
    expect(warnings(grouped).wider).toBe(1);
    expect(warnings("Date;Libellé;Montant;\n01/12/2026;VIR;25,000;TND").wider).toBe(0);
    expect(warnings("Date,Libellé,Montant\n01/12/2026,VIR,25.000,").wider).toBe(0);
  });
  it("says nothing of a plain file", () => {
    expect(warnings(SIGNED)).toEqual({
      above: [],
      multiline: [],
      dateOrder: false,
      wider: 0,
      oneSide: false,
      decimalDoubt: false,
      amountElsewhere: false,
    });
    expect(warnings(SPLIT)).toEqual({
      above: [],
      multiline: [],
      dateOrder: false,
      wider: 0,
      oneSide: false,
      decimalDoubt: false,
      amountElsewhere: false,
    });
    // a delimiter at the end of each data line adds no filled cell
    expect(warnings("Date;Libellé;Montant\n01/12/2026;VIR;25,000;")).toMatchObject({ wider: 0 });
  });
  it("sees an amount left in another column on a row with nothing in the debit nor the credit", () => {
    const HEADER = "Date;Libellé;Bordereau de retrait;Bordereau de versement;Montant";
    const sides = ["01/12/2026;A;1200;0;1200", "02/12/2026;B;0;300;300"];
    const elsewhere = (rows: string[], header = HEADER) =>
      warnings([header, ...rows].join("\n")).amountElsewhere;
    expect(elsewhere([...sides, "03/12/2026;C;0;0;50"])).toBe(true);
    expect(elsewhere([...sides, "03/12/2026;C;;;50"])).toBe(true);
    expect(elsewhere([...sides, "03/12/2026;C;;;٥٠"])).toBe(true);
    // row 40 of the file, past the rows the columns are guessed from
    const many = Array.from({ length: 38 }, (_, i) => sides[i % 2]!);
    expect(elsewhere([...many, "03/12/2026;C;0;0;50"])).toBe(true);
    expect(elsewhere([...sides, "03/12/2026;C;0;0;50"], "Date;Libellé;Débit;Crédit;Montant")).toBe(
      true,
    );
    expect(
      elsewhere([...sides, "03/12/2026;C;0;0;50"], "Date;Libellé;Débit;Crédit;Mouvement"),
    ).toBe(true);
    // a label that holds a day is no amount
    expect(
      elsewhere(
        ["01/12/2026;SOLDE AU 30/11/2026;;", "01/12/2026;A;1200;", "02/12/2026;B;;300"],
        "Date;Mouvement;Débit;Crédit",
      ),
    ).toBe(false);
    // the opening balance left out by hand: the names are still those of the header
    const opening = [HEADER, "01/12/2026;SOLDE INITIAL;0;0;500", ...sides, "03/12/2026;C;0;0;50"];
    const below = { ...guessColumns(opening.join("\n")), first_row: 3 };
    expect(warnings(opening.join("\n"), below).amountElsewhere).toBe(true);
    expect(warnings(opening.slice(0, -1).join("\n"), below).amountElsewhere).toBe(false);
    // a dated total has both sides
    expect(elsewhere([...sides, "03/12/2026;TOTAL;1200;300;900"])).toBe(false);
    expect(elsewhere(sides)).toBe(false);
    expect(elsewhere([...sides, "03/12/2026;C;0;0;0,000"])).toBe(false);
    expect(
      elsewhere(
        [...sides, "03/12/2026;C;0;0;50"],
        "Date;Libellé;Bordereau de retrait;Bordereau de versement;Montant frais",
      ),
    ).toBe(false);
    expect(elsewhere([...sides, ";TOTAL;1200;300;1550"])).toBe(false);
    const text = [HEADER, ...sides, "03/12/2026;C;0;0;50"].join("\n");
    const signed = { ...guessColumns(text), amount: { kind: "signed" as const, column: 4 } };
    expect(warnings(text, signed).amountElsewhere).toBe(false);
  });
  it("names the rows above the first data row that read as bank lines", () => {
    expect(warnings(SIGNED, { ...guessColumns(SIGNED), first_row: 4 }).above).toEqual([2, 3]);
  });
  it("doubts the order of the date over more than 400 days, or an old first day", () => {
    const text = (...days: string[]) =>
      ["Date;Libellé;Montant", ...days.map((d) => `${d};VIR;1,000`)].join("\n");
    expect(warnings(text("01/12/2026", "02/12/2026")).dateOrder).toBe(false);
    expect(warnings(text("15/11/2025")).dateOrder).toBe(false);
    expect(warnings(text("14/11/2025")).dateOrder).toBe(true);
  });
  it("counts the data rows with more cells than the header, or than most rows", () => {
    const comma = "Date,Libellé,Montant\n01/12/2026,VIR,25,500\n02/12/2026,VIR,26";
    expect(warnings(comma).wider).toBe(1);
    const bare = "01/12/2026,VIR,25\n02/12/2026,VIR,26\n03/12/2026,VIR,27,500";
    expect(warnings(bare).wider).toBe(1);
    const ended = "Date,Libellé,Montant,\n01/12/2026,VIR A,25,500,\n02/12/2026,VIR B,30,250,";
    expect(warnings(ended).wider).toBe(2);
  });
  it("names the rows with a cell over several lines, as when a stray quote took other rows", () => {
    const text =
      'Date;Libellé;Montant\n01/12/2026;"STE A;1\n02/12/2026;B;2\n03/12/2026;TUYAU 5";3\n04/12/2026;C;4';
    expect(warnings(text).multiline).toEqual([2]);
  });
});

describe("FIN-11 summarize", () => {
  it("totals money in and out apart, in millimes, and gives the first and last day", () => {
    const read = readBankLines(SIGNED, guessColumns(SIGNED), TODAY);
    expect(summarize(read)).toEqual({
      lines: 2,
      inMillimes: 1_638_000,
      outMillimes: 12_500,
      firstDay: "2026-12-01",
      lastDay: "2026-12-03",
      rows: 2,
    });
    expect(parseDelimited(SIGNED, ";")).toHaveLength(3);
  });
  it("has no day when nothing is read", () => {
    expect(summarize({ lines: [], skipped: [{ row: 1, reason: "date" }], blank: 0 })).toMatchObject(
      {
        lines: 0,
        rows: 1,
        firstDay: null,
        lastDay: null,
      },
    );
  });
  it("adds payments without a float", () => {
    expect(sumMillimes([{ amount_millimes: 100 }, { amount_millimes: 200 }])).toBe(300);
  });
});

describe("FIN-11 the address of the statements page", () => {
  it("keeps state, account and dates, and nothing else", () => {
    const filters = parseBankFilters(
      new URLSearchParams("etat=rapprochees&compte=Compte+test&du=2026-12-01&au=2026-12-31&q=x"),
    );
    expect(filters).toEqual({
      state: "matched",
      account: "Compte test",
      from: "2026-12-01",
      to: "2026-12-31",
    });
    expect(bankFiltersToSearch(filters)).toBe(
      "etat=rapprochees&compte=Compte+test&du=2026-12-01&au=2026-12-31",
    );
  });
  it("starts on the lines to match and drops what is not a date", () => {
    const filters = parseBankFilters(new URLSearchParams("etat=nope&du=01/12/2026"));
    expect(filters).toEqual({ state: "toMatch", account: "", from: "", to: "" });
    expect(bankFiltersToSearch(filters)).toBe("");
    expect(bankLineQuery(filters)).toEqual({ state: "toMatch" });
  });
  it("offers one name per account, whatever its case and spaces", () => {
    expect(
      accountNames([{ account: "Compte  Test" }, { account: "compte test" }, { account: "B" }]),
    ).toEqual(["Compte  Test", "B"]);
  });
});

describe("FIN-11 refusals", () => {
  const body = (code: string, name: string, reason: string) => ({
    error: { code, fields: [{ name, reason }] },
  });
  it("names them from the status, the code and the reason", () => {
    expect(bankRefusalOf(409, body("STATE_CONFLICT", "file", "alreadyImported"))).toBe(
      "alreadyImported",
    );
    expect(bankRefusalOf(400, body("VALIDATION_FAILED", "file", "empty"))).toBe("empty");
    expect(bankRefusalOf(400, body("VALIDATION_FAILED", "columns.date", "invalid"))).toBe(
      "invalid",
    );
    expect(bankRefusalOf(422, body("RULE_REFUSED", "payment_ids", "sumDiffers"))).toBe(
      "sumDiffers",
    );
    expect(bankRefusalOf(409, body("KEY_REUSED", "", ""))).toBe("keyReused");
    expect(bankRefusalOf(403, {})).toBe("forbidden");
    expect(bankRefusalOf(404, {})).toBe("notFound");
    expect(bankRefusalOf(500, {})).toBeNull();
  });
});
