import type { Page } from "@playwright/test";
import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n/locales";
import { ZONES } from "./order-api";
import { delivered, ordersApi } from "./orders-fakes";

/** The recurring orders (CMD-11) on the app's faked `/v1`. Fake names only. */

type Recurring = components["schemas"]["RecurringOrder"];

const copy: components["schemas"]["OrderCopy"] = {
  sender: {
    name: "Amel B.",
    phone: "+21650000000",
    address: {
      text: "Avenue Habib Bourguiba",
      landmark: "",
      pin: null,
      zone_id: ZONES.tunis,
    },
  },
  recipient: {
    name: "Youssef T.",
    phone: "+21622000000",
    address: { text: "Rue Ibn Khaldoun", landmark: "", pin: null, zone_id: ZONES.marsa },
    instructions: "",
    sms_locale: "fr",
  },
  parcel: {
    type: "small",
    parcels: [{ weight_g: 2500 }],
    content: "Livres",
    declared_value_millimes: null,
    fragile: false,
    packaging: false,
    cod_millimes: [0],
  },
  service: "standard",
};

/** Mondays and Wednesdays at 14 h; Wednesday 4 Nov waits for a yes. */
export const recurringOf = (over: Partial<Recurring> = {}): Recurring => ({
  id: "00000000-0000-4000-8000-000000000501",
  source_order_id: "00000000-0000-4000-8000-000000000502",
  tracking_number: "FG-5A1C-0158",
  recipient_name: "Youssef T.",
  weekdays: [1, 3],
  pickup_start: "14:00",
  pickup_end: "16:00",
  service: "standard",
  payment_mode: "cashPickup",
  agreed_total_millimes: 11_500,
  agreed_fees: { retry_fee_millimes: 0, return_fee_millimes: 4_800, travel_fee_millimes: 5_200 },
  next_day: {
    day: "2026-11-09",
    start_at: "2026-11-09T13:00:00Z",
    end_at: "2026-11-09T15:00:00Z",
  },
  waiting: [
    {
      day: "2026-11-04",
      start_at: "2026-11-04T13:00:00Z",
      end_at: "2026-11-04T15:00:00Z",
      reason: "priceChanged",
    },
  ],
  recent_days: [],
  created_at: "2026-11-01T09:00:00Z",
  stopped_at: null,
  ...over,
});

/** A delivered order that can be repeated, and the recurring orders of the account. */
export async function finishedOrder(page: Page, locale: Locale, list: Recurring[] = []) {
  const order = delivered();
  const api = await ordersApi(page, locale, [order]);
  const rows = [...list];
  api.answers[`GET /v1/orders/${order.id}/copy`] = () => ({ status: 200, body: copy });
  api.answers["GET /v1/recurring-orders"] = () => ({ status: 200, body: { items: rows } });
  api.answers["POST /v1/recurring-orders"] = () => {
    const created = recurringOf({ waiting: [] });
    rows.push(created);
    return { status: 201, body: created };
  };
  for (const item of [...rows, recurringOf()]) {
    const base = `/v1/recurring-orders/${item.id}`;
    api.answers[`GET ${base}`] = () => ({ status: 200, body: { ...item, copy } });
    api.answers[`POST ${base}/days/2026-11-04/order`] = () => {
      rows[0] = { ...rows[0]!, waiting: [] };
      return { status: 201, body: order };
    };
  }
  return { api, order };
}
