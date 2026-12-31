import { describe, expect, it } from "vitest";
import { shopifyLocale, shopifyShop } from "./request";

describe("PRO-08 what Shopify opens", () => {
  it("takes only a permanent shop address", () => {
    expect(shopifyShop("ma-boutique-2.myshopify.com")).toBe("ma-boutique-2.myshopify.com");
    for (const bad of [
      null,
      "",
      "-a.myshopify.com",
      "A.myshopify.com",
      "a.myshopify.com.evil.tn",
      "evil.tn/a.myshopify.com",
      "a.myshopify.com https://evil.tn",
      "a.myshopify.com;x",
      "a.myshopify.com\n",
      `${"a".repeat(62)}.myshopify.com`,
    ]) {
      expect(shopifyShop(bad), String(bad)).toBeNull();
    }
  });

  it("reads the language of the admin, French by default", () => {
    expect(shopifyLocale("ar")).toBe("ar");
    expect(shopifyLocale("ar-TN")).toBe("ar");
    expect(shopifyLocale("en-GB")).toBe("en");
    for (const other of [null, "", "fr-FR", "de"]) expect(shopifyLocale(other)).toBe("fr");
  });
});
