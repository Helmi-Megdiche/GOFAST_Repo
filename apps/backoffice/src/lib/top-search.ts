import { isValidTrackingCode, normalizeTrackingCode } from "@fastgo/domain";
import { canOpen, type ShellRole } from "./nav";

// BO2 (A01): the one search field of the top bar. It has no list of its own: it opens A02 or A10 with their own filter filled.

export type SearchScope = "all" | "orders" | "customers" | null;

/** What the lists of the role can answer. Null: neither list is the role's, so there is no field. */
export function searchScope(role: ShellRole): SearchScope {
  const orders = canOpen(role, "commandes");
  const customers = canOpen(role, "clients");
  if (orders) return customers ? "all" : "orders";
  return customers ? "customers" : null;
}

/** Starts like a tracking number: with a mistake in it, the orders say what the form of a number is. */
const LIKE_A_CODE = /^FG-/;

/** A tracking number opens the orders, any other text (a name, a phone) the customers. Null for an empty field. */
export function searchTarget(typed: string, scope: SearchScope): string | null {
  const text = typed.trim();
  if (!text || !scope) return null;
  const code = normalizeTrackingCode(text);
  const valid = isValidTrackingCode(code);
  if (scope === "orders" || (scope === "all" && (valid || LIKE_A_CODE.test(text.toUpperCase()))))
    return `/commandes?${new URLSearchParams({ tracking: valid ? code : text })}`;
  return `/clients?${new URLSearchParams({ q: text })}`;
}
