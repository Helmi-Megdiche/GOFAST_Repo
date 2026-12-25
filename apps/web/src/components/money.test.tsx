import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import { isElement, parseMarkup } from "@/test/markup";
import { DateTime, Money } from "./money";

const render = (locale: "fr" | "ar" | "en", style: "date" | "time" | "dateTime") =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={{}} timeZone="Africa/Tunis">
      <DateTime value="2026-11-04T10:00:00Z" style={style} />
    </NextIntlClientProvider>,
  );

describe("DateTime renders one root element (a flex parent never splits it)", () => {
  it.each(["fr", "en", "ar"] as const)("%s dateTime", (locale) => {
    const nodes = parseMarkup(render(locale, "dateTime"));
    expect(nodes).toHaveLength(1);
    expect(isElement(nodes[0]!)).toBe(true);
  });
  it.each(["date", "time"] as const)("ar %s", (style) => {
    expect(parseMarkup(render("ar", style))).toHaveLength(1);
  });
});

describe("Money", () => {
  const amount = (locale: "fr" | "ar" | "en", breakable?: boolean) =>
    renderToStaticMarkup(
      <NextIntlClientProvider locale={locale} messages={{}} timeZone="Africa/Tunis">
        <Money millimes={1_120_500_000} breakable={breakable} />
      </NextIntlClientProvider>,
    ).replace(/<[^>]+>/g, "");

  it.each(["fr", "ar", "en"] as const)("GH-611 %s: a breakable amount breaks before TND", (l) => {
    expect(amount(l)).not.toContain(" ");
    expect(amount(l, true).split(" ")).toEqual([expect.stringMatching(/\d$/), "TND"]);
  });
});
