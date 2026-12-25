import { ORDERS_PAGE_SIZE } from "@/lib/data/orders-page";

/** The order (C02, C03), claim (C06, C07) and invoice (C05) screens serve both spaces (RC1, RC2, RC4): what differs between them. */
export const ORDER_SPACES = {
  customer: {
    base: "/compte/commandes",
    claims: "/compte/reclamations",
    invoices: "/compte/factures",
    merchant: false,
    pageSize: ORDERS_PAGE_SIZE,
  },
  /** A company can have thousands of orders: its list reads one period, and shows the COD. */
  merchant: {
    base: "/pro/commandes",
    claims: "/pro/reclamations",
    invoices: "/pro/factures",
    merchant: true,
    pageSize: 25,
  },
} as const;

export type OrderSpace = keyof typeof ORDER_SPACES;
