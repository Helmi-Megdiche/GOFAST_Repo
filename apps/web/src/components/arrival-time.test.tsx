import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ar from "@fastgo/i18n/ar";
import en from "@fastgo/i18n/en";
import fr from "@fastgo/i18n/fr";
import { ArrivalTime } from "./arrival-time";

const messages = { fr, en, ar };
const render = (locale: "fr" | "en" | "ar", value: string, from?: string) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="Africa/Tunis">
      <ArrivalTime value={value} from={from} />
    </NextIntlClientProvider>,
  );
const text = (markup: string) =>
  markup
    .replace(/<[^>]*>/g, "")
    .replaceAll("\u00a0", " ")
    .replaceAll("&#x27;", "'");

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

  it.each([
    ["fr", "2026-12-25", "Aujourd'hui, de 16 h 00 à 20 h 00"],
    ["fr", "2026-12-26", "Demain, de 16 h 00 à 20 h 00"],
    ["fr", "2026-12-27", "Le 27 décembre 2026, de 16 h 00 à 20 h 00"],
    ["en", "2026-12-26", "Tomorrow, 16:00 to 20:00"],
    ["ar", "2026-12-26", "غدًا، من 16:00 إلى 20:00"],
  ] as const)("R503 %s a window on %s says its day and both ends", (locale, day, expected) => {
    const markup = render(locale, `${day}T19:00:00Z`, `${day}T15:00:00Z`);
    expect(text(markup)).toBe(expected);
  });
});
