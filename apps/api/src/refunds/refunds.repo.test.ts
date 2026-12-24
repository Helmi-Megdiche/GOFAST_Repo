import { describe, expect, it } from "vitest";
import { refundErrorOf } from "./refunds.repo.ts";

describe("INV4 R608: what create_refund raises, as the API's errors", () => {
  it("R608 GH-358 only the hint `invalid` is an invalid amount; another or missing 22023 hint is not mapped (500)", () => {
    expect(refundErrorOf({ code: "22023", hint: "invalid" })?.fields).toEqual([
      { name: "amount_millimes", reason: "invalid" },
    ]);
    expect(refundErrorOf({ code: "22023", hint: "somethingNew" })).toBeUndefined();
    expect(refundErrorOf({ code: "22023" })).toBeUndefined();
  });

  it("GES-05 a day in a closed month is 422 on refunded_on", () => {
    expect(refundErrorOf({ code: "22023", hint: "monthClosed" })).toMatchObject({
      code: "RULE_REFUSED",
      fields: [{ name: "refunded_on", reason: "monthClosed" }],
    });
  });
});
