import { describe, expect, it, vi } from "vitest";
import { balanceOf, type CreditFacts, CreditService } from "./credit.service.ts";

const facts = (over: Partial<CreditFacts> = {}): CreditFacts => ({
  creditLimitMillimes: 1000,
  paymentTermsDays: 30,
  openOrdersMillimes: 100,
  unbilledMillimes: 200,
  invoicedDueMillimes: 300,
  overdueInvoices: 0,
  ...over,
});

describe("T41 R211: the balance derived from its parts", () => {
  it("T41 R211: outstanding is the sum of the three parts and what is left never goes below 0", () => {
    expect(balanceOf("co", facts())).toMatchObject({
      outstanding_millimes: 600,
      available_millimes: 400,
      account_payment: "allowed",
    });
    expect(balanceOf("co", facts({ creditLimitMillimes: 500 }))).toMatchObject({
      available_millimes: 0,
      account_payment: "creditLimitReached",
    });
  });

  it("T41 R211: contractRequired wins over invoiceOverdue, which wins over creditLimitReached", () => {
    const late = { overdueInvoices: 1, creditLimitMillimes: 0 };
    expect(balanceOf("co", facts(late)).account_payment).toBe("invoiceOverdue");
    expect(balanceOf("co", facts({ ...late, creditLimitMillimes: null }))).toMatchObject({
      account_payment: "contractRequired",
      available_millimes: null,
    });
  });

  it("T41 R211: the merchant reads its own company without company_id; staff name one", async () => {
    const port = { facts: vi.fn(async () => facts()) };
    const at = new Date("2026-12-21T10:00:00Z");
    const service = new CreditService({
      port,
      money: { isMoneyAdmin: async () => true },
      now: () => at,
    });
    const merchant = { userId: "u", accountId: "co", role: "merchant" as const };
    const ops = { userId: "o", accountId: "o", role: "operations" as const };
    await service.get(merchant);
    expect(port.facts).toHaveBeenLastCalledWith(merchant, "co", at);
    await service.get(ops, "other");
    expect(port.facts).toHaveBeenLastCalledWith(ops, "other", at);
    await expect(service.get(merchant, "co")).rejects.toMatchObject({
      fields: [{ name: "company_id", reason: "staffOnly" }],
    });
    await expect(service.get(ops)).rejects.toMatchObject({
      fields: [{ name: "company_id", reason: "required" }],
    });
  });
});
