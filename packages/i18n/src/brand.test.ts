import { describe, expect, it } from "vitest";
import rawAr from "./messages/ar.json" with { type: "json" };
import rawEn from "./messages/en.json" with { type: "json" };
import rawFr from "./messages/fr.json" with { type: "json" };
import { BRAND, brandText, withBrand } from "./brand";
import { messages } from "./index";

const RAW = { fr: rawFr, en: rawEn, ar: rawAr };
const leaves = (value: unknown): string[] =>
  typeof value === "string" ? [value] : Object.values(value as object).flatMap(leaves);

describe("the product's name", () => {
  it.each(["fr", "en", "ar"] as const)("%s: no text writes a name itself, old or new", (locale) => {
    expect(leaves(RAW[locale]).filter((text) => /gofast|fastgo|apex/i.test(text))).toEqual([]);
  });

  it.each(["fr", "en", "ar"] as const)("%s: every mark is replaced", (locale) => {
    expect(leaves(messages[locale]).filter((text) => text.includes("__"))).toEqual([]);
    expect(messages[locale].footer).toBeDefined();
    expect(messages[locale].meta.title).toContain(BRAND.name);
  });

  it("French elides and English says 'an': the name starts with a vowel", () => {
    expect(leaves(messages.fr).filter((text) => /\b(de|que|le|la) Apex/i.test(text))).toEqual([]);
    expect(leaves(messages.en).filter((text) => /\ba Apex/i.test(text))).toEqual([]);
  });

  it("puts the names in, keeps the rest and an unknown mark", () => {
    expect(brandText("__BRAND__, __BRAND_SHORT__, __BRAND_DRIVER__, __BRAND_X__")).toBe(
      `${BRAND.name}, ${BRAND.short}, ${BRAND.driverApp}, __BRAND_X__`,
    );
    expect(withBrand({ a: ["__BRAND__", 1, null], b: "x" })).toEqual({
      a: [BRAND.name, 1, null],
      b: "x",
    });
  });

  it("fits where it is shown: 11 letters or digits for an SMS sender, about 12 under an icon", () => {
    expect(BRAND.smsSender).toMatch(/^[A-Za-z0-9]{1,11}$/);
    expect(BRAND.short.length).toBeLessThanOrEqual(12);
    expect(BRAND.driverApp.length).toBeLessThanOrEqual(12);
  });
});
