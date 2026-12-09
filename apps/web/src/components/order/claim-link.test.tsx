import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";
import fr from "@fastgo/i18n/messages/fr.json";
import { CancelPlacedOrder } from "./cancel-placed-order";

let claims = true;
vi.mock("@/i18n/navigation", () => ({
  Link: ({ children }: { children: ReactNode }) => createElement("a", { href: "/claim" }, children),
}));
vi.mock("@/lib/data", () => ({
  ordersPort: () => ({}),
  profilePort: () => ({ claimsAvailable: claims }),
}));

const render = () =>
  renderToStaticMarkup(
    createElement(
      NextIntlClientProvider,
      { locale: "fr", messages: fr, timeZone: "Africa/Tunis" } as never,
      createElement(CancelPlacedOrder, {
        code: "FG-5A1C-0002",
        offer: { option: "claimOnly" },
        onChanged: () => {},
      }),
    ),
  );

describe("N9: the claim link follows the claims feature", () => {
  it("is shown when claims are available", () => {
    claims = true;
    expect(render()).toContain("Ouvrir une réclamation");
  });
  it("is hidden while the claims feature is off, the explanation stays", () => {
    claims = false;
    const html = render();
    expect(html).not.toContain("Ouvrir une réclamation");
    expect(html).not.toContain("<a ");
    expect(html).toContain("Votre colis est pris en charge");
  });
});
