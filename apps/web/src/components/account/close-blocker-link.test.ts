import { describe, expect, it } from "vitest";
import { closeBlockerLink } from "./close-blocker-link";

describe("closeBlockerLink (R105)", () => {
  it.each([true, false])(
    "EX12 (MER6): each reason has its own screen; lastAdmin goes to the team (invoices open: %s)",
    (invoices) => {
      expect(closeBlockerLink("activeOrder", invoices)).toEqual({
        href: "/compte/commandes",
        label: "refused.seeOrders",
      });
      expect(closeBlockerLink("openClaim", invoices)).toEqual({
        href: "/compte/reclamations",
        label: "refused.seeClaims",
      });
      expect(closeBlockerLink("lastAdmin", invoices)).toEqual({
        href: "/pro/equipe",
        label: "refused.seeTeam",
      });
    },
  );

  it("an amount due goes to the invoices, or to the account home while they are not open", () => {
    expect(closeBlockerLink("amountDue", true)).toEqual({
      href: "/compte/factures",
      label: "refused.seeInvoices",
    });
    expect(closeBlockerLink("amountDue", false)).toEqual({
      href: "/compte",
      label: "refused.seeOwed",
    });
  });
});
