import type { Page, Route } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { offContract } from "./contract";
import {
  funnelReply,
  meFor,
  ORDER_ID,
  ORDER_NUMBER,
  orderFor,
  quoteFor,
  ZONES,
} from "./funnel-api";
import type { QuoteOptions } from "./funnel-api";
import { CLOSED_CHAT, uuid } from "./contract-fixtures";

/** The API side of the recurring order screens (CMD-11), typed by the contract. Fake names and phones only. */

type Order = components["schemas"]["Order"];
type OrderCopy = components["schemas"]["OrderCopy"];
type OrderCreate = components["schemas"]["OrderCreate"];
type QuoteRequest = components["schemas"]["QuoteRequest"];
export type Recurring = components["schemas"]["RecurringOrder"];

export const RECURRING_ID = uuid(501);
export const COD = 35_000;

export const copyOf = (cod = 0): OrderCopy => ({
  sender: {
    name: "Yasmine K.",
    phone: "+21620000000",
    address: {
      text: "Avenue Habib Bourguiba",
      landmark: "Porte bleue",
      pin: null,
      zone_id: ZONES.tunis,
    },
  },
  recipient: {
    name: "Amel B.",
    phone: "+21650000000",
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
    cod_millimes: [cod],
  },
  service: "standard",
});

/** A recurring order of Mondays and Wednesdays, 14 h to 16 h, with the days given. */
export const recurringOf = (over: Partial<Recurring> = {}): Recurring => ({
  id: RECURRING_ID,
  source_order_id: ORDER_ID,
  tracking_number: ORDER_NUMBER,
  recipient_name: "Amel B.",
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
  waiting: [],
  recent_days: [],
  created_at: "2026-11-01T09:00:00Z",
  stopped_at: null,
  ...over,
});

/** Wednesday 4 Nov waits for a yes; Monday 2 was ordered. */
export const waitingOne = (reason = "priceChanged"): Recurring =>
  recurringOf({
    waiting: [
      {
        day: "2026-11-04",
        start_at: "2026-11-04T13:00:00Z",
        end_at: "2026-11-04T15:00:00Z",
        reason,
      },
    ],
    recent_days: [
      {
        day: "2026-11-04",
        start_at: "2026-11-04T13:00:00Z",
        state: "waiting",
        reason,
        order_id: null,
        tracking_number: null,
      },
      {
        day: "2026-11-02",
        start_at: "2026-11-02T13:00:00Z",
        state: "ordered",
        reason: null,
        order_id: ORDER_ID,
        tracking_number: ORDER_NUMBER,
      },
      {
        day: "2026-10-28",
        start_at: "2026-10-28T13:00:00Z",
        state: "missed",
        reason: "late",
        order_id: null,
        tracking_number: null,
      },
    ],
  });

type Reply = { status: number; body?: unknown };
export type Kind = "customer" | "merchant";

export async function recurringApi(
  page: Page,
  {
    kind = "customer" as Kind,
    status = "delivered" as Order["status"],
    list = [] as Recurring[],
  } = {},
) {
  const state = {
    calls: [] as { key: string; body: unknown; idempotencyKey: string | null }[],
    unexpected: [] as string[],
    /** Answers taken first, in order. "cut": the connection drops. */
    next: new Map<string, (Reply | "cut")[]>(),
    copy: copyOf(),
    list,
    quote: {} as QuoteOptions,
  };
  await page.addInitScript(
    ([id, sessionKind]) => {
      localStorage.setItem(
        "fg.mock.session",
        JSON.stringify({
          accountId: id,
          userId: id,
          role: sessionKind === "merchant" ? "admin" : null,
          kind: sessionKind,
          contract: sessionKind === "merchant" ? "validated" : null,
          phoneVerified: true,
          maskedPhone: "+216 ** *** 000",
        }),
      );
    },
    [meFor().account_id, kind] as const,
  );
  const order = orderFor(
    {
      quote_id: uuid(1),
      accepted_total_millimes: 9_999,
      payment_mode: "cashPickup",
      freight_payer_accepted: false,
      terms_accepted: true,
      sender: {
        name: "Yasmine K.",
        phone: "+21620000000",
        address: { text: "Avenue Habib Bourguiba", landmark: "", zone_id: ZONES.tunis },
        slot: { start_at: "2026-11-02T08:00:00Z", end_at: "2026-11-02T10:00:00Z" },
      },
      recipient: {
        name: "Amel B.",
        phone: "+21650000000",
        address: { text: "Rue Ibn Khaldoun", landmark: "", zone_id: ZONES.marsa },
        instructions: "",
        sms_locale: "fr",
      },
      parcel: { type: "small", parcels: [{ weight_g: 2500 }], content: "Livres" },
      service: { code: "standard", slot: null },
    } as OrderCreate,
    { status, cancel_option: { option: "none", fee_millimes: null } },
  );
  if (status === "delivered")
    order.parcels = order.parcels.map((parcel) => ({ ...parcel, status: "handed_over" }));
  const base = `/v1/orders/${ORDER_ID}`;
  const one = `/v1/recurring-orders/${RECURRING_ID}`;
  const me =
    kind === "merchant"
      ? meFor({ kind: "merchant", role: "admin", contract: "validated" })
      : meFor();
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const key = `${request.method()} ${path}`;
    const body: unknown = request.postData() ? JSON.parse(request.postData()!) : null;
    state.calls.push({ key, body, idempotencyKey: request.headers()["idempotency-key"] ?? null });
    const current = () => state.list.find((item) => item.id === RECURRING_ID)!;
    const replies: Record<string, () => Reply> = {
      "GET /v1/me": () => ({ status: 200, body: me }),
      "GET /v1/orders": () => ({ status: 200, body: { items: [order], next_cursor: null } }),
      [`GET ${base}`]: () => ({ status: 200, body: { ...order, events: [] } }),
      [`GET ${base}/copy`]: () => ({ status: 200, body: state.copy }),
      [`GET ${base}/cash-receipts`]: () => ({ status: 200, body: { items: [] } }),
      [`GET ${base}/proofs`]: () => ({ status: 200, body: { items: [] } }),
      [`GET ${base}/chat`]: () => ({ status: 200, body: CLOSED_CHAT }),
      [`GET ${base}/rating`]: () => ({
        status: 200,
        body: {
          state: "closed",
          open_until: null,
          driver_first_name: null,
          rated_by: null,
          rating: null,
        },
      }),
      [`GET /v1/tracking/${ORDER_NUMBER}`]: () => ({
        status: 200,
        body: {
          status,
          eta_at: null,
          history: [{ status, at: "2026-11-02T09:00:00Z" }],
          from_city: "Tunis",
          to_city: "La Marsa",
          parcel_count: 1,
          parcel_outcomes: ["to_collect"],
        },
      }),
      "POST /v1/quotes": () => ({
        status: 201,
        body: quoteFor(body as QuoteRequest, state.quote),
      }),
      "GET /v1/recurring-orders": () => ({ status: 200, body: { items: state.list } }),
      "POST /v1/recurring-orders": () => {
        const created = recurringOf();
        state.list = [created];
        return { status: 201, body: created };
      },
      [`GET ${one}`]: () => ({ status: 200, body: { ...current(), copy: state.copy } }),
      [`POST ${one}/stop`]: () => {
        state.list = [
          { ...current(), stopped_at: "2026-11-04T08:31:00Z", next_day: null, waiting: [] },
        ];
        return { status: 200, body: state.list[0] };
      },
    };
    const day = new RegExp(`^POST ${one}/days/([0-9-]+)/(order|skip)$`).exec(key);
    if (day)
      replies[key] = () => {
        state.list = [{ ...current(), waiting: [] }];
        return day[2] === "skip"
          ? { status: 200, body: state.list[0] }
          : {
              status: 201,
              body: orderFor(orderCreate(body as { accepted_total_millimes: number })),
            };
      };
    const planned = state.next.get(key)?.shift();
    if (planned === "cut") return route.abort("connectionreset");
    const reply = planned ?? replies[key]?.() ?? funnelReply(key, body);
    if (!reply) state.unexpected.push(key);
    await route.fulfill({
      status: reply?.status ?? 501,
      contentType: "application/json",
      body: reply?.body === undefined ? undefined : JSON.stringify(reply.body),
      headers: reply ? undefined : offContract("501 fallback, caught by state.unexpected"),
    });
  });
  const calls = (key: string) => state.calls.filter((call) => call.key === key);
  return { state, calls };
}

/** Only for the order the fake answers to a yes: its number and total are what the screen reads. */
const orderCreate = ({ accepted_total_millimes }: { accepted_total_millimes: number }) =>
  ({
    quote_id: uuid(2),
    accepted_total_millimes,
    payment_mode: "cashPickup",
    sender: {
      name: "Yasmine K.",
      phone: "+21620000000",
      address: { text: "Avenue Habib Bourguiba", landmark: "", zone_id: ZONES.tunis },
      slot: { start_at: "2026-11-04T13:00:00Z", end_at: "2026-11-04T15:00:00Z" },
    },
    recipient: {
      name: "Amel B.",
      phone: "+21650000000",
      address: { text: "Rue Ibn Khaldoun", landmark: "", zone_id: ZONES.marsa },
    },
    parcel: { type: "small", parcels: [{ weight_g: 2500 }], content: "Livres" },
    service: { code: "standard" },
  }) as unknown as OrderCreate;
