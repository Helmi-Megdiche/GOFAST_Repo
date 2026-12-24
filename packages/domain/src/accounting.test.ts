import { describe, expect, it } from "vitest";
import { LEDGER_ACCOUNT_CODES, ledgerBalance } from "./accounting";

describe("GES-05 general ledger", () => {
  it("gives a balance as an amount and a side", () => {
    expect(ledgerBalance(1500)).toEqual({ amount_millimes: 1500, side: "debit" });
    expect(ledgerBalance(-1500)).toEqual({ amount_millimes: 1500, side: "credit" });
    expect(ledgerBalance(0)).toEqual({ amount_millimes: 0, side: null });
  });

  it("numbers only the accounts of the mockup A24", () => {
    const numbered = Object.entries(LEDGER_ACCOUNT_CODES).filter(([, code]) => code !== null);
    expect(Object.fromEntries(numbered)).toEqual({
      customers: "411",
      bank: "532",
      revenue: "706",
      vat: "4366",
      stamp: "4367",
    });
  });
});
