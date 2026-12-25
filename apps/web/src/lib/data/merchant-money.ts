import type { components } from "@fastgo/contract";
import { requireMoneyReader } from "./company-money";
import {
  mockBalance,
  mockDashboard,
  mockPayout,
  mockPayouts,
  mockReturnsAnalysis,
  mockStatements,
} from "./fixtures/merchant-money";
import type { MerchantMoneyPort } from "./ports";

/**
 * The money and figures of the merchant space (MER7, P01, P04, P05, PRO-05). The shapes are the
 * contract's: codes, YYYY-MM-DD dates, millimes. Never display text.
 */
type Schemas = components["schemas"];
export type MerchantDashboard = Schemas["MerchantDashboard"];
export type ReturnsAnalysis = Schemas["ReturnsAnalysis"];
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
    dashboard: async (session) => {
      const figures = mockDashboard(session.accountId, now());
      return session.role === "admin" ? figures : { ...figures, cod: null };
    },
    returnsAnalysis: async (session, period) =>
      mockReturnsAnalysis(session.accountId, period, now()),
    creditBalance: async (session) => {
      requireMoneyReader(session);
      return mockBalance(session.accountId);
    },
    payouts: async (session) => {
      requireMoneyReader(session);
      return mockPayouts(session.accountId);
    },
    payout: async (session, id) => {
      requireMoneyReader(session);
      return mockPayout(session.accountId, id);
    },
    statements: async (session) => {
      requireMoneyReader(session);
      return mockStatements(session.accountId);
    },
    payoutPdfHref: () => null,
    invoicePdfHref: () => null,
  };
}
