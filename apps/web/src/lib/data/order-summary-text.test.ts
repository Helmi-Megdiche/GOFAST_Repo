import { createTranslator } from "next-intl";
import { describe, expect, it } from "vitest";
import ar from "@fastgo/i18n/messages/ar.json";
import en from "@fastgo/i18n/messages/en.json";
import fr from "@fastgo/i18n/messages/fr.json";

const say = (locale: "fr" | "en" | "ar", messages: object, fragile: string) =>
  createTranslator({ locale, messages, namespace: "orders.detail" } as never)(
    "summary" as never,
    {
      service: "Standard",
      count: 1,
      fragile,
    } as never,
  );

describe("C03 summary line (S5)", () => {
  it("names a fragile order in fr, en and ar, and nothing otherwise", () => {
    expect(say("fr", fr, "yes")).toBe("Standard, 1 colis, fragile");
    expect(say("en", en, "yes")).toBe("Standard, 1 parcel, fragile");
    expect(say("ar", ar, "yes")).toContain("هش");
    for (const [l, m] of [
      ["fr", fr],
      ["en", en],
      ["ar", ar],
    ] as const)
      expect(say(l, m, "no")).not.toMatch(/fragile|هش/);
  });
});
