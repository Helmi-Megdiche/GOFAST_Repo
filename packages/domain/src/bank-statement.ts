// FIN-11 (YB2): reading a bank statement exported as delimited text, of any bank. The browser previews with these functions and the
// API decides with them. `row` numbers are 1-based rows of the file as parsed: a line break inside quotes adds no row, an empty
// line is a row. All limits are PROVISIONAL.
import { toLatinDigits } from "./digits";
import { cleanFreeText } from "./free-text";

export const BANK_LIMITS = {
  /** Characters of the text sent. */
  characters: 700_000,
  /** Data rows: the lines read plus the rows skipped. Blank rows do not count. */
  rows: 5_000,
  /** A column number is 0 to `columns - 1`. */
  columns: 60,
  account: 60,
  fileName: 200,
  label: 300,
  reference: 100,
  /** The content of a quoted cell: a longer one is not quoted. */
  quotedCell: 2_000,
  /** Runs of letters and digits of a payment reference that can still match by itself: bounds the work of an import. */
  referenceRuns: 10,
} as const;

export type BankDelimiter = ";" | "," | "\t" | "|";
export type BankDateFormat = "dmy" | "mdy" | "ymd";
export type BankDecimal = "," | ".";

/** The columns are 0-based. */
export type BankAmountColumns =
  | { kind: "signed"; column: number }
  | { kind: "split"; debit: number; credit: number }
  | { kind: "direction"; column: number; direction: number };

export type BankColumns = {
  delimiter: BankDelimiter;
  /** The row of the first data line. */
  first_row: number;
  date: number;
  date_format: BankDateFormat;
  decimal: BankDecimal;
  label: number;
  reference: number | null;
  amount: BankAmountColumns;
};

export type BankSkipReason = "date" | "amount" | "future" | "label";
export type BankReadLine = {
  row: number;
  day: string;
  label: string;
  reference: string | null;
  amount_millimes: number;
};
export type BankRead = {
  lines: BankReadLine[];
  skipped: { row: number; reason: BankSkipReason }[];
  blank: number;
};

/**
 * The quote that closes a quoted cell whose content starts at `from`, or -1: the first quote that is not doubled, when a delimiter,
 * a line end or the end of the text follows it and the content holds at most `BANK_LIMITS.quotedCell` characters.
 */
function closingQuote(text: string, from: number, delimiter: string): number {
  for (
    let i = from, length = 0;
    length <= BANK_LIMITS.quotedCell && i < text.length;
    i++, length++
  ) {
    if (text[i] !== '"') continue;
    const next = text[i + 1];
    if (next === '"') i++;
    else return next === undefined || next === delimiter || next === "\n" || next === "\r" ? i : -1;
  }
  return -1;
}

/**
 * The rows of cells of a delimited text. A quote opens a quoted cell only at the start of a cell and with a closing quote
 * (`closingQuote`); any other quote is a character of the cell, so a stray one never swallows the rows after it. Linear.
 */
export function parseDelimited(text: string, delimiter: BankDelimiter): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  const end = text.length;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < end) {
    let cell: string;
    const close = text[i] === '"' ? closingQuote(text, i + 1, delimiter) : -1;
    if (close !== -1) {
      cell = text.slice(i + 1, close).replaceAll('""', '"');
      i = close + 1;
    } else {
      const from = i;
      while (i < end && text[i] !== delimiter && text[i] !== "\n" && text[i] !== "\r") i++;
      cell = text.slice(from, i);
    }
    row.push(cell);
    if (i >= end) break;
    if (text[i] === delimiter) {
      i++;
      // A delimiter at the very end still opens a last, empty cell.
      if (i >= end) row.push("");
      continue;
    }
    i += text[i] === "\r" && text[i + 1] === "\n" ? 2 : 1;
    rows.push(row);
    row = [];
  }
  if (row.length > 0) rows.push(row);
  return rows;
}

/**
 * The delimiter that cuts the most of the first rows into the same number of cells (2 or more); then the more cells; then in the
 * order `;`, tab, `|`, `,` (a comma is often a decimal mark). `;` when none cuts anything.
 */
export function detectDelimiter(text: string): BankDelimiter {
  const head = text.slice(0, 20_000);
  let best: { delimiter: BankDelimiter; rows: number; cells: number } = {
    delimiter: ";",
    rows: 0,
    cells: 0,
  };
  for (const delimiter of [";", "\t", "|", ","] as const) {
    const counts = new Map<number, number>();
    for (const { length } of parseDelimited(head, delimiter).slice(0, 30)) {
      if (length > 1) counts.set(length, (counts.get(length) ?? 0) + 1);
    }
    for (const [cells, rows] of counts) {
      if (rows > best.rows || (rows === best.rows && cells > best.cells))
        best = { delimiter, rows, cells };
    }
  }
  return best.delimiter;
}

// An optional time after the date: after a space or "T", starting with hours and minutes.
const TIME = String.raw`(?:(?:\s+|T)\d{1,2}[:h]\d{2}.*)?`;
const SEPARATED = new RegExp(String.raw`^(\d{1,4})([/\-. ])(\d{1,2})\2(\d{1,4})${TIME}$`);
const COMPACT = new RegExp(String.raw`^(\d{8})${TIME}$`);

/** `YYYY-MM-DD`, or null when the cell is not a real day in this format. A 2-digit year is 20xx. */
export function parseBankDay(cell: string, format: BankDateFormat): string | null {
  const text = toLatinDigits(cell).trim();
  let parts: [string, string, string];
  const compact = COMPACT.exec(text)?.[1];
  if (compact) {
    parts =
      format === "ymd"
        ? [compact.slice(0, 4), compact.slice(4, 6), compact.slice(6)]
        : [compact.slice(0, 2), compact.slice(2, 4), compact.slice(4)];
  } else {
    const match = SEPARATED.exec(text);
    if (!match) return null;
    parts = [match[1]!, match[3]!, match[4]!];
  }
  const [a, b, c] = parts;
  const [y, m, d] = format === "ymd" ? [a, b, c] : format === "dmy" ? [c, b, a] : [c, a, b];
  if ((y.length !== 2 && y.length !== 4) || m.length > 2 || d.length > 2) return null;
  const year = y.length === 2 ? 2000 + Number(y) : Number(y);
  const month = Number(m);
  const day = Number(d);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1900 || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

// GH-682: no `\s*` before the one at the end (quadratic on a run of spaces); the text is trimmed after the removal.
const CURRENCY = /^(?:TND|DT|د\.?\s?ت\.?)\s*|(?:TND|DT|د\.?\s?ت\.?)$/i;
// Digits, plain or in groups of three with ONE group separator: space, no-break space, narrow no-break space, apostrophe, or
// whichever of "," and "." is not the decimal mark.
const amountPattern = (decimal: string, other: string) =>
  new RegExp(
    String.raw`^(\d{1,3}(?:([ \u00a0\u202f'’${other}])\d{3}(?:\2\d{3})*)?|\d+)(?:[${decimal}](\d{1,3}))?$`,
  );
const AMOUNT = { ",": amountPattern(",", "."), ".": amountPattern(".", ",") };

/** Millimes (a safe integer, never computed as a float); null for a blank cell; undefined when it cannot be read. */
export function parseBankAmount(cell: string, decimal: BankDecimal): number | null | undefined {
  let text = toLatinDigits(cell)
    .replace(/[\u061c\u200e\u200f]/g, "")
    .replace(/\u2212/g, "-")
    .trim();
  if (text === "") return null;
  let sign = "";
  let currency = false;
  let parentheses = false;
  for (;;) {
    const before = text;
    if (!currency && CURRENCY.test(text)) {
      currency = true;
      text = text.replace(CURRENCY, "").trim();
    }
    if (!sign && /^[+-]|[+-]$/.test(text)) {
      sign = /^[+-]/.test(text) ? text[0]! : text.at(-1)!;
      text = (/^[+-]/.test(text) ? text.slice(1) : text.slice(0, -1)).trim();
    }
    if (!parentheses && text.startsWith("(") && text.endsWith(")")) {
      parentheses = true;
      text = text.slice(1, -1).trim();
    }
    if (text === before) break;
  }
  const match = AMOUNT[decimal].exec(text);
  if (!match || (parentheses && sign)) return undefined;
  const millimes = Number(match[1]!.replace(/\D/g, "") + (match[3] ?? "").padEnd(3, "0"));
  if (!Number.isSafeInteger(millimes)) return undefined;
  return (parentheses || sign === "-") && millimes !== 0 ? -millimes : millimes;
}

/** Control characters, lone surrogates and direction controls out (SEC8), spaces collapsed, cut by characters (never in the middle of one). */
function clean(cell: string, max: number): string {
  const text = cleanFreeText(cell)
    .replace(/[\p{Cc}\p{Cs}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length <= max ? text : Array.from(text).slice(0, max).join("").trim();
}

const CREDIT = new Set(["C", "CR", "CREDIT", "CRÉDIT", "+"]);
const DEBIT = new Set(["D", "DR", "DB", "DEBIT", "DÉBIT", "-"]);

/** The signed millimes of one row, or null when they cannot be told. Never 0. */
function rowAmount(cells: string[], columns: BankColumns): number | null {
  const { amount, decimal } = columns;
  const read = (column: number) => parseBankAmount(cells[column] ?? "", decimal);
  if (amount.kind === "split") {
    const debit = read(amount.debit);
    const credit = read(amount.credit);
    // Exactly one of the two is filled with something other than zero. The sign inside says nothing: the column does.
    if (debit === undefined || credit === undefined || !debit === !credit) return null;
    return credit ? Math.abs(credit) : -Math.abs(debit!);
  }
  const value = read(amount.column);
  if (!value) return null;
  if (amount.kind === "signed") return value;
  const word = (cells[amount.direction] ?? "").normalize("NFC").trim().toUpperCase();
  if (CREDIT.has(word)) return Math.abs(value);
  return DEBIT.has(word) ? -Math.abs(value) : null;
}

/** The lines from `first_row` on. `today` is the day in Africa/Tunis. It does not check `BANK_LIMITS.rows`: the caller does. */
export function readBankLines(text: string, columns: BankColumns, today: string): BankRead {
  const out: BankRead = { lines: [], skipped: [], blank: 0 };
  const rows = parseDelimited(text, columns.delimiter);
  const { amount } = columns;
  const amountCells = amount.kind === "split" ? [amount.debit, amount.credit] : [amount.column];
  for (let index = Math.max(columns.first_row, 1) - 1; index < rows.length; index++) {
    const cells = rows[index]!;
    const row = index + 1;
    if ([columns.date, ...amountCells].every((c) => (cells[c] ?? "").trim() === "")) {
      out.blank++;
      continue;
    }
    const skip = (reason: BankSkipReason) => out.skipped.push({ row, reason });
    const day = parseBankDay(cells[columns.date] ?? "", columns.date_format);
    if (day === null) {
      skip("date");
      continue;
    }
    if (day > today) {
      skip("future");
      continue;
    }
    const millimes = rowAmount(cells, columns);
    if (millimes === null) {
      skip("amount");
      continue;
    }
    const label = clean(cells[columns.label] ?? "", BANK_LIMITS.label);
    if (label === "") {
      skip("label");
      continue;
    }
    const reference =
      columns.reference === null
        ? ""
        : clean(cells[columns.reference] ?? "", BANK_LIMITS.reference);
    out.lines.push({ row, day, label, reference: reference || null, amount_millimes: millimes });
  }
  return out;
}

/** Upper case, letters and digits only (Arabic-Indic digits read as Latin): how texts of a bank are compared (R-D, R-I). */
export function bankNormalize(text: string): string {
  return toLatinDigits(text)
    .normalize("NFC")
    .toUpperCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

/** The text part of what makes a line known again (R-D), with account, day, amount and the occurrence in its file. */
export function bankLineKey(label: string, reference: string | null): string {
  return `${bankNormalize(label)}|${bankNormalize(reference ?? "")}`;
}

/**
 * The runs of letters and the runs of digits of a text, upper case, Latin digits: everything else, and each change between a letter
 * and a digit, is a limit. A payment reference is found in a bank text as a sequence of whole runs (R-I).
 */
export function bankRuns(text: string): string[] {
  const plain = toLatinDigits(text).normalize("NFC").replace(/\p{M}/gu, "").toUpperCase();
  return plain.match(/\p{L}+|\p{N}+/gu) ?? [];
}

/**
 * A payment reference as R-I looks it up: its `bankRuns` joined by one space, or null when it can never match by itself (fewer than
 * 5 letters or digits, no digit, or more runs than `BANK_LIMITS.referenceRuns`).
 */
export function bankReferenceRuns(reference: string): string | null {
  const runs = bankRuns(reference);
  const joined = runs.join("");
  const usable =
    joined.length >= 5 && /\p{N}/u.test(joined) && runs.length <= BANK_LIMITS.referenceRuns;
  return usable ? runs.join(" ") : null;
}
