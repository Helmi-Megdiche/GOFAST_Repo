// GES-10: the supplier purchases. PROVISIONAL: the cahier has one line. The figures are read as DR02, and entered by the accountant alone, as the
// invoices and the payments (DR25, DR26).
import type { BackofficeRole } from "./rights";

/** The largest amount of one purchase, in millimes. */
export const PURCHASE_MAX_MILLIMES = 100_000_000_000;

export const PURCHASE_READERS = [
  "management",
  "operations",
  "accountant",
  "admin",
] as const satisfies readonly BackofficeRole[];
export const PURCHASE_WRITERS = ["accountant"] as const satisfies readonly BackofficeRole[];
