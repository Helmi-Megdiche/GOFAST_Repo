import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import type { ServiceCode } from "@fastgo/domain";
import { messages, type Locale } from "@fastgo/i18n";
import { MOCK_TERMS } from "@/lib/data/mock-rules";
import type { Terms } from "@/lib/data/ports";
import { useOfferDelay } from "./offer-delay";

function Delay({ code, terms }: { code: ServiceCode; terms: Terms | null }) {
  return <>{useOfferDelay()(code, terms)}</>;
}

const shown = (locale: Locale, code: ServiceCode, terms: Terms | null) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="Africa/Tunis">
      <Delay code={code} terms={terms} />
    </NextIntlClientProvider>,
  )
    .replace(/&#x27;/g, "'")
    .replace(/[\s\u00a0\u202f]+/g, " ");

const terms = (hours: number, days: number): Terms => ({
  ...MOCK_TERMS,
  promiseExpressHours: hours,
  promiseStandardDays: days,
});

describe.each(["fr", "en", "ar"] as const)("FE-02 the delay of an offer in %s", (locale) => {
  const offers = messages[locale].offers;

  it("says the hours and the days of the settings", () => {
    const [one, twelve] = [1, 12].map((h) => shown(locale, "express", terms(h, 1)));
    const [sameDay, twoDays] = [1, 2].map((d) => shown(locale, "standard", terms(12, d)));
    expect(twelve).toContain("12");
    expect(one).not.toBe(twelve);
    expect(sameDay).not.toMatch(/\d/);
    expect(twoDays).not.toBe(sameDay);
    if (locale === "fr") {
      expect(one).toBe("Moins de 1 h après l'enlèvement");
      expect(twelve).toBe("Moins de 12 h après l'enlèvement");
      expect(sameDay).toBe("Dans la journée");
      expect(twoDays).toBe("En 2 jours au plus");
    }
  });

  it("gives no number without the settings, and keeps the slot of a scheduled delivery", () => {
    for (const code of ["express", "standard"] as const) {
      expect(shown(locale, code, null)).toBe(offers.delayUnknown);
      expect(offers.delayUnknown).not.toMatch(/\d/);
    }
    expect(shown(locale, "scheduled", null)).toBe(offers.scheduled.delay);
  });
});
