import type { OrdersReport } from "./orders-report";

/** A small report (fake names): 8 orders. Used by the unit tests only. */
export const REPORT: OrdersReport = {
  from: "2026-12-01",
  to: "2026-12-22",
  generated_at: "2026-12-22T09:30:00Z",
  total: 8,
  by_status: [
    { status: "received", orders: 0 },
    { status: "confirmed", orders: 1 },
    { status: "assigned", orders: 0 },
    { status: "pickup_failed", orders: 0 },
    { status: "picked_up", orders: 0 },
    { status: "in_transit", orders: 2 },
    { status: "delivered", orders: 5 },
    { status: "partially_delivered", orders: 0 },
    { status: "returned", orders: 0 },
    { status: "lost", orders: 0 },
    { status: "canceled", orders: 0 },
  ],
  by_service: [
    { service: "express", orders: 1 },
    { service: "standard", orders: 7 },
    { service: "scheduled", orders: 0 },
  ],
  by_zone: [
    {
      zone_id: "z1",
      name: "Centre",
      name_ar: "الوسط",
      name_en: "Center",
      pickup_orders: 8,
      delivery_orders: 5,
    },
    {
      zone_id: null,
      name: null,
      name_ar: null,
      name_en: null,
      pickup_orders: 0,
      delivery_orders: 3,
    },
  ],
  by_customer: [
    { customer_id: "c1", kind: "company", name: "=1+1", orders: 4 },
    { customer_id: "c2", kind: "person", name: "Ben Ali, Sami", orders: 2 },
    { customer_id: "c3", kind: "person", name: null, orders: 1 },
  ],
  other_customers: { customers: 2, orders: 1 },
};
