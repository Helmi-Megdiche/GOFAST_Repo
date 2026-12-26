import { describe, expect, it } from "vitest";
import {
  PAYMENT_METHODS,
  paymentFiltersToSearch,
  paymentQuery,
  parsePaymentFilters,
} from "./payments-filters";

describe("FIN-05 FIN-08: the Mode filter of A21", () => {
  it("keeps codOffset from the address and asks the API for it", () => {
    const filters = parsePaymentFilters(new URLSearchParams("mode=codOffset"));
    expect(filters.method).toBe("codOffset");
    expect(paymentQuery(filters)).toEqual({ method: "codOffset" });
    expect(paymentFiltersToSearch(filters)).toBe("mode=codOffset");
  });

  it("offers the person who enters a payment the three modes they may use", () => {
    expect(PAYMENT_METHODS).toEqual(["cash", "transfer", "check"]);
  });

  it("ignores an unknown mode", () => {
    expect(parsePaymentFilters(new URLSearchParams("mode=card")).method).toBeNull();
  });
});
