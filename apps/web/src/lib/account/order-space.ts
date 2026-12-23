import { ORDERS_PAGE_SIZE } from "@/lib/data/orders-page";

/** The order (C02, C03) and claim (C06, C07) screens serve both spaces (RC1, RC2): what differs between them. */
export const ORDER_SPACES = {
  customer: {
    base: "/compte/commandes",
    claims: "/compte/reclamations",
    merchant: false,
    pageSize: ORDERS_PAGE_SIZE,
  },
  /** A company can have thousands of orders: its list reads one period, and shows the COD. */
  merchant: {
    base: "/pro/commandes",
    claims: "/pro/reclamations",
    merchant: true,
    pageSize: 25,
  },
} as const;

export type OrderSpace = keyof typeof ORDER_SPACES;
