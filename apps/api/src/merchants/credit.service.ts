import type { components } from "@fastgo/contract";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { requireMoneyReader, type CompanyMoneyPort } from "./company-money.ts";

// MER3 (PRO-05, R211): the outstanding balance of a merchant company. The sums and who may read them are `core.credit_balance` (0074); this file
// derives what the contract adds to them, once, for the read route and the order import. The stop of an order is `core.account_credit_check`.

export type CreditBalanceOut = components["schemas"]["CreditBalance"];

/** The row of `core.credit_balance`. */
export type CreditFacts = {
  creditLimitMillimes: number | null;
  paymentTermsDays: number | null;
  openOrdersMillimes: number;
  unbilledMillimes: number;
  invoicedDueMillimes: number;
  overdueInvoices: number;
};

export interface CreditPort {
  /** Null: an unknown or closed company, or one the actor may not read. */
  facts(actor: Actor, companyId: string, at: Date): Promise<CreditFacts | null>;
}

export function balanceOf(companyId: string, f: CreditFacts): CreditBalanceOut {
  const outstanding = f.openOrdersMillimes + f.unbilledMillimes + f.invoicedDueMillimes;
  const available =
    f.creditLimitMillimes === null ? null : Math.max(f.creditLimitMillimes - outstanding, 0);
  return {
    company_id: companyId,
    credit_limit_millimes: f.creditLimitMillimes,
    payment_terms_days: f.paymentTermsDays,
    outstanding_millimes: outstanding,
    open_orders_millimes: f.openOrdersMillimes,
    unbilled_millimes: f.unbilledMillimes,
    invoiced_due_millimes: f.invoicedDueMillimes,
    available_millimes: available,
    overdue_invoices: f.overdueInvoices,
    account_payment:
      available === null
        ? "contractRequired"
        : f.overdueInvoices > 0
          ? "invoiceOverdue"
          : available === 0
            ? "creditLimitReached"
            : "allowed",
  };
}

export class CreditService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: CreditPort; money: CompanyMoneyPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  async get(actor: Actor, companyId?: string): Promise<CreditBalanceOut> {
    await requireMoneyReader(this.d.money, actor);
    // As for the contracts: `company_id` is a staff filter, a merchant who sends it (even its own company) is refused.
    const merchant = actor.role === "merchant";
    if (merchant && companyId !== undefined)
      throw new ApiError("VALIDATION_FAILED", [{ name: "company_id", reason: "staffOnly" }]);
    const id = merchant ? actor.accountId : companyId;
    if (id === undefined)
      throw new ApiError("VALIDATION_FAILED", [{ name: "company_id", reason: "required" }]);
    const facts = await this.d.port.facts(actor, id, this.now());
    if (!facts) throw new ApiError("NOT_FOUND");
    return balanceOf(id, facts);
  }
}
