import type { components, paths } from "@fastgo/contract";
import {
  BANK_LIMITS,
  detectDelimiter,
  parseBankDay,
  parseDelimited,
  readBankLines,
  type BankColumns,
  type BankDateFormat,
  type BankDecimal,
  type BankDelimiter,
  type BankRead,
} from "@fastgo/domain";
import {
  failureOf,
  listAnswer,
  readOne,
  sendStep,
  type ListAnswer,
  type OneAnswer,
  type StepAnswerOf,
} from "./answers";
import type { ApiClient } from "./api";

// FIN-11 (YB2): the bank statements of the accountant (`/reglements/releves`). The file is decoded and previewed here with the reader the
// API also uses (`readBankLines`); the API decides. A match never creates or changes a payment.

export type BankStatement = components["schemas"]["BankStatement"];
export type BankStatementImported = components["schemas"]["BankStatementImported"];
export type BankLine = components["schemas"]["BankLine"];
export type BankLineState = components["schemas"]["BankLineState"];
export type BankLineCounts = components["schemas"]["BankLineCounts"];
export type BankPayment = components["schemas"]["BankPayment"];
export type BankImport = components["schemas"]["BankStatementImportRequest"];
export type BankCandidates = components["schemas"]["BankCandidateList"];

// ---- The file -------------------------------------------------------------------------------------------------------------------

/** UTF-16 when a byte order mark says so, else UTF-8 if every byte is, else windows-1252 (the usual export of an older tool). */
export function decodeStatement(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

// ---- The columns ----------------------------------------------------------------------------------------------------------------

type Role = "date" | "label" | "reference" | "debit" | "credit" | "amount" | "direction";

const fold = (text: string) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();

// Words of a header, in French, English and Arabic, written as `fold` leaves them. PROVISIONAL: no bank is assumed.
const HEADERS: Record<Role, RegExp> = {
  date: /\bdate\b|تاريخ/,
  label:
    /libelle|\blabel\b|description|designation|operation|motif|details?\b|narrative|البيان|بيان|الوصف|العملية|التفاصيل/,
  reference: /\bref|numero|\bn°|cheque number|المرجع|مرجع/,
  debit: /debit|مدين/,
  // دائن folds to داين: the hamza is a mark once the text is decomposed.
  credit: /credit|داين/,
  amount: /montant|amount|مبلغ/,
  direction: /\bsens\b|\bdc\b|d\/c|c\/d|direction|\bsign\b|الاتجاه/,
};
/** The order the roles take their column in: a "Date opération" is a date before it is an operation. */
const ORDER: Role[] = ["date", "debit", "credit", "direction", "amount", "reference", "label"];
const VALUE_DATE = /valeur|value|القيمة/;
/** A running balance: never an amount. */
const BALANCE = /solde|balance|رصيد/;
const MONEY: Role[] = ["debit", "credit", "amount"];
/** Words that name money only when no better one does: they also name slips, fees and operations. */
const WEAK = {
  debit: /retrait|withdrawal|\bpaid out|سحب/,
  credit: /depot|versement|deposit|\bpaid in|ايداع/,
  amount: /^mouvements?\b/,
};
/** Beside a column of amounts, two of these are no pair of amounts. */
const COUNTED = /frais|commission|\bfees?\b|nombre|\bnb|number|عمولة|عدد/;
/** Words for the paper of an operation. A name says little ("Versement par bordereau" is an amount): its cells decide, see `slipsOf`. */
const SLIP =
  /bordereau|\bbons?\b|\brecus?\b|\bavis\b|ticket|piece|quittance|cheque|\bslips?\b|receipt|voucher|advice|وصل|وصولات|ايصال|قسيمة|قسايم|اشعار/;
const notMoney = (name: string) =>
  BALANCE.test(name) || HEADERS.date.test(name) || HEADERS.reference.test(name);

/** Whether a header cell names a role. "Débit/Crédit" names neither side: it is a direction or a signed amount, as its cells say. */
function says(role: Role, name: string): boolean {
  if (!HEADERS[role].test(name) || (MONEY.includes(role) && notMoney(name))) return false;
  const both = HEADERS.debit.test(name) && HEADERS.credit.test(name);
  return !both || role === "amount" || role === "direction";
}

/** The columns named for a side and for a paper that hold only numbers with no decimal mark or space: slip numbers, maybe. */
function slipsOf(cells: string[], data: string[][]): Set<number> {
  const slips = cells.map((cell, column) => {
    const name = fold(cell);
    const side = [HEADERS.debit, HEADERS.credit, WEAK.debit, WEAK.credit].some((w) => w.test(name));
    if (!side || !SLIP.test(name) || HEADERS.amount.test(name) || notMoney(name)) return -1;
    return data.every((r) => /^[^\s.,٫٬]*$/.test((r[column] ?? "").trim())) ? column : -1;
  });
  return new Set(slips.filter((column) => column >= 0));
}

function headerRoles(cells: string[], slips = new Set<number>()): Partial<Record<Role, number>> {
  const found: Partial<Record<Role, number>> = {};
  const taken = new Set<number>();
  const names = cells.map(fold);
  for (const role of ORDER) {
    const fits = names
      .map((name, column) => ({ name, column }))
      .filter((c) => !taken.has(c.column) && c.column < BANK_LIMITS.columns)
      .filter((c) => says(role, c.name) && !(MONEY.includes(role) && slips.has(c.column)));
    // The day of the operation, not the value date.
    const hit = fits.find((c) => !VALUE_DATE.test(c.name)) ?? fits[0];
    if (!hit) continue;
    found[role] = hit.column;
    taken.add(hit.column);
  }
  const weak = (role: keyof typeof WEAK) => {
    const at = names.findIndex(
      (n, c) =>
        (!taken.has(c) || c === found.amount) &&
        WEAK[role].test(n) &&
        !notMoney(n) &&
        !slips.has(c) &&
        (found.amount === undefined || !COUNTED.test(n)),
    );
    return at >= 0 ? at : undefined;
  };
  const debit = found.debit ?? weak("debit");
  const credit = found.credit ?? weak("credit");
  // Two columns named for a side each say more than an amount beside them ("Retrait;Dépôt;Montant total"), or are that amount
  // ("Montant retrait;Montant dépôt").
  if (debit !== undefined && credit !== undefined && debit !== credit) {
    const { amount, ...others } = found;
    const pair = { ...others, debit, credit };
    return amount === undefined || amount === debit || amount === credit
      ? pair
      : { ...pair, amount };
  }
  if (found.amount !== undefined || found.debit !== undefined || found.credit !== undefined)
    return found;
  const amount = weak("amount");
  return amount === undefined ? found : { ...found, amount };
}

const FORMATS: BankDateFormat[] = ["dmy", "ymd", "mdy"];
const isDay = (cell: string) => FORMATS.some((f) => parseBankDay(cell, f) !== null);
const DIRECTION_WORDS = /^(C|CR|CREDIT|CRÉDIT|D|DR|DB|DEBIT|DÉBIT|\+|-)$/i;

/** The decimal mark the amounts use: the last "," or "." of a cell followed by 1 to 3 digits. `otherwise` when nothing says. */
function guessDecimal(cells: string[], otherwise: BankDecimal): BankDecimal {
  let comma = 0;
  let dot = 0;
  for (const cell of cells) {
    const mark = /([.,])\d{1,3}\D*$/.exec(cell.trim())?.[1];
    if (mark === ",") comma++;
    else if (mark === ".") dot++;
  }
  return dot === comma ? otherwise : dot > comma ? "." : ",";
}

/** How the days and the amounts of these data rows are written; what they do not say is as in `last`. */
function guessFormats(
  data: string[][],
  date: number,
  amount: BankColumns["amount"],
  last: Pick<BankColumns, "date_format" | "decimal"> = { date_format: "dmy", decimal: "," },
): Pick<BankColumns, "date_format" | "decimal"> {
  const read = (format: BankDateFormat) =>
    data.filter((r) => parseBankDay(r[date] ?? "", format) !== null).length;
  const money = amount.kind === "split" ? [amount.debit, amount.credit] : [amount.column];
  return {
    date_format: FORMATS.reduce((best, f) => (read(f) > read(best) ? f : best), last.date_format),
    decimal: guessDecimal(
      data.flatMap((r) => money.map((column) => r[column] ?? "")),
      last.decimal,
    ),
  };
}
/** More than one column of the header is named for one of these roles. */
const several = (names: string[], ...roles: Role[]) =>
  roles.some((role) => names.filter((name) => says(role, name)).length > 1);

/**
 * The header among the first rows: the one that names the most roles, 2 at least; -1 when none does. `slips`: two of its columns
 * look like the slip numbers of each side.
 */
function findHeader(rows: string[][]): {
  header: number;
  roles: Partial<Record<Role, number>>;
  slips: boolean;
} {
  let header = -1;
  let roles: Partial<Record<Role, number>> = {};
  for (let i = 0; i < Math.min(rows.length, 30); i++) {
    const found = headerRoles(rows[i]!);
    const count = Object.keys(found).length;
    if (count >= 2 && count > Object.keys(roles).length) {
      header = i;
      roles = found;
    }
  }
  if (header < 0) return { header, roles, slips: false };
  // Only a pair whose two sides both look like slip numbers is doubted. It leaves its place to a column of amounts of its own; without
  // one it stays.
  const data = rows.slice(header + 1, header + 21);
  const papers = slipsOf(rows[header]!, data);
  const { debit, credit, amount } = roles;
  if (debit === undefined || credit === undefined || !papers.has(debit) || !papers.has(credit))
    return { header, roles, slips: false };
  // The same numbers as in the column of amounts are amounts. A side at 0 is the empty one.
  const sizeOf = (cell = "") => Math.abs(Number(cell.replace(/\s/g, "").replace(",", ".")));
  const sides = data
    .map((r) => ({
      side: [r[debit], r[credit]].find((c) => c && sizeOf(c) !== 0),
      amount: r[amount ?? -1],
    }))
    .filter((r) => r.side);
  if (sides.length > 0 && sides.every((r) => sizeOf(r.side) === sizeOf(r.amount)))
    return { header, roles, slips: false };
  return {
    header,
    roles: amount === undefined ? roles : headerRoles(rows[header]!, papers),
    slips: true,
  };
}

const NUMBER = /^[^\p{L}]*\d[^\p{L}]*$/u;

/**
 * The columns as the header words suggest them, else as the cells do. The person sees every choice and can change it. `uncertain`:
 * the amount column is not to be trusted without a look (no header, no known word for it, or several columns named so).
 */
export function guessStatement(
  text: string,
  delimiter: BankDelimiter = detectDelimiter(text),
): { columns: BankColumns; uncertain: boolean } {
  const all = parseDelimited(text.slice(0, 40_000), delimiter);
  const rows = all.slice(0, 60);
  const { header, roles, slips } = findHeader(rows);
  const first =
    header >= 0
      ? header + 1
      : Math.max(
          rows.findIndex((r) => r.some(isDay)),
          0,
        );
  const data = rows.slice(first, first + 20);
  const width = Math.min(Math.max(1, ...data.map((r) => r.length)), BANK_LIMITS.columns);
  const columns = [...Array(width).keys()];
  const cellsOf = (column: number) =>
    data.map((r) => (r[column] ?? "").trim()).filter((c) => c !== "");
  const share = (column: number, test: (cell: string) => boolean) => {
    const cells = cellsOf(column);
    return cells.length > 0 && cells.filter(test).length / cells.length >= 0.8;
  };

  const date = roles.date ?? columns.find((c) => share(c, isDay)) ?? 0;

  const numeric = columns.filter((c) => share(c, (cell) => NUMBER.test(cell) && !isDay(cell)));
  // The row that names the columns, also when too few words are known to call it a header.
  const names = (rows[header >= 0 ? header : first - 1] ?? []).map(fold);
  // Found by its cells alone, a direction needs a letter or both signs: a column of "-" is an empty one. Never a column named otherwise.
  const saysDirection = (c: number) => {
    const cells = cellsOf(c);
    const known = ORDER.some((role) => says(role, names[c] ?? ""));
    return (
      !known &&
      share(c, (cell) => DIRECTION_WORDS.test(cell)) &&
      (cells.some((cell) => /^[a-z]/i.test(cell)) || (cells.includes("+") && cells.includes("-")))
    );
  };
  const direction = roles.direction ?? columns.find(saysDirection);
  const amounts = numeric.filter(
    (c) => c !== date && c !== roles.reference && !BALANCE.test(names[c] ?? ""),
  );
  const amountColumn = roles.amount ?? amounts.at(-1) ?? width - 1;
  const length = (column: number) => cellsOf(column).join("").length;
  const words = (column: number) => !numeric.includes(column);
  const label =
    roles.label !== undefined && words(roles.label)
      ? roles.label
      : (columns
          .filter((c) => c !== date && c !== amountColumn && c !== direction && words(c))
          .sort((a, b) => length(b) - length(a))[0] ?? date);

  const split = roles.debit !== undefined && roles.credit !== undefined;
  const amount: BankColumns["amount"] = split
    ? { kind: "split", debit: roles.debit!, credit: roles.credit! }
    : direction !== undefined && direction !== amountColumn
      ? { kind: "direction", column: amountColumn, direction }
      : { kind: "signed", column: amountColumn };
  return {
    columns: {
      delimiter,
      first_row: first + 1,
      date,
      ...guessFormats(all.slice(first), date, amount),
      label,
      reference: roles.reference ?? null,
      amount,
    },
    uncertain:
      header < 0 ||
      slips ||
      (split
        ? several(names, "debit", "credit")
        : roles.amount === undefined || several(names, "amount")),
  };
}

export const guessColumns = (text: string, delimiter?: BankDelimiter): BankColumns =>
  guessStatement(text, delimiter).columns;

/**
 * The column ROLES of the last statement of the account, with the header and the first data row found again in this file (title
 * blocks differ from one export to the next), and so are the decimal mark and the order of the date: `changed` when they are no longer
 * those of the last statement. Null when there is no header, its cells do not fit the roles, or nothing can be read.
 */
export function presetColumns(
  text: string,
  last: BankColumns | undefined,
): { columns: BankColumns; uncertain: boolean; changed: boolean } | null {
  if (!last) return null;
  const head = text.slice(0, 40_000);
  const rows = parseDelimited(head, last.delimiter);
  const { header, roles, slips } = findHeader(rows);
  if (header < 0) return null;
  const names = rows[header]!.map(fold);
  const { amount } = last;
  const used: [Role, number | null][] = [
    ["date", last.date],
    ["label", last.label],
    ["reference", last.reference],
    ...((amount.kind === "split"
      ? [
          ["debit", amount.debit],
          ["credit", amount.credit],
        ]
      : [["amount", amount.column]]) as [Role, number][]),
    ["direction", amount.kind === "direction" ? amount.direction : null],
  ];
  // A cell fits a role when it says so, or says nothing known while no other column of this header is named for that role.
  const fits = (role: Role, column: number) => {
    const name = names[column];
    if (name === undefined || (MONEY.includes(role) && BALANCE.test(name))) return false;
    if (says(role, name) || roles[role] === column) return true;
    return roles[role] === undefined && ORDER.every((other) => !says(other, name));
  };
  if (used.some(([role, column]) => column !== null && !fits(role, column))) return null;
  const formats = guessFormats(rows.slice(header + 1), last.date, amount, last);
  const columns = { ...last, ...formats, first_row: header + 2 };
  // Any day passes: only "can these columns be read at all" is asked here.
  if (readBankLines(head, columns, "9999-12-31").lines.length === 0) return null;
  // The header of this file, when it is clear or only doubted for its slips, may say another layout: a direction column the last file
  // had not, or amounts beside columns of slip numbers.
  const guess = guessStatement(text, last.delimiter);
  const differs =
    (!guess.uncertain || slips) && JSON.stringify(guess.columns.amount) !== JSON.stringify(amount);
  return {
    columns,
    uncertain:
      differs ||
      (amount.kind === "split" ? several(names, "debit", "credit") : several(names, "amount")),
    changed: formats.date_format !== last.date_format || formats.decimal !== last.decimal,
  };
}

const DAY_MS = 86_400_000;
const DOUBTFUL_DAYS = 400;

/**
 * What the preview warns of: `above`, rows above the first data row that read as bank lines; `dateOrder`, days spread or old enough
 * that day and month may be swapped; `wider`, data rows with more cells than the header (or than most rows), as when the separator
 * is also the decimal mark; `multiline`, rows with a cell over several lines, as when a stray quote took the rows up to the next one;
 * `oneSide`, every amount in or every amount out though one column says both; `decimalDoubt`, amounts whose decimal mark is not clear;
 * `amountElsewhere`, with a debit and a credit, a data row with neither that has an amount in another column named for
 * amounts.
 */
export function previewWarnings(text: string, columns: BankColumns, today: string) {
  const { lines: all, skipped } = readBankLines(text, { ...columns, first_row: 1 }, today);
  const above = all.filter((l) => l.row < columns.first_row).map((l) => l.row);
  const lines = all.filter((l) => l.row >= columns.first_row);
  const days = lines.map((l) => l.day).sort();
  const incoming = lines.filter((l) => l.amount_millimes > 0).length;
  const oneSide =
    columns.amount.kind !== "split" &&
    lines.length > 1 &&
    (incoming === 0 || incoming === lines.length);
  const span = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / DAY_MS;
  const [first, last] = [days[0], days.at(-1)];
  const dateOrder =
    first !== undefined &&
    last !== undefined &&
    (span(first, last) > DOUBTFUL_DAYS || span(first, today) > DOUBTFUL_DAYS);

  const rows = parseDelimited(text, columns.delimiter);
  // Empty cells at the end say nothing: a trailing delimiter is not a column.
  const filled = (r: string[]) => r.findLastIndex((c) => c.trim() !== "") + 1;
  const data = rows.slice(columns.first_row - 1).filter((r) => filled(r) > 0);
  const widths = data.map(filled);
  const multiline = rows.flatMap((r, index) =>
    index + 1 >= columns.first_row && r.some((c) => /[\r\n]/.test(c.trim())) ? [index + 1] : [],
  );
  const header = rows[columns.first_row - 2] ?? [];
  let width = filled(header);
  if (width < 2) {
    const counts = new Map<number, number>();
    for (const w of widths) counts.set(w, (counts.get(w) ?? 0) + 1);
    width = [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 0;
  }
  const { amount } = columns;
  const money = amount.kind === "split" ? [amount.debit, amount.credit] : [amount.column];
  // "25,500" cut in two by a comma separator: digits follow the amount, and the row has more cells than the header.
  const spilled = (r: string[]) =>
    columns.delimiter === "," &&
    money.some((c) => /^\d{1,3}(\.\d{1,3})?(\s*\p{L}+)?$/u.test((r[c + 1] ?? "").trim()));
  const wider = data.filter(
    (r) =>
      filled(r) > Math.max(width, header.length) ||
      ((filled(r) > width || r.length > header.length) && spilled(r)),
  ).length;

  // The digits after the last mark of each amount; an amount without a mark has none.
  const written = data
    .flatMap((r) => money.map((c) => (r[c] ?? "").trim()))
    .filter((cell) => /[1-9]/.test(cell))
    .map((cell) => /([.,])(\d{1,3})\D*$/.exec(cell));
  const marked = written.filter((m) => m !== null);
  const decimalDoubt =
    new Set(marked.map((m) => m[1])).size > 1 ||
    // "1,500" beside "350": thousands as much as decimals
    (marked.length > 0 &&
      marked.length < written.length &&
      marked.every((m) => m[2]!.length === 3));
  // The row that names the columns, also when the person left out rows below it.
  const named = findHeader(rows.slice(0, columns.first_row - 1)).header;
  const used = [...money, columns.date, columns.label, columns.reference];
  const others = (rows[named] ?? header).flatMap((cell, column) => {
    const name = fold(cell);
    const isAmount = says("amount", name) || (WEAK.amount.test(name) && !notMoney(name));
    return isAmount && !COUNTED.test(name) && !used.includes(column) ? [column] : [];
  });
  // Not zero, in Latin or Arabic-Indic digits.
  const some = (row: number, column: number) => /[1-9١-٩۱-۹]/.test(rows[row - 1]?.[column] ?? "");
  const amountElsewhere =
    amount.kind === "split" &&
    skipped.some(
      ({ row, reason }) =>
        reason === "amount" &&
        row >= columns.first_row &&
        !money.some((c) => some(row, c)) &&
        others.some((c) => some(row, c)),
    );
  return { above, multiline, dateOrder, wider, oneSide, decimalDoubt, amountElsewhere };
}

export const sumMillimes = (items: readonly { amount_millimes: number }[]): number =>
  items.reduce((sum, item) => sum + item.amount_millimes, 0);

/** What the preview says of a read file. `rows` counts what the limit of the file counts: the lines read and the rows skipped. */
export function summarize(read: BankRead) {
  const days = read.lines.map((l) => l.day).sort();
  const money = read.lines.map((l) => l.amount_millimes);
  return {
    lines: read.lines.length,
    rows: read.lines.length + read.skipped.length,
    inMillimes: money.filter((m) => m > 0).reduce((a, b) => a + b, 0),
    outMillimes: money.filter((m) => m < 0).reduce((a, b) => a - b, 0),
    firstDay: days[0] ?? null,
    lastDay: days.at(-1) ?? null,
  };
}

// ---- The address of the page ----------------------------------------------------------------------------------------------------

/** The chips, with their word in the address. */
export const BANK_STATES: readonly {
  state: BankLineState;
  slug: string;
  count: keyof BankLineCounts;
}[] = [
  { state: "toMatch", slug: "a-rapprocher", count: "to_match" },
  { state: "matched", slug: "rapprochees", count: "matched" },
  { state: "setAside", slug: "mises-de-cote", count: "set_aside" },
  { state: "outgoing", slug: "sorties", count: "outgoing" },
];

/** `etat`, `compte`, `du`, `au`. Never a label, a reference or a customer: those are bank data. */
export type BankFilters = { state: BankLineState; account: string; from: string; to: string };

const day = (value: string | null) => (value && parseBankDay(value, "ymd") === value ? value : "");

export function parseBankFilters(params: URLSearchParams): BankFilters {
  return {
    state: BANK_STATES.find((s) => s.slug === params.get("etat"))?.state ?? "toMatch",
    account: (params.get("compte") ?? "").slice(0, BANK_LIMITS.account),
    from: day(params.get("du")),
    to: day(params.get("au")),
  };
}

export function bankFiltersToSearch(f: BankFilters): string {
  const params = new URLSearchParams();
  if (f.state !== "toMatch") params.set("etat", BANK_STATES.find((s) => s.state === f.state)!.slug);
  if (f.account) params.set("compte", f.account);
  if (f.from) params.set("du", f.from);
  if (f.to) params.set("au", f.to);
  return params.toString();
}

export type BankLineQuery = NonNullable<paths["/v1/bank-lines"]["get"]["parameters"]["query"]>;

export const bankLineQuery = (f: BankFilters): BankLineQuery => ({
  state: f.state,
  ...(f.account ? { account: f.account } : {}),
  ...(f.from ? { from: f.from } : {}),
  ...(f.to ? { to: f.to } : {}),
});

/** One name per account, as the API compares them: whatever the case and the spaces. */
export function accountKey(name: string): string {
  return name.replace(/\s+/g, " ").trim().toLowerCase();
}
export function accountNames(statements: readonly { account: string }[]): string[] {
  const names = new Map<string, string>();
  for (const { account } of statements)
    if (!names.has(accountKey(account))) names.set(accountKey(account), account);
  return [...names.values()];
}

// ---- Refusals -------------------------------------------------------------------------------------------------------------------

const REASONS = [
  "alreadyImported",
  "empty",
  "tooManyLines",
  "notLast",
  "linesDecided",
  "notToMatch",
  "notMatchable",
  "sumDiffers",
  "notDecided",
] as const;
/** A key of `backoffice.bankStatements.errors`. */
export type BankRefusal =
  (typeof REASONS)[number] | "forbidden" | "notFound" | "keyReused" | "busy" | "invalid";

export function bankRefusalOf(status: number, body: unknown): BankRefusal | null {
  const error = (body as { error?: { code?: string; fields?: { reason?: string }[] } } | undefined)
    ?.error;
  if (status === 403) return "forbidden";
  if (status === 404) return "notFound";
  if (status === 409 && error?.code === "KEY_REUSED") return "keyReused";
  if (status !== 400 && status !== 409 && status !== 422) return null;
  const reason = REASONS.find((r) => error?.fields?.some((f) => f.reason === r));
  return reason ?? (status === 409 ? "busy" : "invalid");
}

// ---- Reads and steps ------------------------------------------------------------------------------------------------------------

/** 100 is the most a page holds: the accounts and the files of the page come from it, more on demand. */
export async function fetchStatements(
  client: ApiClient,
  cursor?: string,
): Promise<ListAnswer<BankStatement>> {
  try {
    const { data, response } = await client.GET("/v1/bank-statements", {
      params: { query: cursor ? { limit: 100, cursor } : { limit: 100 } },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

export type BankLinesAnswer =
  | (Extract<ListAnswer<BankLine>, { status: "ok" }> & { counts: BankLineCounts })
  | Exclude<ListAnswer<BankLine>, { status: "ok" }>;

export async function fetchBankLines(
  client: ApiClient,
  query: BankLineQuery,
  cursor?: string,
): Promise<BankLinesAnswer> {
  try {
    const { data, response } = await client.GET("/v1/bank-lines", {
      params: { query: cursor ? { ...query, cursor } : query },
    });
    if (response.ok && data)
      return {
        status: "ok",
        items: data.items,
        nextCursor: data.next_cursor,
        counts: data.counts,
      };
    return { status: response.status === 400 ? "rejected" : failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export const fetchCandidates = (
  client: ApiClient,
  id: string,
  q: string,
): Promise<OneAnswer<BankCandidates>> =>
  readOne<BankCandidates>(() =>
    client.GET("/v1/bank-lines/{id}/candidates", {
      params: { path: { id }, query: q ? { q } : {} },
    }),
  );

export const importStatement = (
  client: ApiClient,
  body: BankImport,
  key: string,
): Promise<StepAnswerOf<BankStatementImported, BankRefusal>> =>
  sendStep(
    () =>
      client.POST("/v1/bank-statements", { params: { header: { "Idempotency-Key": key } }, body }),
    bankRefusalOf,
  );

/** No key: removing a removed statement answers 204 again. */
export async function removeStatement(
  client: ApiClient,
  id: string,
): Promise<StepAnswerOf<true, BankRefusal>> {
  try {
    const { error, response } = await client.DELETE("/v1/bank-statements/{id}", {
      params: { path: { id } },
    });
    if (response.ok) return { status: "ok", item: true };
    if (response.status === 401) return { status: "unauthorized" };
    const refusal = bankRefusalOf(response.status, error);
    return refusal ? { status: "refused", refusal } : { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

export const matchLine = (client: ApiClient, id: string, paymentIds: string[], key: string) =>
  sendStep<BankLine, BankRefusal>(
    () =>
      client.POST("/v1/bank-lines/{id}/match", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
        body: { payment_ids: paymentIds },
      }),
    bankRefusalOf,
  );

export const setAsideLine = (client: ApiClient, id: string, reason: string, key: string) =>
  sendStep<BankLine, BankRefusal>(
    () =>
      client.POST("/v1/bank-lines/{id}/set-aside", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
        body: { reason },
      }),
    bankRefusalOf,
  );

export const reopenLine = (client: ApiClient, id: string, key: string) =>
  sendStep<BankLine, BankRefusal>(
    () =>
      client.POST("/v1/bank-lines/{id}/reopen", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
      }),
    bankRefusalOf,
  );
