import { describe, expect, it } from "vitest";
import { normalizePromoCode, promoDiscount } from "./promo";

// CMD-10, R204 (XA2): the discount of a promo code, on the transport lines only. All amounts are whole millimes.
describe("CMD-10 promoDiscount", () => {
  it("percent: rounded down to the millime", () => {
    // 10 % of 7 999 = 799,9 -> 799
    expect(promoDiscount({ kind: "percent", percent: 10, maxDiscountMillimes: 5000 }, 7999)).toBe(
      799,
    );
  });

  it("percent: never above the ceiling", () => {
    // 50 % of 20 000 = 10 000, ceiling 3 000
    expect(promoDiscount({ kind: "percent", percent: 50, maxDiscountMillimes: 3000 }, 20000)).toBe(
      3000,
    );
  });

  it("percent: 100 % is the whole basis", () => {
    expect(promoDiscount({ kind: "percent", percent: 100, maxDiscountMillimes: 99000 }, 8000)).toBe(
      8000,
    );
  });

  it("amount: never above the basis", () => {
    expect(promoDiscount({ kind: "amount", amountMillimes: 5000 }, 8000)).toBe(5000);
    expect(promoDiscount({ kind: "amount", amountMillimes: 9000 }, 8000)).toBe(8000);
  });

  it("a basis of 0 gives 0", () => {
    expect(promoDiscount({ kind: "amount", amountMillimes: 5000 }, 0)).toBe(0);
    expect(promoDiscount({ kind: "percent", percent: 10, maxDiscountMillimes: 100 }, 0)).toBe(0);
  });
});

describe("CMD-10 normalizePromoCode", () => {
  it("trims, removes spaces and uppercases", () => {
    expect(normalizePromoCode("  bien venue-10 ")).toBe("BIENVENUE-10");
  });

  it("takes 4 to 20 characters", () => {
    expect(normalizePromoCode("abcd")).toBe("ABCD");
    expect(normalizePromoCode("A".repeat(20))).toBe("A".repeat(20));
    expect(normalizePromoCode("abc")).toBeNull();
    expect(normalizePromoCode("A".repeat(21))).toBeNull();
  });

  it("refuses a hyphen first or last and any other character", () => {
    for (const text of ["-ABCD", "ABCD-", "AB_CD", "ÉTÉ2026", "ﬁxe1", "ſoleil", "", "    "])
      expect(normalizePromoCode(text), text).toBeNull();
  });
});
