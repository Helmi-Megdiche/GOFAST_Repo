import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";
import { messages, type Locale } from "@fastgo/i18n";
import { MOCK_TERMS } from "@/lib/data/mock-rules";
import type { PublicCatalog } from "@/lib/data/public-catalog";
import { PriceTables } from "./price-tables";

vi.mock("@/i18n/navigation", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#x">{children}</a>,
}));

const catalog = (set: boolean): PublicCatalog["catalog"] => ({
  offers: (["express", "standard", "scheduled"] as const).map((code, i) => ({
    code,
    listed: true,
    fromPriceMillimes: null,
    cutoffTime: set ? ["14:00", "11:30", "18:00"][i]! : null,
  })),
  parcelTypes: [
    { code: "document", maxWeightG: null, maxSideCm: null },
    { code: "small", maxWeightG: set ? 5_000 : null, maxSideCm: set ? 40 : null },
    { code: "medium", maxWeightG: set ? 12_500 : null, maxSideCm: null },
    { code: "large", maxWeightG: null, maxSideCm: set ? 120 : null },
  ],
  forbiddenObjects: set ? { fr: "Armes.\nDrogues.", ar: "الأسلحة.", en: "Weapons." } : null,
  extras: [],
});

/** The text of the page, tags dropped and every kind of space made plain. */
const text = (locale: Locale, set: boolean) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="Africa/Tunis">
      <PriceTables catalog={catalog(set)} terms={MOCK_TERMS} unavailable={false} />
    </NextIntlClientProvider>,
  )
    .replace(/<[^>]+>/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/[\s\u00a0\u202f]+/g, " ");

const SET: Record<Locale, string[]> = {
  fr: [
    "14 h 00",
    "11 h 30",
    "La veille à 18 h 00",
    "Jusqu'à 5 kg, 40 cm par côté",
    "Jusqu'à 12,5 kg",
    "120 cm par côté au plus",
    "Objets interdits :Armes. Drogues.Le client",
  ],
  en: [
    "14:00",
    "11:30",
    "The day before at 18:00",
    "Up to 5 kg, 40 cm per side",
    "Up to 12.5 kg",
    "At most 120 cm per side",
    "Prohibited items:Weapons.The customer",
  ],
  ar: [
    "14:00",
    "11:30",
    "في اليوم السابق على الساعة 18:00",
    "حتى 5 كغ، و40 سم لكل ضلع",
    "حتى 12,5 كغ",
    "120 سم لكل ضلع على الأكثر",
    "الأسلحة.",
  ],
};
const NONE: Record<Locale, string[]> = {
  fr: ["[HEURE]", "[LIMITE]", "[LISTE À VALIDER PAR Apex Delivery]"],
  en: ["[TIME]", "[LIMIT]", "[LIST TO BE VALIDATED BY Apex Delivery]"],
  ar: ["[الساعة]", "[الحد]", "[قائمة يعتمدها Apex Delivery]"],
};

describe.each(["fr", "en", "ar"] as const)("FE-02 FE-03 the catalog values in %s", (locale) => {
  it("shows the cut-off times, the limits and the forbidden objects", () => {
    const shown = text(locale, true);
    for (const part of SET[locale]) expect(shown).toContain(part);
    // The document type has no limit set.
    expect(shown.split(NONE[locale][1]!)).toHaveLength(2);
    expect(shown).not.toContain(NONE[locale][2]!);
  });

  it("keeps the placeholders while nothing is set", () => {
    const shown = text(locale, false);
    for (const part of NONE[locale]) expect(shown).toContain(part);
    expect(shown.split(NONE[locale][0]!)).toHaveLength(4);
    expect(shown.split(NONE[locale][1]!)).toHaveLength(5);
  });
});
