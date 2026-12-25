import { describe, expect, it } from "vitest";
import { closeBlockerLink } from "./close-blocker-link";

describe("closeBlockerLink (R105)", () => {
  it("EX12 T37: each reason has its own screen in the person's space", () => {
    expect(closeBlockerLink("activeOrder", "customer")).toEqual({
      href: "/compte/commandes",
      label: "refused.seeOrders",
    });
    expect(closeBlockerLink("amountDue", "customer")).toEqual({
      href: "/compte/factures",
      label: "refused.seeInvoices",
    });
    expect(closeBlockerLink("openClaim", "customer")).toEqual({
      href: "/compte/reclamations",
      label: "refused.seeClaims",
    });
    expect(closeBlockerLink("lastAdmin", "customer")).toEqual({
      href: "/pro/equipe",
      label: "refused.seeTeam",
    });
  });

  it("a merchant goes to the pages of the merchant space", () => {
    expect(closeBlockerLink("activeOrder", "merchant").href).toBe("/pro/commandes");
    expect(closeBlockerLink("amountDue", "merchant").href).toBe("/pro/factures");
    expect(closeBlockerLink("openClaim", "merchant").href).toBe("/pro/reclamations");
    expect(closeBlockerLink("lastAdmin", "merchant").href).toBe("/pro/equipe");
  });
});
