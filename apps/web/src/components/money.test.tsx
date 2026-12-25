import { renderToStaticMarkup } from "react-dom/server";
import type { Locale } from "@fastgo/i18n";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import { Money } from "./money";

const shown = (locale: Locale, breakable?: boolean) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={{}} timeZone="Africa/Tunis">
      <Money millimes={1_120_500_000} breakable={breakable} />
    </NextIntlClientProvider>,
  ).replace(/<[^>]+>/g, "");

describe("Money", () => {
  it.each(["fr", "ar", "en"] as const)(
    "GH-611 only a breakable amount may break, before TND (%s)",
    (locale) => {
      expect(shown(locale)).not.toContain(" ");
      expect(shown(locale, true).split(" ")).toEqual([expect.stringMatching(/\d$/), "TND"]);
    },
  );
});
