import { describe, expect, it } from "vitest";
import { readBankLines, parseDelimited, type BankColumns } from "@fastgo/domain";
import {
  accountNames,
  bankFiltersToSearch,
  bankRefusalOf,
  bankLineQuery,
  decodeStatement,
  guessColumns,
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

describe("FIN-11 presetColumns", () => {
  const last: BankColumns = {
    delimiter: ";",
    first_row: 2,
    date: 1,
    date_format: "dmy",
    decimal: ",",
    label: 2,
    reference: null,
    amount: { kind: "signed", column: 4 },
  };
  it("takes the columns of the last statement when they fit the file", () => {
    expect(presetColumns(SIGNED, last)).toEqual(last);
  });
  it("does not when a column is beyond the header, or nothing can be read", () => {
    expect(presetColumns(DIRECTION, last)).toBeNull();
    expect(presetColumns(SIGNED, { ...last, date: 2 })).toBeNull();
    expect(presetColumns(SIGNED, undefined)).toBeNull();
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
