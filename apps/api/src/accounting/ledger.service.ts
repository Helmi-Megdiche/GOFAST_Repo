import type { components } from "@fastgo/contract";
import {
  LEDGER_ACCOUNT_CODES,
  ledgerBalance,
  type LedgerAccount,
  type LedgerJournal,
} from "@fastgo/domain";
import { UUID_PATTERN } from "../http/cursor.ts";
import { dayNumber } from "../http/day.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { checkPeriod } from "./period.ts";

// XA9 (GES-05, DR02): the accounting journals and the general ledger of A24. The guard has checked the role and the shape of the query; the
// definers of 0137 work the entries out, and this service gives them the contract's shape.

type Schemas = components["schemas"];
export type JournalOut = Schemas["AccountingJournal"];
export type LedgerOut = Schemas["AccountingLedger"];
type Totals = Schemas["LedgerTotals"];
type Source = Schemas["AccountingSource"];

/** The last entry of a page: the order of both reads is (day, seq, entry id). */
export type EntryKey = { day: string; seq: string; entry: string };

type EntryRow = {
  entry_id: string;
  day: string;
  seq: string;
  journal: LedgerJournal;
  source: Source;
};
export type JournalRow = EntryRow & {
  lines: { account: LedgerAccount; debit_millimes: number; credit_millimes: number }[];
};
/** `balance` and the ledger's `opening` are debits less credits: below 0 is a credit balance. */
export type LedgerRow = EntryRow & {
  debit_millimes: number;
  credit_millimes: number;
  balance: number;
};

type PageQuery = { from: string; to: string; after: EntryKey | null; limit: number };
export interface LedgerPort {
  /** `gestion.accounting_journal`: up to `limit + 1` entries, newest first. */
  journal(
    actor: Actor,
    q: PageQuery & { journal: LedgerJournal | null },
  ): Promise<{ totals: Totals; items: JournalRow[] }>;
  /** `gestion.accounting_ledger`: up to `limit + 1` lines of the account, oldest first. */
  ledger(
    actor: Actor,
    q: PageQuery & { account: LedgerAccount },
  ): Promise<{ opening: number; totals: Totals; items: LedgerRow[] }>;
}

type ReadQuery = { from: string; to: string; cursor?: string; limit: number };

const CURSOR = new RegExp(
  `^(\\d{4}-\\d\\d-\\d\\d)\\|(-?\\d{1,18})\\|((?:invoice|creditNote|payment|paymentCancel|refund|freightCollected|codCollected|cashCount|codPayout):${UUID_PATTERN})$`,
);
export const encodeCursor = (k: EntryKey): string =>
  Buffer.from(`${k.day}|${k.seq}|${k.entry}`, "utf8").toString("base64url");
/** Null when this API did not give it. */
export function decodeCursor(cursor: string): EntryKey | null {
  const m = CURSOR.exec(Buffer.from(cursor, "base64url").toString("utf8"));
  if (!m || dayNumber(m[1]!) === null) return null;
  return { day: m[1]!, seq: m[2]!, entry: m[3]! };
}

function pageQuery(q: ReadQuery): PageQuery {
  checkPeriod(q.from, q.to);
  const after = q.cursor === undefined ? null : decodeCursor(q.cursor);
  if (q.cursor !== undefined && !after)
    throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
  return { from: q.from, to: q.to, after, limit: q.limit };
}

/** The port gave one entry above the limit when there are more. */
function page<T extends EntryRow>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return {
    items,
    next_cursor:
      rows.length > limit && last
        ? encodeCursor({ day: last.day, seq: last.seq, entry: last.entry_id })
        : null,
  };
}

export class LedgerService {
  constructor(private readonly d: { port: LedgerPort }) {}

  async journal(actor: Actor, q: ReadQuery & { journal?: LedgerJournal }): Promise<JournalOut> {
    const asked = pageQuery(q);
    const read = await this.d.port.journal(actor, { ...asked, journal: q.journal ?? null });
    const { items, next_cursor } = page(read.items, q.limit);
    return {
      items: items.map((r) => ({
        id: r.entry_id,
        day: r.day,
        journal: r.journal,
        source: r.source,
        lines: r.lines.map((l) => ({
          account: l.account,
          account_code: LEDGER_ACCOUNT_CODES[l.account],
          debit_millimes: l.debit_millimes,
          credit_millimes: l.credit_millimes,
        })),
      })),
      totals: read.totals,
      next_cursor,
    };
  }

  async ledger(actor: Actor, q: ReadQuery & { account: LedgerAccount }): Promise<LedgerOut> {
    const asked = pageQuery(q);
    const read = await this.d.port.ledger(actor, { ...asked, account: q.account });
    const { items, next_cursor } = page(read.items, q.limit);
    const { debit_millimes, credit_millimes } = read.totals;
    return {
      account: q.account,
      account_code: LEDGER_ACCOUNT_CODES[q.account],
      opening: ledgerBalance(read.opening),
      totals: read.totals,
      closing: ledgerBalance(read.opening + debit_millimes - credit_millimes),
      items: items.map((r) => ({
        entry_id: r.entry_id,
        day: r.day,
        journal: r.journal,
        source: r.source,
        debit_millimes: r.debit_millimes,
        credit_millimes: r.credit_millimes,
        balance: ledgerBalance(r.balance),
      })),
      next_cursor,
    };
  }
}
