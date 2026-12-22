import type { components } from "@fastgo/contract";
import {
  mockBalance,
  mockDashboard,
  mockPayout,
  mockPayouts,
  mockStatements,
} from "./fixtures/merchant-money";
import type { MerchantMoneyPort } from "./ports";

/**
 * The money and figures of the merchant space (MER7, P01, P04, P05, PRO-05). The shapes are the
 * contract's: codes, YYYY-MM-DD dates, millimes. Never display text.
 */
type Schemas = components["schemas"];
export type MerchantDashboard = Schemas["MerchantDashboard"];
export type CreditBalance = Schemas["CreditBalance"];
export type CodPayoutSummary = Schemas["CodPayoutSummary"];
export type CodPayoutDetail = Schemas["CodPayoutDetail"];
export type CodPayoutPage = Schemas["CodPayoutList"];
export type InvoiceSummary = Schemas["InvoiceSummary"];
/** A monthly statement: an invoice that bills a month (FIN-02). */
export type Statement = InvoiceSummary & { period: string };

export const isStatement = (invoice: InvoiceSummary): invoice is Statement =>
  typeof invoice.period === "string";

/** The mock: fake figures of the validated fixture merchant. No file exists, so no PDF link. */
export function createMockMoney(now: () => number = Date.now): MerchantMoneyPort {
  return {
    kind: "mock",
    dashboard: async (session) => mockDashboard(session.accountId, now()),
    creditBalance: async (session) => mockBalance(session.accountId),
    payouts: async (session) => mockPayouts(session.accountId),
    payout: async (session, id) => mockPayout(session.accountId, id),
    statements: async (session) => mockStatements(session.accountId),
    payoutPdfHref: () => null,
    invoicePdfHref: () => null,
  };
}
