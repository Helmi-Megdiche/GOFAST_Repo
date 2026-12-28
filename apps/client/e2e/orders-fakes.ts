import type { Page } from "@playwright/test";
import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n/locales";
import { main, orderApi, orderOf, signedIn } from "./order-api";

/** The account's orders on the faked `/v1` (APP-04, APP-05). Fake names only. */

type Order = components["schemas"]["Order"];
type Rating = components["schemas"]["OrderRating"];
type Chat = components["schemas"]["OrderChat"];

export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAADklEQVR4nGP4z8AAQUgAACnwAv4ib0GmAAAAAElFTkSuQmCC",
  "base64",
);

export const ETA = "2026-11-04T13:20:00Z";

export const running = (over: Partial<Order> = {}) =>
  orderOf("Karim S.", 1, { status: "in_transit", eta_at: ETA, ...over });

export const delivered = (over: Partial<Order> = {}) => {
  const order = orderOf("Nour H.", 2, {
    status: "delivered",
    created_at: "2026-10-21T13:00:00Z",
    cancel_option: { option: "claimOnly", fee_millimes: null },
    ...over,
  });
  order.parcels = order.parcels.map((parcel) => ({ ...parcel, status: "handed_over" }));
  return order;
};

/** One order of each kind the list shows. */
export const sample = () => [
  orderOf("Sonia T.", 3, { status: "assigned" }),
  running(),
  orderOf("Leila M.", 4, { status: "pickup_failed" }),
  delivered(),
  orderOf("Amine R.", 5, { status: "returned", created_at: "2026-10-14T09:00:00Z" }),
  orderOf("Hela B.", 6, { status: "canceled", created_at: "2026-09-02T09:00:00Z" }),
];

export const chat = (over: Partial<Chat> = {}): Chat => ({
  state: "open",
  driver_first_name: "Sami",
  unread: 0,
  messages: [],
  ...over,
});

export const rating = (over: Partial<Rating> = {}): Rating => ({
  state: "open",
  open_until: "2026-12-01T00:00:00Z",
  rated_by: null,
  driver_first_name: "Sami",
  rating: null,
  ...over,
});

const HISTORY: Partial<Record<Order["status"], Order["status"][]>> = {
  received: ["received"],
  assigned: ["received", "confirmed", "assigned"],
  in_transit: ["received", "confirmed", "picked_up", "in_transit"],
  delivered: ["received", "confirmed", "picked_up", "in_transit", "delivered"],
};

export async function ordersApi(page: Page, locale: Locale = "fr", orders: Order[] = sample()) {
  const api = await orderApi(page, locale);
  api.orders.push(...orders);
  const state = { rating: rating(), chat: chat() };
  for (const order of orders) {
    const base = `/v1/orders/${order.id}`;
    api.answers[`GET ${base}`] = () => ({ status: 200, body: order });
    api.answers[`GET /v1/tracking/${order.tracking_number}`] = () => ({
      status: 200,
      body: {
        status: order.status,
        eta_at: order.eta_at,
        history: (HISTORY[order.status] ?? ["received", order.status]).map((status, i) => ({
          status,
          at: new Date(Date.parse(order.created_at) + i * 1_800_000).toISOString(),
        })),
        from_city: "Tunis",
        to_city: "La Marsa",
        parcel_count: order.parcels.length,
        parcel_outcomes: order.parcels.map((parcel) => parcel.status),
      },
    });
    api.answers[`POST ${base}/cancel`] = () => ({ status: 200, body: { fee: "none" } });
    api.answers[`GET ${base}/cash-receipts`] = () => ({ status: 200, body: { items: [] } });
    api.answers[`GET ${base}/proofs`] = () => ({
      status: 200,
      body: {
        items: order.parcels.map((parcel) => ({
          parcel_id: parcel.id,
          captured_at: "2026-10-21T14:42:00Z",
          code_verified: true,
          images: [{ id: "00000000-0000-4000-8000-000000000901", kind: "photo" }],
        })),
      },
    });
    api.answers[`GET ${base}/rating`] = () => ({ status: 200, body: state.rating });
    api.answers[`PUT ${base}/rating`] = (call) => {
      const given = call.body as { stars: number; tags: []; comment: string };
      state.rating = rating({
        state: "rated",
        rated_by: "customer",
        driver_first_name: null,
        rating: { ...given, rated_at: "2026-11-04T08:30:00Z" },
      });
      return { status: 200, body: state.rating };
    };
    api.answers[`GET ${base}/driver`] = () => ({
      status: 200,
      body: {
        state: "onTheWay",
        can_call: false,
        first_name: "Sami",
        position: { lat: 36.7988, lng: 10.1805, at: "2026-11-04T08:29:00Z" },
        destination: { lat: 36.8005, lng: 10.1835 },
      },
    });
    api.answers[`GET ${base}/chat`] = () => ({ status: 200, body: state.chat });
    api.answers[`PUT ${base}/chat/read`] = () => ({ status: 204 });
    api.answers[`POST ${base}/chat/messages`] = (call) => {
      const id = `00000000-0000-4000-8000-${String(950 + state.chat.messages.length).padStart(12, "0")}`;
      state.chat.messages.push({
        id,
        from: "customer",
        text: (call.body as { text: string }).text,
        sent_at: "2026-11-04T08:31:00Z",
        earlier: false,
      });
      return { status: 201, body: state.chat.messages.at(-1) };
    };
  }
  // Bytes, not JSON: these routes come after fakeApi's, so they answer first.
  await page.route("**/v1/proofs/*/image", (route) =>
    route.fulfill({ contentType: "image/png", body: PNG }),
  );
  await page.route("**/v1/orders/*/slip**", (route) =>
    route.fulfill({ contentType: "application/pdf", body: "%PDF-1.4 e2e" }),
  );
  return Object.assign(api, { state });
}
export type OrdersApi = Awaited<ReturnType<typeof ordersApi>>;

/** Signed in, on `path` (under the language), once the screen has its content. */
export async function openAt(page: Page, path: string, locale: Locale = "fr") {
  await signedIn(page, locale);
  await page.goto(`/${locale}${path}`);
  await main(page).waitFor();
}
