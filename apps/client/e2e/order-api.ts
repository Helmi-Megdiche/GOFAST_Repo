import { expect, type Page } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { formatMillimes } from "@fastgo/i18n/format";
import type { Locale } from "@fastgo/i18n/locales";
import { MORNING } from "../../web/e2e/morning";
import {
  funnelReply,
  meFor,
  ORDER_ID,
  ORDER_NUMBER,
  orderFor,
  ZONES,
} from "../../web/e2e/funnel-api";
import { routeTiles, CENTRE } from "@fastgo/config/e2e/tiles";
import { fakeApi, fill, me, PHONE, text, type Answer } from "./helpers";

/** The order flow of the app on a faked `/v1`: the funnel answers are the website's. Fake data only. */

export { CENTRE, MORNING, ORDER_NUMBER, ZONES };

type Order = components["schemas"]["Order"];
type OrderCreate = components["schemas"]["OrderCreate"];
export type SavedAddress = components["schemas"]["SavedAddress"];
export type SavedRecipient = components["schemas"]["SavedRecipient"];

export const PICKUP = "Avenue Habib Bourguiba";
export const DROPOFF = "Rue Ibn Khaldoun";
export const RECIPIENT = "Youssef T.";
export const RECIPIENT_PHONE = "+21622000000";

export const money = (millimes: number, locale: Locale = "fr") => formatMillimes(millimes, locale);

export const saved = (n: number, over: Partial<SavedRecipient> = {}): SavedRecipient => ({
  id: `00000000-0000-4000-8000-${String(500 + n).padStart(12, "0")}`,
  name: `Personne ${n}`,
  phone: `+2162200000${n}`,
  address: `${n} rue de Test`,
  landmark: "",
  locale: "fr",
  pin: null,
  ...over,
});

export const office = (over: Partial<SavedAddress> = {}): SavedAddress => ({
  id: "00000000-0000-4000-8000-000000000600",
  label: "Bureau",
  text: "12 rue de Rome",
  landmark: "Porte bleue",
  pin: null,
  ...over,
});

/** An order the account already has, for the home screen. */
export function orderOf(recipient: string, n: number, over: Partial<Order> = {}): Order {
  const request: OrderCreate = {
    quote_id: "00000000-0000-4000-8000-000000000001",
    accepted_total_millimes: 12_750,
    payment_mode: "cashPickup",
    freight_payer_accepted: false,
    terms_accepted: true,
    service: { code: "standard" },
    parcel: {
      type: "small",
      content: "Livres",
      fragile: false,
      packaging: false,
      parcels: [{ weight_g: 1000 }],
    },
    sender: {
      name: "Amel B.",
      phone: PHONE,
      address: { text: PICKUP, landmark: "", zone_id: ZONES.tunis },
      slot: { start_at: "2026-11-04T10:00:00Z", end_at: "2026-11-04T12:00:00Z" },
    },
    recipient: {
      name: recipient,
      phone: RECIPIENT_PHONE,
      address: { text: DROPOFF, landmark: "", zone_id: ZONES.marsa },
      instructions: "",
      save: false,
      sms_locale: "fr",
    },
  };
  return orderFor(request, {
    id: `00000000-0000-4000-8000-${String(700 + n).padStart(12, "0")}`,
    tracking_number: `FG-5A1C-0${700 + n}`,
    created_at: new Date(MORNING.getTime() - (10 - n) * 3_600_000).toISOString(),
    ...over,
  });
}

export async function orderApi(page: Page, locale: Locale = "fr") {
  const api = await fakeApi(page);
  api.setAccount(me(locale));
  const book = { addresses: [] as SavedAddress[], recipients: [] as SavedRecipient[] };
  const orders: Order[] = [];
  const funnel = (key: string) => {
    api.answers[key] = (call) => funnelReply(key, call.body) as Answer;
  };
  [
    "GET /v1/services",
    "GET /v1/zone-outlines",
    "GET /v1/me/balance",
    "POST /v1/address-searches",
    "POST /v1/zone-checks",
    "POST /v1/quotes",
  ].forEach(funnel);
  api.answers["GET /v1/me/addresses"] = () => ({ status: 200, body: book.addresses });
  api.answers["GET /v1/me/recipients"] = () => ({ status: 200, body: book.recipients });
  api.answers["GET /v1/orders"] = (call) => {
    const tracking = call.query.get("tracking");
    const items = orders.filter((order) => !tracking || order.tracking_number === tracking);
    return { status: 200, body: { items, next_cursor: null } };
  };
  api.answers["POST /v1/orders"] = (call) => {
    const order = orderFor(call.body as OrderCreate);
    orders.push(order);
    api.answers[`GET /v1/orders/${order.id}`] = () => ({ status: 200, body: order });
    return { status: 201, body: order };
  };
  return { ...api, book, orders };
}
export type OrderApi = Awaited<ReturnType<typeof orderApi>>;
export { ORDER_ID, meFor };

/** APP-04: one order whose public history holds these statuses, an hour apart, before the test's clock. */
export async function newsApi(page: Page, locale: Locale, statuses: string[]) {
  const api = await orderApi(page, locale);
  if (statuses.length === 0) return api;
  const order = orderOf("Personne 1", 1, { status: "in_transit" });
  api.orders.push(order);
  api.answers[`GET /v1/tracking/${order.tracking_number}`] = () => ({
    status: 200,
    body: {
      history: statuses.map((status, i) => ({
        status,
        at: new Date(MORNING.getTime() - (statuses.length - i) * 3_600_000).toISOString(),
      })),
    },
  });
  return api;
}

/** A signed-in person, without going through the sign-in screens. */
export async function signedIn(page: Page, locale: Locale = "fr") {
  await page.clock.install({ time: MORNING });
  await page.addInitScript((code) => {
    localStorage.setItem("fg.client.locale", code);
    sessionStorage.setItem("fg-client-dev-token", "tok-secret-1");
  }, locale);
}

export const main = (page: Page) => page.locator("main");
export const bar = (page: Page) => page.locator("[data-app-bar]");
export const back = (page: Page, locale: Locale = "fr") =>
  page.getByRole("button", { name: text(locale).driverApp.language.back, exact: true });
export const next = (page: Page) => bar(page).getByRole("button").last();
export const field = (page: Page, name: string) => main(page).locator(`[name="${name}"]`);
export const addressBox = (page: Page, side: "sender" | "recipient", locale: Locale = "fr") =>
  main(page).getByRole("combobox", { name: text(locale).order[side].address, exact: true });
export const delegation = (page: Page, locale: Locale = "fr") =>
  main(page).getByLabel(text(locale).order.address.delegation);

/** The screen at `path`, with its "n sur 5". */
export async function onStep(page: Page, path: string, n: number, locale: Locale = "fr") {
  await expect(page).toHaveURL(new RegExp(`/${locale}/commander/${path}$`));
  await expect(page.locator("[data-app-order] header")).toContainText(
    fill(text(locale).clientApp.order.stepOf, { n: String(n), total: "5" }),
  );
}

export async function open(page: Page, locale: Locale = "fr") {
  await page.goto(`/${locale}/commander`);
  await onStep(page, "expediteur", 1, locale);
}

export async function fillAddress(
  page: Page,
  side: "sender" | "recipient",
  value: string,
  zone: string,
  locale: Locale = "fr",
) {
  await addressBox(page, side, locale).fill(value);
  await delegation(page, locale).selectOption(zone);
  await expect(main(page).getByText(text(locale).order.address.inZone)).toBeVisible();
}

/** A signed-in customer's name and phone are on one line, which opens (O3). */
export async function openContact(page: Page, locale: Locale = "fr") {
  const edit = page.getByRole("button", { name: text(locale).order.sender.editContact });
  await expect(edit.or(field(page, "name"))).toBeVisible();
  if (await edit.isVisible()) await edit.click();
}

export async function sender(page: Page, locale: Locale = "fr") {
  await onStep(page, "expediteur", 1, locale);
  await fillAddress(page, "sender", PICKUP, ZONES.tunis, locale);
  await openContact(page, locale);
  await field(page, "name").fill("Amel B.");
  await field(page, "phone").fill("50 000 000");
  await next(page).click();
}

export async function recipient(page: Page, locale: Locale = "fr") {
  await onStep(page, "destinataire", 2, locale);
  await fillAddress(page, "recipient", DROPOFF, ZONES.marsa, locale);
  await field(page, "name").fill(RECIPIENT);
  await field(page, "phone").fill("22 000 000");
  await next(page).click();
}

export async function parcel(page: Page, locale: Locale = "fr") {
  await onStep(page, "colis", 3, locale);
  await main(page).locator('input[value="small"]').check();
  await field(page, "weights.0").fill("2");
  await field(page, "content").fill("Livres");
  await next(page).click();
}

export async function service(page: Page, locale: Locale = "fr") {
  await onStep(page, "service", 4, locale);
  // The mock prices after the click, so `check()` would not see the change at once.
  await main(page).locator("#service-standard").click();
  await expect(main(page).locator("#service-standard")).toBeChecked();
  await next(page).click();
}

export async function toService(page: Page, locale: Locale = "fr") {
  await open(page, locale);
  await sender(page, locale);
  await recipient(page, locale);
  await parcel(page, locale);
  await onStep(page, "service", 4, locale);
}

export async function toReview(page: Page, locale: Locale = "fr") {
  await toService(page, locale);
  await service(page, locale);
  await onStep(page, "verification", 5, locale);
}

export async function payAndAccept(page: Page) {
  await main(page).locator("#payment-cashPickup").check();
  await main(page).locator("#order-terms").check();
}

export const submitLabel = (millimes: number, locale: Locale = "fr") =>
  text(locale).order.review.submitAmount.replace("<amount></amount>", money(millimes, locale));

export async function tiles(page: Page) {
  await routeTiles(page);
}
