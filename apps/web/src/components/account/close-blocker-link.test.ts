import { describe, expect, it } from "vitest";
import { closeBlockerLink } from "./close-blocker-link";

describe("closeBlockerLink (R105)", () => {
  it("EX12 (MER6): each reason has its own screen; lastAdmin goes to the team, not to the invoices", () => {
    expect(closeBlockerLink("activeOrder")).toEqual({
      href: "/compte/commandes",
      label: "refused.seeOrders",
    });
    expect(closeBlockerLink("amountDue")).toEqual({
      href: "/compte/factures",
      label: "refused.seeInvoices",
    });
    expect(closeBlockerLink("lastAdmin")).toEqual({
      href: "/pro/equipe",
      label: "refused.seeTeam",
    });
  });
});
