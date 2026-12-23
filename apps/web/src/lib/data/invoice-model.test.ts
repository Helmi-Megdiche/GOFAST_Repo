import { describe, expect, it } from "vitest";
import { invoiceLineLabelKey } from "./invoice-model";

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
