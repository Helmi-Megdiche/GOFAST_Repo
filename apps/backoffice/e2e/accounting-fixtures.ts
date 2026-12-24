import type { components } from "@fastgo/contract";

// GES-05: answers typed on the contract, amounts balanced. Fake names only.

type Entry = components["schemas"]["JournalEntry"];
type Line = components["schemas"]["JournalLine"];
type Ledger = components["schemas"]["AccountingLedger"];
type Journal = components["schemas"]["AccountingJournal"];
type Source = components["schemas"]["AccountingSource"];

export const INVOICE_ID = "a1000000-0000-4000-8000-000000000012";

const source = (over: Partial<Source> & Pick<Source, "kind">): Source => ({
  reference: null,
  document_number: null,
  party: null,
  invoice_id: null,
  ...over,
});
const line = (
  account: Line["account"],
  account_code: string | null,
  debit_millimes: number,
  credit_millimes = 0,
): Line => ({ account, account_code, debit_millimes, credit_millimes });

export const SALE: Entry = {
  id: "invoice:12",
  day: "2026-11-01",
  journal: "sales",
  source: source({
    kind: "invoice",
    reference: "FAC-2026-0000012",
    document_number: "FAC-2026-0000012",
    party: "Maison Rim",
    invoice_id: INVOICE_ID,
  }),
  lines: [
    line("customers", "411", 1_638_000),
    line("revenue", "706", 0, 1_375_630),
    line("vat", "4366", 0, 261_370),
    line("stamp", "4367", 0, 1_000),
  ],
};
export const PAYMENT: Entry = {
  id: "payment:88",
  day: "2026-11-02",
  journal: "bank",
  source: source({
    kind: "payment",
    reference: "VIR-88",
    document_number: "FAC-2026-0000012",
    party: "Maison Rim",
    invoice_id: INVOICE_ID,
  }),
  lines: [line("bank", "532", 400_000), line("customers", "411", 0, 400_000)],
};
export const CASH: Entry = {
  id: "freightCollected:7",
  day: "2026-11-02",
  journal: "cash",
  source: source({ kind: "freightCollected", reference: "FG-7K3M9Q" }),
  lines: [line("driverCash", null, 8_500), line("cashToAllocate", null, 0, 8_500)],
};
/** Newest day first, as the API sends them. */
export const ENTRIES: Entry[] = [PAYMENT, CASH, SALE];

/** The other kinds, for the second page. */
export const OLDER: Entry[] = (
  [
    ["creditNote", "AV-2026-0000001", "FAC-2026-0000012", "Maison Rim"],
    ["paymentCancel", "VIR-12", "FAC-2026-0000012", "Maison Rim"],
    ["refund", "RB-4", "AV-2026-0000001", "Maison Rim"],
    ["codCollected", "FG-2P8X4T", null, null],
    ["cashCount", "RC-000031", null, null],
    ["codPayout", "VIR-90", null, "Atelier Nour"],
  ] as const
).map(([kind, reference, document_number, party]) => ({
  id: `${kind}:1`,
  day: "2026-11-01",
  journal: kind === "codPayout" || kind === "refund" ? "bank" : "misc",
  source: source({ kind, reference, document_number, party }),
  lines: [line("cashGap", null, 2_000), line("cashDesk", null, 0, 2_000)],
}));

export const JOURNAL: Journal = {
  items: ENTRIES,
  totals: { debit_millimes: 2_046_500, credit_millimes: 2_046_500 },
  next_cursor: null,
};

export const LEDGER: Ledger = {
  account: "customers",
  account_code: "411",
  opening: { amount_millimes: 50_000, side: "debit" },
  totals: { debit_millimes: 1_638_000, credit_millimes: 1_700_000 },
  closing: { amount_millimes: 12_000, side: "credit" },
  items: [
    {
      entry_id: SALE.id,
      day: SALE.day,
      journal: SALE.journal,
      source: SALE.source,
      debit_millimes: 1_638_000,
      credit_millimes: 0,
      balance: { amount_millimes: 1_688_000, side: "debit" },
    },
    {
      entry_id: PAYMENT.id,
      day: PAYMENT.day,
      journal: PAYMENT.journal,
      source: PAYMENT.source,
      debit_millimes: 0,
      credit_millimes: 1_700_000,
      balance: { amount_millimes: 12_000, side: "credit" },
    },
  ],
  next_cursor: null,
};

// XA10: the trial balance and the month closing. The clock of the specs is in November 2026.

type Balance = components["schemas"]["AccountingBalance"];
type BalanceLine = components["schemas"]["AccountingBalanceLine"];
type Months = components["schemas"]["AccountingMonths"];
type Closing = components["schemas"]["AccountingClosing"];
type Checks = components["schemas"]["AccountingMonthChecks"];
type Account = BalanceLine["account"];

/** A debit balance is positive, a credit one negative. */
const standing = (net: number): BalanceLine["opening"] => ({
  amount_millimes: Math.abs(net),
  side: net === 0 ? null : net > 0 ? "debit" : "credit",
});
const ROWS: [Account, string | null, number, number, number][] = [
  ["customers", "411", 12_450_000, 1_638_000, 400_000],
  ["bank", "532", 8_200_500, 400_000, 1_150_000],
  ["revenue", "706", -15_300_000, 0, 1_375_630],
  ["vat", "4366", -2_907_000, 0, 261_370],
  ["stamp", "4367", -24_000, 0, 1_000],
  ["cashDesk", null, 640_000, 312_500, 200_000],
  ["driverCash", null, 215_000, 148_500, 312_500],
  ["cashToAllocate", null, -93_000, 93_000, 148_500],
  ["merchantCod", null, -3_181_500, 1_257_000, 0],
  ["cashGap", null, 0, 0, 0],
];
const sides = (nets: number[]) => ({
  debit_millimes: nets.filter((n) => n > 0).reduce((a, b) => a + b, 0),
  credit_millimes: -nets.filter((n) => n < 0).reduce((a, b) => a + b, 0),
});
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

export const BALANCE: Balance = {
  items: ROWS.map(([account, account_code, opening, debit, credit]) => ({
    account,
    account_code,
    opening: standing(opening),
    debit_millimes: debit,
    credit_millimes: credit,
    closing: standing(opening + debit - credit),
  })),
  opening: sides(ROWS.map((r) => r[2])),
  movements: {
    debit_millimes: sum(ROWS.map((r) => r[3])),
    credit_millimes: sum(ROWS.map((r) => r[4])),
  },
  closing: sides(ROWS.map((r) => r[2] + r[3] - r[4])),
};

export const CLEAN: Checks = {
  open_cash_sessions: 0,
  undecided_counts: 0,
  ttn_pending: 0,
  expenses_without_receipt: 0,
};
const party = (name: string) => ({ id: "b1000000-0000-4000-8000-000000000001", name });

export const closing = (month: string, over: Partial<Closing> = {}): Closing => ({
  month,
  closed_by: party("Sami K."),
  closed_at: "2026-11-05T09:30:00Z",
  checks: CLEAN,
  reopened: null,
  ...over,
});

/** October is over and next to close; August and September are closed. */
export const MONTHS: Months = {
  closed_through: "2026-09-30",
  next: { month: "2026-10", ended: true, checks: { ...CLEAN, ttn_pending: 2 } },
  closings: [
    closing("2026-09", { closed_at: "2026-10-06T08:15:00Z" }),
    closing("2026-08", { closed_at: "2026-09-04T10:00:00Z" }),
  ],
};

/** October was reopened, then nothing since: September is the newest month still closed. */
export const REOPENED_MONTHS: Months = {
  ...MONTHS,
  closings: [
    closing("2026-10", {
      reopened: {
        by: party("Leila M."),
        at: "2026-11-09T14:05:00Z",
        reason: "Avoir oublié sur la facture de Maison Rim.",
      },
    }),
    ...MONTHS.closings,
  ],
};
