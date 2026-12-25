import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ar from "@fastgo/i18n/messages/ar.json";
import en from "@fastgo/i18n/messages/en.json";
import fr from "@fastgo/i18n/messages/fr.json";
import { ArrivalTime } from "./arrival-time";

const messages = { fr, en, ar };
const render = (locale: "fr" | "en" | "ar", value: string) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="Africa/Tunis">
      <ArrivalTime value={value} />
    </NextIntlClientProvider>,
  );
const text = (markup: string) => markup.replace(/<[^>]*>/g, "").replaceAll("\u00a0", " ");

// 25 December 2026, 10:00 in Tunis.
beforeEach(() => vi.useFakeTimers({ now: Date.parse("2026-12-25T09:00:00Z") }));
afterEach(() => vi.useRealTimers());

describe("GH-617 <ArrivalTime>", () => {
  it.each([
    ["fr", "Avant la fin de la journée", "Avant la fin du 26 décembre 2026"],
    ["en", "By the end of the day", "By the end of 26 December 2026"],
    ["ar", "قبل نهاية اليوم", "قبل نهاية يوم 26"],
  ] as const)("%s says the end of the day in words, smaller", (locale, today, tomorrow) => {
    const now = render(locale, "2026-12-25T23:00:00Z");
    expect(text(now)).toBe(today);
    expect(now).toContain("text-[max(0.6em,1.25rem)]");
    expect(text(render(locale, "2026-12-26T23:00:00Z"))).toContain(tomorrow);
  });

  it("a time today stays as large as its place makes it", () => {
    const markup = render("fr", "2026-12-25T13:20:00Z");
    expect(text(markup)).toBe("14 h 20");
    expect(markup).not.toContain("text-[");
  });

  it("a time another day has its date, smaller", () => {
    const markup = render("fr", "2026-12-27T13:20:00Z");
    expect(text(markup)).toContain("27 décembre 2026");
    expect(text(markup)).toContain("14 h 20");
    expect(markup).toContain("text-[max(0.6em,1.25rem)]");
  });
});
