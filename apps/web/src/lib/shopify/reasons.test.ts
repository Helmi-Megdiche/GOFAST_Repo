import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { locales, messages } from "@fastgo/i18n";
import { reasonKey } from "./reasons";

const contract = readFileSync(
  path.resolve(import.meta.dirname, "../../../../../packages/contract/schemas/shopify.yaml"),
  "utf8",
);
/** The names the contract lists for `ShopifyOrder.reason`. */
const listed = contract.slice(contract.indexOf("Ours:"), contract.indexOf("Else the refusal"));
const OURS = [...listed.matchAll(/`([A-Za-z]+)`/g)].map((m) => m[1]!);
/** The refusals of `createPartnerOrder` that have their own words, as in the WooCommerce extension. */
const REFUSALS = [
  "recipient.city:outOfZone",
  "pickup.city:outOfZone",
  "account:phoneNotVerified",
  "account:accountSuspended",
  "account:contractRequired",
  "payment_mode:contractRequired",
  "parcels:contractRequired",
  "payment_mode:invoiceOverdue",
  "payment_mode:creditLimitExceeded",
  "pickup.start_at:slotInvalid",
  "parcels.0.weight_g:tooHeavy",
  "parcels:codAboveCeiling",
];

describe("PRO-08 reasons of an order", () => {
  it("has words in the three languages for every reason", () => {
    expect(OURS.length).toBeGreaterThan(15);
    for (const reason of [...OURS, ...REFUSALS]) {
      const key = reasonKey(reason);
      expect(key, reason).not.toBe("other");
      for (const locale of locales) {
        const texts: Record<string, string> = messages[locale].shopifyApp.reason;
        expect(texts[key], `${locale} ${reason}`).toBeTruthy();
      }
    }
  });

  it("falls back to a general sentence, never the code", () => {
    for (const reason of ["x.y:z", "HTTP 500", "toString", "__proto__"]) {
      expect(reasonKey(reason)).toBe("other");
    }
    for (const locale of locales) {
      expect(messages[locale].shopifyApp.reason.other).not.toContain("{");
    }
  });
});
