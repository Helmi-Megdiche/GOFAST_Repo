import { ORDERS_PAGE_SIZE } from "@/lib/data/orders-page";

/** The order screens are C02 and C03 in both spaces (RC1): this is what differs between them. */
export const ORDER_SPACES = {
  customer: { base: "/compte/commandes", merchant: false, pageSize: ORDERS_PAGE_SIZE },
  /** A company can have thousands of orders: its list reads one period, and shows the COD. */
  merchant: { base: "/pro/commandes", merchant: true, pageSize: 25 },
} as const;

export type OrderSpace = keyof typeof ORDER_SPACES;
