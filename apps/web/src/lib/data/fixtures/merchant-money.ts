import type {
  CodPayoutDetail,
  CodPayoutPage,
  CreditBalance,
  MerchantDashboard,
  ReturnsAnalysis,
  Statement,
} from "../merchant-money";

/**
 * Fake figures for the mock of the merchant space (MER7). Only the validated fixture merchant has
 * any; every other company is new. Example amounts, fake names, never computed by a price rule.
 */
const MERCHANT = "acc-merchant-validated";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DAILY = [37, 40, 34, 44, 39, 28, 18, 41, 43, 37, 58, 45, 38, 21];

/** The Tunis calendar day `offset` days from `at` (Tunisia is UTC+1 all year). */
const tunisDay = (at: number, offset = 0) =>
  new Date(at + 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);

export function mockDashboard(accountId: string, at: number): MerchantDashboard {
  const rich = accountId === MERCHANT;
  const weekday = new Date(`${tunisDay(at)}T12:00:00Z`).getUTCDay();
  return {
    generated_at: new Date(at).toISOString(),
    parcels: rich
      ? { in_progress: 42, to_collect_today: 12, delivery_failed: 6 }
      : { in_progress: 0, to_collect_today: 0, delivery_failed: 0 },
    deliveries_by_day: DAILY.map((delivered, i) => ({
      date: tunisDay(at, i - 13),
      delivered: rich ? delivered : 0,
    })),
    results_30d: rich ? { delivered: 440, returned: 60 } : { delivered: 0, returned: 0 },
    return_reasons: rich
      ? [
          { reason_code: "recipientAbsent", count: 25 },
          { reason_code: "recipientRefused", count: 20 },
          { reason_code: "addressIncorrect", count: 15 },
        ]
      : [],
    cod: {
      next_payout_on: tunisDay(at, (9 - weekday) % 7),
      to_prepare_millimes: rich ? 913_500 : 0,
      to_transfer_millimes: rich ? 238_500 : 0,
      with_drivers_millimes: rich ? 75_000 : 0,
      collected_week_millimes: rich ? 1_248_000 : 0,
    },
  };
}

/** PRO-09: the same example figures for any period; they agree with the dashboard's 30 days. */
export function mockReturnsAnalysis(
  accountId: string,
  period: { from: string; to: string },
  at: number,
): ReturnsAnalysis {
  const rich = accountId === MERCHANT;
  const dashboard = mockDashboard(accountId, at);
  const city = (
    n: number,
    name: string,
    name_ar: string,
    delivered: number,
    returned: number,
    main_reason: "recipientAbsent" | "recipientRefused" | "addressIncorrect",
  ) => ({ zone_id: id(900 + n), name, name_ar, name_en: name, delivered, returned, main_reason });
  return {
    ...period,
    generated_at: dashboard.generated_at,
    total: dashboard.results_30d,
    reasons: dashboard.return_reasons,
    without_reason: 0,
    cities: {
      rows: rich
        ? [
            city(1, "La Marsa", "المرسى", 190, 28, "recipientAbsent"),
            city(2, "Sfax Ville", "صفاقس المدينة", 150, 20, "recipientRefused"),
            city(3, "Sousse Ville", "سوسة المدينة", 100, 12, "addressIncorrect"),
          ]
        : [],
      others: { count: 0, returned: 0 },
    },
    products: {
      rows: rich
        ? [
            { content: "Robe d'été", delivered: 180, returned: 32, main_reason: "recipientAbsent" },
            {
              content: "Chaussures",
              delivered: 170,
              returned: 18,
              main_reason: "recipientRefused",
            },
            { content: null, delivered: 90, returned: 10, main_reason: "addressIncorrect" },
          ]
        : [],
      others: { count: 0, returned: 0 },
    },
  };
}

export function mockBalance(accountId: string): CreditBalance {
  const rich = accountId === MERCHANT;
  return {
    company_id: id(1),
    credit_limit_millimes: rich ? 1_000_000 : null,
    payment_terms_days: rich ? 30 : null,
    outstanding_millimes: rich ? 386_400 : 0,
    open_orders_millimes: rich ? 96_400 : 0,
    unbilled_millimes: rich ? 110_000 : 0,
    invoiced_due_millimes: rich ? 180_000 : 0,
    available_millimes: rich ? 613_600 : null,
    overdue_invoices: 0,
    account_payment: rich ? "allowed" : "contractRequired",
  };
}

const PARCELS = [
  { tracking: "FG-7K4M-2QXP", name: "Amel B.", cod: 48_500, collected: 48_500 },
  { tracking: "FG-3WNA-9TZD", name: "Karim S.", cod: 120_000, collected: 120_000 },
  { tracking: "FG-J8RC-5MEH", name: "Nour H.", cod: 75_000, collected: 70_000 },
];

function payout(n: number, payoutOn: string, status: "prepared" | "transferred"): CodPayoutDetail {
  const from = new Date(Date.parse(`${payoutOn}T12:00:00Z`) - 7 * 86_400_000);
  const day = (offset: number) =>
    new Date(from.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
  const lines = PARCELS.map((parcel, i) => ({
    parcel_id: id(100 * n + i),
    barcode: `${parcel.tracking}-1`,
    tracking_number: parcel.tracking,
    recipient_name: parcel.name,
    delivered_at: `${day(i + 1)}T10:30:00Z`,
    cod_millimes: parcel.cod,
    collected_millimes: parcel.collected,
    fee_millimes: 0,
  }));
  const collected = lines.reduce((sum, line) => sum + line.collected_millimes, 0);
  return {
    id: id(n),
    company_id: id(1),
    company_name: "Boutique Exemple",
    payout_on: payoutOn,
    period_from: day(0),
    period_to: day(6),
    status,
    parcel_count: lines.length,
    collected_millimes: collected,
    fees_millimes: 0,
    deducted_millimes: 0,
    net_millimes: collected,
    prepared_at: `${payoutOn}T08:00:00Z`,
    transferred_on: status === "transferred" ? payoutOn : null,
    transfer_reference: status === "transferred" ? "VIR-EXEMPLE-1" : null,
    lines,
    deductions: [],
  };
}

const PAYOUTS = [payout(12, "2026-11-10", "prepared"), payout(11, "2026-11-03", "transferred")];

export function mockPayouts(accountId: string): CodPayoutPage {
  return {
    items:
      accountId === MERCHANT
        ? PAYOUTS.map(({ lines: _lines, deductions: _deductions, ...summary }) => summary)
        : [],
    next_cursor: null,
  };
}

export function mockPayout(accountId: string, payoutId: string): CodPayoutDetail | null {
  return accountId === MERCHANT ? (PAYOUTS.find((p) => p.id === payoutId) ?? null) : null;
}

export function mockStatements(accountId: string): Statement[] {
  if (accountId !== MERCHANT) return [];
  return [
    { n: 2, period: "2026-10", total: 180_000, due: 180_000, status: "unpaid" as const },
    { n: 1, period: "2026-09", total: 214_500, due: 0, status: "paid" as const },
  ].map(({ n, period, total, due, status }) => {
    const month = Number(period.slice(5));
    const issued = `2026-${String(month + 1).padStart(2, "0")}-01`;
    return {
      id: id(900 + n),
      number: `FAC-2026-${String(n).padStart(7, "0")}`,
      issued_at: `${issued}T08:00:00Z`,
      customer_id: id(1),
      net_millimes: total,
      vat_millimes: null,
      stamp_millimes: null,
      total_millimes: total,
      due_millimes: due,
      status,
      period,
      due_on: `2026-${String(month + 1).padStart(2, "0")}-30`,
    };
  });
}
