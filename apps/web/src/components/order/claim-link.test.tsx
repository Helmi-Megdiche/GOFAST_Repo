import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";
import fr from "@fastgo/i18n/messages/fr.json";
import { CancelPlacedOrder } from "./cancel-placed-order";

let claims = true;
let kind: "customer" | "merchant" = "customer";
type Href = string | { pathname: string; query: Record<string, string> };
vi.mock("@/i18n/navigation", () => ({
  Link: ({ href, children }: { href: Href; children: ReactNode }) =>
    createElement(
      "a",
      {
        href:
          typeof href === "string" ? href : `${href.pathname}?${new URLSearchParams(href.query)}`,
      },
      children,
    ),
}));
vi.mock("@/lib/data", () => ({
  ordersPort: () => ({}),
  profilePort: () => ({ claimsAvailable: claims }),
}));
vi.mock("@/lib/data/use-session", () => ({ useSession: () => ({ kind }) }));

const render = () =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="fr" messages={fr} timeZone="Africa/Tunis">
      <CancelPlacedOrder code="FG-5A1C-0002" offer={{ option: "claimOnly" }} onChanged={() => {}} />
    </NextIntlClientProvider>,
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

describe("ESP-06 CMD-08: each space claims in its own pages", () => {
  it.each([
    ["customer", "/compte/reclamations/nouvelle"],
    ["merchant", "/pro/reclamations/nouvelle"],
  ] as const)("a %s goes to %s with the order", (who, path) => {
    claims = true;
    kind = who;
    const html = render();
    expect(html).toContain(`href="${path}?commande=FG-5A1C-0002"`);
    expect(html).toContain("Passez par une réclamation");
  });
});
