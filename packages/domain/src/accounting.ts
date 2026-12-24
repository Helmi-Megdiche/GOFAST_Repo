// XA9 (GES-05): the accounts and the journals of the general ledger, screen A24.

/**
 * The number of each account, or null while none is agreed. The five numbers are those of the mockup A24, which also says "Plan comptable à
 * valider avec l'expert-comptable": they are PROVISIONAL, and the other accounts wait for that chart (never invent a number here).
 */
export const LEDGER_ACCOUNT_CODES = {
  customers: "411",
  bank: "532",
  revenue: "706",
  vat: "4366",
  stamp: "4367",
  cashDesk: null,
  driverCash: null,
  cashToAllocate: null,
  merchantCod: null,
  cashGap: null,
} as const satisfies Record<string, string | null>;

export type LedgerAccount = keyof typeof LEDGER_ACCOUNT_CODES;
export const LEDGER_ACCOUNTS = Object.keys(LEDGER_ACCOUNT_CODES) as LedgerAccount[];

export const LEDGER_JOURNALS = ["sales", "bank", "cash", "misc"] as const;
export type LedgerJournal = (typeof LEDGER_JOURNALS)[number];

export type LedgerBalance = { amount_millimes: number; side: "debit" | "credit" | null };

/** A balance from debits less credits: the amount is never negative, the side says which way it goes. */
export function ledgerBalance(debitLessCredit: number): LedgerBalance {
  if (debitLessCredit === 0) return { amount_millimes: 0, side: null };
  return debitLessCredit > 0
    ? { amount_millimes: debitLessCredit, side: "debit" }
    : { amount_millimes: -debitLessCredit, side: "credit" };
}
