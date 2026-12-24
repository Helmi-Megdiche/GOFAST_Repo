import type { components } from "@fastgo/contract";
import {
  LEDGER_ACCOUNTS,
  LEDGER_JOURNALS,
  rightOf,
  type BackofficeRole,
  type LedgerAccount,
  type LedgerJournal,
} from "@fastgo/domain";
import { failureOf, type Failure } from "./answers";
import type { ApiClient } from "./api";
import { currentMonthPeriod } from "./period";

// GES-05 (A24): the journals, the general ledger and the trial balance, computed by the API. The address is the source of truth: tab, period, journal, account.

export type JournalEntry = components["schemas"]["JournalEntry"];
export type LedgerLine = components["schemas"]["LedgerLine"];
export type LedgerTotals = components["schemas"]["LedgerTotals"];
export type LedgerBalance = components["schemas"]["LedgerBalance"];
export type AccountingSource = components["schemas"]["AccountingSource"];
type Ledger = components["schemas"]["AccountingLedger"];
export type TrialBalance = components["schemas"]["AccountingBalance"];

export const canReadBooks = (role: BackofficeRole): boolean => rightOf(role, "DR02") !== "–";

/** Shown while the expert-comptable has given no number to an account. */
export const ACCOUNT_PLACEHOLDER = "[COMPTE]";

export const BOOKS_TABS = ["journal", "ledger", "balance"] as const;
export type BooksTab = (typeof BOOKS_TABS)[number];
const TAB_PARAM: Record<BooksTab, string | null> = {
  journal: null,
  ledger: "grand-livre",
  balance: "balance",
};
export type BooksFilters = {
  tab: BooksTab;
  from: string;
  to: string;
  journal: LedgerJournal | "";
  account: LedgerAccount;
};

const oneOf = <T extends string>(list: readonly T[], value: string | null): T | null =>
  list.find((item) => item === value) ?? null;

export function parseBooksFilters(params: URLSearchParams, today: string): BooksFilters {
  const month = currentMonthPeriod(today);
  return {
    tab: BOOKS_TABS.find((tab) => TAB_PARAM[tab] === params.get("onglet")) ?? "journal",
    from: params.get("du") ?? month.from,
    to: params.get("au") ?? month.to,
    journal: oneOf(LEDGER_JOURNALS, params.get("journal")) ?? "",
    account: oneOf(LEDGER_ACCOUNTS, params.get("compte")) ?? "customers",
  };
}

export function booksSearch(f: BooksFilters, today: string): string {
  const month = currentMonthPeriod(today);
  const search = new URLSearchParams();
  const tab = TAB_PARAM[f.tab];
  if (tab) search.set("onglet", tab);
  if (f.from !== month.from) search.set("du", f.from);
  if (f.to !== month.to) search.set("au", f.to);
  if (f.journal) search.set("journal", f.journal);
  if (f.account !== "customers") search.set("compte", f.account);
  return search.toString();
}

export type JournalQuery = { from: string; to: string; journal?: LedgerJournal };
export const journalQuery = ({ from, to, journal }: BooksFilters): JournalQuery =>
  journal ? { from, to, journal } : { from, to };
export type LedgerQuery = { from: string; to: string; account: LedgerAccount };
export const ledgerQuery = ({ from, to, account }: BooksFilters): LedgerQuery => ({
  from,
  to,
  account,
});

export type BalanceQuery = { from: string; to: string };
export const balanceQuery = ({ from, to }: BooksFilters): BalanceQuery => ({ from, to });

type Paged<T> = { status: "ok"; items: T[]; nextCursor: string | null };
type Refused = { status: "rejected" } | Failure;
export type JournalAnswer = (Paged<JournalEntry> & { totals: LedgerTotals }) | Refused;
export type LedgerAnswer =
  (Paged<LedgerLine> & Pick<Ledger, "opening" | "closing" | "totals">) | Refused;

const refused = (code: number): Refused =>
  code === 400 ? { status: "rejected" } : { status: failureOf(code) };

/** GET /v1/accounting-journal. */
export async function fetchJournal(
  client: ApiClient,
  query: JournalQuery,
  cursor?: string,
): Promise<JournalAnswer> {
  try {
    const { data, response } = await client.GET("/v1/accounting-journal", {
      params: { query: cursor ? { ...query, cursor } : query },
    });
    if (!response.ok || !data) return refused(response.status);
    return { status: "ok", items: data.items, nextCursor: data.next_cursor, totals: data.totals };
  } catch {
    return { status: "unavailable" };
  }
}

/** GET /v1/accounting-ledger. */
export async function fetchLedger(
  client: ApiClient,
  query: LedgerQuery,
  cursor?: string,
): Promise<LedgerAnswer> {
  try {
    const { data, response } = await client.GET("/v1/accounting-ledger", {
      params: { query: cursor ? { ...query, cursor } : query },
    });
    if (!response.ok || !data) return refused(response.status);
    const { items, next_cursor, opening, closing, totals } = data;
    return { status: "ok", items, nextCursor: next_cursor, opening, closing, totals };
  } catch {
    return { status: "unavailable" };
  }
}

export type BalanceAnswer = { status: "ok"; balance: TrialBalance } | Refused;

/** GET /v1/accounting-balance. */
export async function fetchBalance(client: ApiClient, query: BalanceQuery): Promise<BalanceAnswer> {
  try {
    const { data, response } = await client.GET("/v1/accounting-balance", { params: { query } });
    if (!response.ok || !data) return refused(response.status);
    return { status: "ok", balance: data };
  } catch {
    return { status: "unavailable" };
  }
}

/**
 * The parts of the label of an entry. The sentence of each kind is one catalog line that leaves out what is null. `linked` is the part that
 * names the invoice: the invoice's own number, else the document the record is about.
 */
export function sourceLabel(source: AccountingSource) {
  const { kind, party, invoice_id } = source;
  const own = kind === "invoice";
  const reference = own ? (source.reference ?? source.document_number) : source.reference;
  // Collected cash, counts and payouts are about no document, and the invoice's own is its reference.
  const document = own ? null : source.document_number;
  const part = own ? "reference" : "document";
  const linked = invoice_id && (own ? reference : document) ? part : null;
  return { kind, reference, document, party, linked, invoiceId: invoice_id };
}
