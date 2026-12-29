import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";
import fr from "@fastgo/i18n/fr";
import { OrderChromeProvider, StepActions, StepBody, formClass } from "./step-chrome";

vi.mock("@/i18n/navigation", () => ({ Link: () => null }));

const step = (
  <StepBody heading={<h1>Titre</h1>} price={<aside>Prix</aside>}>
    <StepActions back={() => {}}>Continuer</StepActions>
  </StepBody>
);

const render = (app: boolean) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="fr" messages={fr} timeZone="Africa/Tunis">
      <OrderChromeProvider value={app ? { pickContact: null } : null}>{step}</OrderChromeProvider>
    </NextIntlClientProvider>,
  );

describe("APP-03 step chrome", () => {
  it("APP-03 without a provider the website keeps its heading, Retour and aside; its bar is the phone's (O2)", () => {
    const html = render(false);
    expect(html).toContain("md:grid-cols-[minmax(0,1fr)_320px]");
    expect(html).toContain("<h1>Titre</h1>");
    expect(html).toContain("Retour");
    expect(html).toContain("<aside>Prix</aside>");
    expect(html).toContain('type="submit"');
    // The same button in both widths; the price beside it is for the phone only.
    expect(html.match(/type="submit"/g)).toHaveLength(1);
    expect(html).toMatch(/class="step-bar [^"]*"><div class="[^"]*md:hidden">/);
    expect(formClass(null)).toBe("flex flex-col gap-4 max-md:flex-1");
  });

  it("APP-03 in the app: no heading or Retour, the price in a sticky bar with a full button", () => {
    const html = render(true);
    expect(html).not.toContain("<h1>");
    expect(html).not.toContain("Retour");
    expect(html).toMatch(/sticky bottom-0[^>]*><aside>Prix<\/aside><button/);
    expect(html).toContain("w-full");
    expect(html).not.toContain("<svg");
  });
});
