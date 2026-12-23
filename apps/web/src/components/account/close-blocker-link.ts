import type { CloseBlocker } from "@/lib/data/ports";

/** Where the refused closing sends the person (R105): the screen that lifts the reason. */
const LINKS = {
  activeOrder: { href: "/compte/commandes", label: "refused.seeOrders" },
  amountDue: { href: "/compte/factures", label: "refused.seeInvoices" },
  openClaim: { href: "/compte/reclamations", label: "refused.seeClaims" },
  lastAdmin: { href: "/pro/equipe", label: "refused.seeTeam" },
} as const satisfies Record<CloseBlocker, { href: string; label: string }>;

/** While the invoices are not open (api), the amount due is read on the account home ("À régler"). */
const OWED_ON_HOME = { href: "/compte", label: "refused.seeOwed" } as const;

export const closeBlockerLink = (blocker: CloseBlocker, invoicesAvailable: boolean) =>
  blocker === "amountDue" && !invoicesAvailable ? OWED_ON_HOME : LINKS[blocker];
