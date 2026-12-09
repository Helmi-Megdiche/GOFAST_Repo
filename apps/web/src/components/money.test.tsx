import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider, type AbstractIntlMessages } from "next-intl";
import { describe, expect, it } from "vitest";
import { DateTime } from "./money";

const render = (locale: string, style: "date" | "time" | "dateTime") =>
  renderToStaticMarkup(
    createElement(NextIntlClientProvider, {
      locale,
      messages: {} satisfies AbstractIntlMessages,
      timeZone: "Africa/Tunis",
      children: createElement(DateTime, { value: "2026-11-04T10:00:00Z", style }),
    }),
  );

/** The top-level nodes of a markup string: elements (with their content) and bare text. */
function roots(html: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let last = 0;
  for (const m of html.matchAll(/<(\/?)[a-z0-9]+[^>]*?(\/?)>/gi)) {
    const index = m.index ?? 0;
    if (depth === 0 && index > last && html.slice(last, index).trim())
      out.push(html.slice(last, index));
    if (m[1]) depth -= 1;
    else if (!m[2]) depth += 1;
    if (depth === 0) {
      if (!m[1] && m[2]) out.push(m[0]);
      else if (m[1]) out.push(html.slice(last, index + m[0].length));
      last = index + m[0].length;
    }
  }
  if (html.slice(last).trim()) out.push(html.slice(last));
  return out;
}

describe("DateTime renders one root element (a flex parent never splits it)", () => {
  it.each(["fr", "en", "ar"])("%s dateTime", (locale) => {
    expect(roots(render(locale, "dateTime"))).toHaveLength(1);
  });
  it("ar date and time too", () => {
    expect(roots(render("ar", "date"))).toHaveLength(1);
    expect(roots(render("ar", "time"))).toHaveLength(1);
  });
});
