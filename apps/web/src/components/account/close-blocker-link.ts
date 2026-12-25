import { ORDER_SPACES, type OrderSpace } from "@/lib/account/order-space";
import type { CloseBlocker } from "@/lib/data/ports";

/** Where the refused closing sends the person (R105): the screen of their space that lifts the reason. */
export function closeBlockerLink(blocker: CloseBlocker, space: OrderSpace) {
  const { base, claims, invoices } = ORDER_SPACES[space];
  const links = {
    activeOrder: { href: base, label: "refused.seeOrders" },
    amountDue: { href: invoices, label: "refused.seeInvoices" },
    openClaim: { href: claims, label: "refused.seeClaims" },
    lastAdmin: { href: "/pro/equipe", label: "refused.seeTeam" },
  } as const satisfies Record<CloseBlocker, { href: string; label: string }>;
  return links[blocker];
}

/** The sentence of the refusal. A merchant's order or invoice may be a colleague's, so those two speak of the company (QA7). */
export function closeBlockerText(blocker: CloseBlocker, space: OrderSpace) {
  if (space === "merchant") {
    if (blocker === "activeOrder") return "refused.companyActiveOrder";
    if (blocker === "amountDue") return "refused.companyAmountDue";
  }
  return `refused.${blocker}` as const;
}
