import type { CloseBlocker } from "@/lib/data/ports";

/** Where the refused closing sends the person (R105): the screen that lifts the reason. */
const LINKS = {
  activeOrder: { href: "/compte/commandes", label: "refused.seeOrders" },
  amountDue: { href: "/compte/factures", label: "refused.seeInvoices" },
  lastAdmin: { href: "/pro/equipe", label: "refused.seeTeam" },
} as const satisfies Record<CloseBlocker, { href: string; label: string }>;

export const closeBlockerLink = (blocker: CloseBlocker) => LINKS[blocker];
