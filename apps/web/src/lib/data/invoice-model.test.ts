import { describe, expect, it } from "vitest";
import { invoiceLineLabelKey, transportMillimes } from "./invoice-model";

describe("T43 R505 R601 the label of an invoice line", () => {
  it.each([
    ["freight", "freight"],
    ["returnFee", "returnFee"],
    ["cancelFee", "cancelFee"],
    ["travelFee", "travelFee"],
    ["retryFee", "retryFee"],
  ])("%s is labelled %s", (kind, key) => {
    expect(invoiceLineLabelKey(kind)).toBe(key);
  });

  it("an unknown kind is neither the freight nor the cancellation fee", () => {
    expect(invoiceLineLabelKey("later")).toBe("other");
  });
});

describe("R207 CMD-10 transportMillimes", () => {
  it("is the line before the discount, without the surcharges shown apart", () => {
    const surcharges = [
      { code: "night" as const, millimes: 1000 },
      { code: "rain" as const, millimes: 800 },
    ];
    expect(transportMillimes({ netMillimes: 12000, discountMillimes: 1500, surcharges })).toBe(
      11700,
    );
    expect(transportMillimes({ netMillimes: 12000, discountMillimes: null })).toBe(12000);
  });
});
