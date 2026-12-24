import type { components } from "@fastgo/contract";
import {
  LEDGER_ACCOUNT_CODES,
  LEDGER_ACCOUNTS,
  ledgerBalance,
  type LedgerAccount,
} from "@fastgo/domain";
import type { Actor } from "../http/session.ts";
import { checkPeriod } from "./period.ts";

// XA10 (GES-05, DR02): the trial balance and the month closing of A24. The definers of 0142 hold the rules; this gives the contract's shape.

type Schemas = components["schemas"];
export type BalanceOut = Schemas["AccountingBalance"];
export type MonthsOut = Schemas["AccountingMonths"];
export type ClosingOut = Schemas["AccountingClosing"];

/** The closings shown (the contract's `maxItems`). */
const CLOSINGS_SHOWN = 24;

/** `opening` is debits less credits. */
export type BalanceRow = {
  account: LedgerAccount;
  opening: number;
  debit_millimes: number;
  credit_millimes: number;
};

export interface MonthsPort {
  balance(actor: Actor, from: string, to: string): Promise<BalanceRow[]>;
  months(actor: Actor, at: Date, limit: number): Promise<MonthsOut>;
  /** `month` is its first day. */
  close(
    actor: Actor,
    at: Date,
    month: string,
    bankChecked: boolean,
    openCashAccepted: boolean,
  ): Promise<ClosingOut>;
  reopen(actor: Actor, at: Date, month: string, reason: string): Promise<ClosingOut>;
}

/** The balances on each side. */
const sides = (balances: number[]) => ({
  debit_millimes: balances.reduce((n, b) => n + Math.max(b, 0), 0),
  credit_millimes: balances.reduce((n, b) => n + Math.max(-b, 0), 0),
});

export class MonthsService {
  private readonly now: () => Date;

  constructor(private readonly d: { port: MonthsPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  async balance(actor: Actor, from: string, to: string): Promise<BalanceOut> {
    checkPeriod(from, to);
    const read = await this.d.port.balance(actor, from, to);
    const rows = LEDGER_ACCOUNTS.map((account) => {
      const r = read.find((x) => x.account === account);
      const opening = r?.opening ?? 0;
      const debit = r?.debit_millimes ?? 0;
      const credit = r?.credit_millimes ?? 0;
      return { account, opening, debit, credit, closing: opening + debit - credit };
    });
    return {
      items: rows.map((r) => ({
        account: r.account,
        account_code: LEDGER_ACCOUNT_CODES[r.account],
        opening: ledgerBalance(r.opening),
        debit_millimes: r.debit,
        credit_millimes: r.credit,
        closing: ledgerBalance(r.closing),
      })),
      opening: sides(rows.map((r) => r.opening)),
      movements: {
        debit_millimes: rows.reduce((n, r) => n + r.debit, 0),
        credit_millimes: rows.reduce((n, r) => n + r.credit, 0),
      },
      closing: sides(rows.map((r) => r.closing)),
    };
  }

  months(actor: Actor): Promise<MonthsOut> {
    return this.d.port.months(actor, this.now(), CLOSINGS_SHOWN);
  }

  close(actor: Actor, month: string, body: Schemas["AccountingMonthClose"]): Promise<ClosingOut> {
    return this.d.port.close(
      actor,
      this.now(),
      `${month}-01`,
      body.bank_checked,
      body.open_cash_accepted ?? false,
    );
  }

  reopen(actor: Actor, month: string, reason: string): Promise<ClosingOut> {
    return this.d.port.reopen(actor, this.now(), `${month}-01`, reason);
  }
}
