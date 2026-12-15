import { describe, expect, it } from "vitest";
import { CASH_PAYMENT_MODES, cashOrderBlocked, type PaymentCode } from "./payment";

// GH-182 R605: a private customer who owes a return fee cannot order again in cash until it is settled.
describe("cashOrderBlocked (R605)", () => {
  it("the cash modes are the two the sender or the recipient pays in cash, not the account", () => {
    expect([...CASH_PAYMENT_MODES]).toEqual(["cashPickup", "cashDelivery"]);
  });

  it.each([
    ["cashPickup", 1, true],
    ["cashDelivery", 5000, true],
    ["cashPickup", 0, false],
    ["cashDelivery", 0, false],
    ["account", 5000, false],
    ["account", 0, false],
  ] as const)("%s with a balance of %i millimes: blocked = %s", (mode, balance, blocked) => {
    expect(cashOrderBlocked(mode as PaymentCode, balance)).toBe(blocked);
  });

  it("refuses a balance that is not a whole number of millimes, or below 0 (a bug, never a silent pass)", () => {
    for (const bad of [-1, 0.5, Number.NaN])
      expect(() => cashOrderBlocked("cashPickup", bad)).toThrow(/balance/);
  });
});
