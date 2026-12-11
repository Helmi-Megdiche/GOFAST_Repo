import { describe, expect, it } from "vitest";
import { CASH_CEILING_B2B_MILLIMES, CASH_CEILING_B2C_MILLIMES } from "./constants";
import { cashCollectedMillimes, codAmountsOf, codProblem } from "./cod";

const base = {
  codMillimes: [0, 400_000] as number[] | undefined,
  parcelCount: 2,
  merchant: true,
  paymentMode: "account" as const,
  orderTotalMillimes: 22_000,
};

describe("GH-187 COD amount (PRO-04)", () => {
  it("the ceilings are GOFAST's answers of 6 Nov: B2B 1 000 DT, B2C 500 DT", () => {
    expect(CASH_CEILING_B2B_MILLIMES).toBe(1_000_000);
    expect(CASH_CEILING_B2C_MILLIMES).toBe(500_000);
  });

  it("omitted means no COD on any parcel; the amounts are kept in the order of the parcels", () => {
    expect(codAmountsOf(undefined, 3)).toEqual([0, 0, 0]);
    expect(codAmountsOf([0, 5, 7], 3)).toEqual([0, 5, 7]);
  });

  it("a merchant order with COD within the ceiling passes; no COD at all passes for anyone", () => {
    expect(codProblem(base)).toBeNull();
    expect(codProblem({ ...base, codMillimes: undefined, merchant: false })).toBeNull();
    expect(codProblem({ ...base, codMillimes: [0, 0], merchant: false })).toBeNull(); // 0 = no COD
  });

  it("an array whose length is not the number of parcels is `length`, whoever sends it", () => {
    expect(codProblem({ ...base, codMillimes: [400_000] })).toBe("length");
    expect(codProblem({ ...base, codMillimes: [0, 0, 0] })).toBe("length");
    expect(codProblem({ ...base, codMillimes: [], merchant: false })).toBe("length");
  });

  it("an individual with any amount above 0 is refused `codMerchantOnly`", () => {
    expect(codProblem({ ...base, merchant: false, codMillimes: [0, 1] })).toBe("codMerchantOnly");
    expect(codProblem({ ...base, merchant: false, paymentMode: "cashPickup" })).toBe(
      "codMerchantOnly",
    );
  });

  it("non-cash order (account): the COD total alone is checked: exactly the ceiling passes, one millime more is refused", () => {
    expect(codProblem({ ...base, codMillimes: [600_000, 400_000] })).toBeNull();
    expect(codProblem({ ...base, codMillimes: [1_000_000, 0] })).toBeNull(); // Helmi: COD 1 000 DT on a non-cash order passes
    expect(codProblem({ ...base, codMillimes: [600_000, 400_001] })).toBe("codAboveCeiling");
  });

  it("Helmi 11 Dec: a cash order (cashDelivery or cashPickup) also counts its price: COD 1 000 DT with a cash price is refused", () => {
    for (const paymentMode of ["cashDelivery", "cashPickup"] as const) {
      expect(codProblem({ ...base, paymentMode, codMillimes: [1_000_000, 0] }), paymentMode).toBe(
        "codAboveCeiling",
      );
      // exactly the ceiling with the price counted passes, one millime more is refused
      expect(
        codProblem({ ...base, paymentMode, codMillimes: [0, 1_000_000 - 22_000] }),
        paymentMode,
      ).toBeNull();
      expect(
        codProblem({ ...base, paymentMode, codMillimes: [1, 1_000_000 - 22_000] }),
        paymentMode,
      ).toBe("codAboveCeiling");
    }
  });

  it("the cash the driver collects: COD total, plus the price only for a cash payment", () => {
    expect(cashCollectedMillimes([5, 7], "account", 100)).toBe(12);
    expect(cashCollectedMillimes([5, 7], "cashDelivery", 100)).toBe(112);
    expect(cashCollectedMillimes([5, 7], "cashPickup", 100)).toBe(112);
  });

  it("an order with no COD is not checked against the ceiling here (the rule is about COD orders)", () => {
    expect(
      codProblem({
        ...base,
        codMillimes: [0, 0],
        paymentMode: "cashDelivery",
        orderTotalMillimes: 2_000_000,
      }),
    ).toBeNull();
  });

  it("the ceiling is a parameter (settable)", () => {
    expect(codProblem({ ...base, codMillimes: [0, 400_000] }, 399_999)).toBe("codAboveCeiling");
  });
});
