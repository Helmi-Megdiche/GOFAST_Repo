/** CMD-10, R204 (XA2, provisional): the terms of a promo code. The discount comes off the transport lines only. */
export type PromoTerms =
  | { kind: "percent"; percent: number; maxDiscountMillimes: number }
  | { kind: "amount"; amountMillimes: number };

/**
 * The discount on a basis (base + distance + weight), whole millimes, rounded down and never above the basis. Positive: the
 * price line is its negative.
 */
export function promoDiscount(terms: PromoTerms, basisMillimes: number): number {
  const wanted =
    terms.kind === "percent"
      ? Math.min(Math.floor((basisMillimes * terms.percent) / 100), terms.maxDiscountMillimes)
      : terms.amountMillimes;
  return Math.min(wanted, basisMillimes);
}

/**
 * A code as typed: spaces removed, uppercased, then 4 to 20 characters A-Z, 0-9 and hyphen (never first or last); else null.
 * The characters are checked before the upper case, so no letter turns into an ASCII one (a long s into S).
 */
export function normalizePromoCode(text: string): string | null {
  const compact = text.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{2,18}[A-Za-z0-9]$/.test(compact)) return null;
  return compact.toUpperCase();
}
