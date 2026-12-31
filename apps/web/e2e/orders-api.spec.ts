import { type Page, type Route } from "@playwright/test";
import { expect, offContract, test } from "./contract";
import type { components } from "@fastgo/contract";
import { messages } from "@fastgo/i18n";
import { CLOSED_CHAT, NOTIFICATIONS, uuid } from "./contract-fixtures";
import { axe, loadsSignIn, noOverflow } from "./helpers";

/**
 * Client orders and public tracking on the API adapter (#20, PR 20-c).
 * Built with NEXT_PUBLIC_API_DOMAINS=auth,orders,pricing,account (playwright.api.config.ts, port 3200). Every /v1
 * call is answered here with page.route: no API runs. Fake names and phones only.
 */

const CODE = "FG-5A1C-0002";
const ID = "0b6f7f0e-1111-4222-8333-444455556666";
const ACCOUNT_ID = uuid(1);

type Reply = { status: number; body?: unknown } | "abort";
type Call = {
  method: string;
  path: string;
  search: URLSearchParams;
  headers: Record<string, string>;
  body: unknown;
};
type Handler = (call: Call) => Reply;

const me = {
  account_id: ACCOUNT_ID,
  user_id: ACCOUNT_ID,
  kind: "customer",
  role: null,
  contract: null,
  phone_verified: true,
  email_verified: false,
  password_set: true,
  name: "Nour H.",
  phone: "+21655123456",
  email: null,
  google: false,
  locale: "fr",
  notifications: NOTIFICATIONS,
  suspended: false,
};

type Order = components["schemas"]["Order"];

const order = (over: Partial<Order> = {}): Order => ({
  id: ID,
  tracking_number: CODE,
  address_unconfirmed: false,
  departure: { zone_id: uuid(11), zone_name: "Tunis" },
  arrival: { zone_id: uuid(12), zone_name: "Sfax" },
  pickup_slot: { start_at: "2026-11-11T08:00:00Z", end_at: "2026-11-11T10:00:00Z" },
  status: "confirmed",
  service: "express",
  payment_mode: "cashPickup",
  freight_payer: "sender",
  total_millimes: 12500,
  cod_total_millimes: 0,
  lines: [{ kind: "base", unit_millimes: 12500, count: 1, millimes: 12500 }],
  created_at: "2026-11-10T08:00:00Z",
  eta_at: "2026-11-10T12:00:00Z",
  sender: { name: "Amel Test", phone: "+21698000001", address: "1 rue A", city: "Tunis" },
  recipient: { name: "Sami Test", phone: "+21698000002", address: "2 rue B", city: "Sfax" },
  parcels: [
    {
      id: uuid(21),
      index: 1,
      barcode: "BC-1",
      type: "medium",
      weight_declared_g: 1500,
      weight_measured_g: null,
      weight_tolerance_g: 500,
      proof_level: "codeOrPhotoWithPosition",
      proof_at: null,
      status: "to_collect",
      attempts: 0,
      cod_millimes: 0,
    },
  ],
  loss_reported: false,
  cancel: null,
  cancel_option: { option: "free", fee_millimes: null, travel_fees_millimes: 0 },
  fragile: false,
  ...over,
});

/** 7500 and 9000, never the mock's 5000: a constant on screen fails. */
const WITH_FEE: Order["cancel_option"] = { option: "withFee", fee_millimes: 7500 };
/** The stored fee is the amount the client accepted: since #195 the API charges exactly the amount it compared. */
const canceledWithFee = (feeMillimes: number) =>
  order({
    status: "canceled",
    cancel: { at: "2026-11-10T09:00:00Z", fee: "applies", fee_millimes: feeMillimes },
    cancel_option: { option: "none", fee_millimes: null },
  });
const refused = () => ({
  status: 422,
  body: err("RULE_REFUSED", [{ name: "accepted_fee", reason: "feeRequired" }]),
});
const openCancel = (page: Page) =>
  page.getByRole("button", { name: "Annuler la commande" }).click();
const confirmCancel = (page: Page) =>
  dialog(page).getByRole("button", { name: "Oui, annuler" }).click();

const tracking = (over: Record<string, unknown> = {}) => ({
  status: "confirmed",
  eta_at: "2026-11-10T12:00:00Z",
  history: [
    { status: "received", at: "2026-11-10T08:00:00Z" },
    { status: "confirmed", at: "2026-11-10T08:05:00Z" },
  ],
  from_city: "Tunis",
  to_city: "Sfax",
  parcel_count: 1,
  parcel_outcomes: ["to_collect"],
  ...over,
});

const err = (code: string, fields: { name: string; reason: string }[] = []) => ({
  error: { code, message: "SERVER TEXT, never shown", fields, trace_id: "tr-e2e" },
});

/** A fake /v1 with one mutable order; every call is recorded, anything not planned is a failure. */
async function fakeApi(page: Page, on: Record<string, Handler> = {}) {
  const state = { order: order(), calls: [] as Call[], unexpected: [] as string[] };
  const defaults: Record<string, Handler> = {
    "GET /v1/me": () => ({ status: 200, body: me }),
    "GET /v1/orders": (c) => ({
      status: 200,
      body: {
        items: c.search.get("tracking") && c.search.get("tracking") !== CODE ? [] : [state.order],
        next_cursor: null,
      },
    }),
    [`GET /v1/orders/${ID}`]: () => ({
      status: 200,
      body: {
        ...state.order,
        events: [
          { status: "received", at: "2026-11-10T08:00:00Z" },
          { status: "confirmed", at: "2026-11-10T08:05:00Z" },
        ],
      },
    }),
    [`GET /v1/orders/${ID}/chat`]: () => ({ status: 200, body: CLOSED_CHAT }),
    [`GET /v1/orders/${ID}/cash-receipts`]: () => ({ status: 200, body: { items: [] } }),
    [`GET /v1/tracking/${CODE}`]: () => ({
      status: 200,
      body: tracking({ status: state.order.status }),
    }),
  };
  await page.addInitScript(
    (accountId) =>
      localStorage.setItem(
        "fg.mock.session",
        JSON.stringify({
          accountId,
          userId: accountId,
          role: null,
          kind: "customer",
          contract: null,
          phoneVerified: true,
          maskedPhone: "+216 55 ••• 456",
        }),
      ),
    ACCOUNT_ID,
  );
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const key = `${request.method()} ${url.pathname}`;
    state.calls.push({
      method: request.method(),
      path: url.pathname,
      search: url.searchParams,
      headers: request.headers(),
      body: request.postData() ? JSON.parse(request.postData()!) : null,
    });
    const handler = on[key] ?? defaults[key];
    if (!handler) {
      state.unexpected.push(key);
      return route.fulfill({
        status: 501,
        headers: offContract(
          "501 'not faked by this spec' fallback: the test fails on state.unexpected",
        ),
      });
    }
    const reply = handler(state.calls[state.calls.length - 1]!);
    if (reply === "abort") return route.abort("failed");
    return route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
    });
  });
  return {
    state,
    calls: (key: string) => state.calls.filter((c) => `${c.method} ${c.path}` === key),
  };
}

const dialog = (page: Page) => page.getByRole("dialog");

test("C02: the list reads GET /v1/orders and shows the order from the API", async ({ page }) => {
  const api = await fakeApi(page);
  await page.goto("/fr/compte/commandes");
  await expect(page.getByRole("link", { name: new RegExp(CODE) }).first()).toBeVisible();
  await expect(page.getByText("Sami Test").first()).toBeVisible();
  await expect(page.getByText("12,500 TND").first()).toBeVisible();
  expect(api.calls("GET /v1/orders").length).toBeGreaterThan(0);
  expect(api.state.unexpected).toEqual([]);
});

test("C02: an empty account shows the empty state", async ({ page }) => {
  await fakeApi(page, {
    "GET /v1/orders": () => ({ status: 200, body: { items: [], next_cursor: null } }),
  });
  await page.goto("/fr/compte/commandes");
  await expect(page.getByRole("link", { name: "Commander" }).first()).toBeVisible();
});

test("C02: a server error shows the retry view, not the server text", async ({ page }) => {
  await fakeApi(page, { "GET /v1/orders": () => ({ status: 500, body: err("INTERNAL_ERROR") }) });
  await page.goto("/fr/compte/commandes");
  await expect(page.getByRole("button", { name: "Réessayer" })).toBeVisible();
  await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
});

test("C03: the detail reads the order by id and the timeline from the public tracking", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await expect(page.getByText("Sami Test").first()).toBeVisible();
  // CMD-06: the button downloads the order's slip from the API, in the page's language.
  await expect(page.getByRole("link", { name: "Bon de commande", exact: true })).toHaveAttribute(
    "href",
    `/v1/orders/${ID}/slip?lang=fr`,
  );
  expect(api.calls("GET /v1/orders")[0]?.search.get("tracking")).toBe(CODE);
  expect(api.calls(`GET /v1/orders/${ID}`)).toHaveLength(1);
  expect(api.calls(`GET /v1/tracking/${CODE}`).length).toBeGreaterThan(0);
  expect(api.state.unexpected).toEqual([]);
});

for (const locale of ["fr", "ar"] as const) {
  test(`CMD-10: C03 in ${locale} names the code on the discount row`, async ({ page }) => {
    const line = (kind: "base" | "discount", millimes: number) => ({
      kind,
      unit_millimes: millimes,
      count: 1,
      millimes,
    });
    await fakeApi(page, {
      [`GET /v1/orders/${ID}`]: () => ({
        status: 200,
        body: {
          ...order({
            promo_code: "BIENVENUE",
            total_millimes: 11_250,
            lines: [line("base", 12_500), line("discount", -1_250)],
          }),
          events: [],
        },
      }),
    });
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/${locale}/compte/commandes/${CODE}`);
    const term = page.locator("main dt", { hasText: "BIENVENUE" });
    await expect(term).toHaveText(locale === "fr" ? "Remise (BIENVENUE)" : "تخفيض (BIENVENUE)");
    await expect(term.locator("bdi")).toHaveAttribute("dir", "ltr");
    await expect(term.locator("xpath=..")).toContainText(/-1[.,]250/);
    expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
    expect(await axe(page), "axe violations").toEqual([]);
  });
}

for (const [locale, night, rain] of [
  ["fr", "Majoration nuit", "Majoration pluie"],
  ["ar", "رسوم إضافية: الليل", "رسوم إضافية: المطر"],
  ["en", "Night surcharge", "Rain surcharge"],
] as const) {
  test(`R207: C03 in ${locale} names each surcharge with its amount, at 360 px`, async ({
    page,
  }) => {
    const line = (kind: "base" | "surcharge", millimes: number) => ({
      kind,
      unit_millimes: millimes,
      count: 1,
      millimes,
    });
    let surcharges: Order["surcharges"] = [
      { code: "night", millimes: 1_100, ceiling_millimes: 2_000 },
      { code: "rain", millimes: 800, ceiling_millimes: 1_500 },
    ];
    await fakeApi(page, {
      [`GET /v1/orders/${ID}`]: () => ({
        status: 200,
        body: {
          ...order({
            total_millimes: 14_400,
            lines: [line("base", 12_500), line("surcharge", 1_900)],
            surcharges,
          }),
          events: [],
        },
      }),
    });
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/${locale}/compte/commandes/${CODE}`);
    const price = page.locator("main section[aria-labelledby='price-title']");
    const row = (name: string) =>
      price.locator("dt", { hasText: name }).locator("xpath=..").first();
    await expect(row(night)).toContainText(/1[.,]100/);
    await expect(row(rain)).toContainText(/0[.,]800/);
    // No lump line beside them, and no ceiling on this page.
    const lump = messages[locale].orders.detail.priceLines.surcharge;
    await expect(price.getByText(lump, { exact: true })).toHaveCount(0);
    await expect(price).not.toContainText(/(?<!\d)2[.,]000|(?<!\d)1[.,]500/);
    expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
    expect(await axe(page), "axe violations").toEqual([]);

    // An order with no name for its surcharge keeps the one line.
    surcharges = undefined;
    await page.reload();
    await expect(row(lump)).toContainText(/1[.,]900/);
    await expect(price).not.toContainText(night);
  });
}

test("R208: C03 shows the tolerance of the parcel's own order (1 kg)", async ({ page }) => {
  const parcel = { ...order().parcels[0]!, weight_measured_g: 4_000, weight_tolerance_g: 1_000 };
  await fakeApi(page, {
    [`GET /v1/orders/${ID}`]: () => ({
      status: 200,
      body: { ...order({ parcels: [parcel] }), events: [] },
    }),
  });
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await expect(page.locator("main")).toContainText("de plus de 1 kg");
});

test("CMD-06: C03 in Arabic links the Arabic slip", async ({ page }) => {
  await fakeApi(page);
  await page.goto(`/ar/compte/commandes/${CODE}`);
  await expect(page.locator("main a[download]")).toHaveAttribute(
    "href",
    `/v1/orders/${ID}/slip?lang=ar`,
  );
});

test("CMD-08: cancel sends accepted_fee and no Idempotency-Key, then shows the canceled order", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    [`POST /v1/orders/${ID}/cancel`]: () => {
      state.order = order({ status: "canceled" });
      return { status: 200, body: { status: "canceled", fee: "none" } };
    },
  });
  const state = api.state;
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await page.getByRole("button", { name: "Annuler la commande" }).click();
  await dialog(page).getByRole("button", { name: "Oui, annuler" }).click();
  await expect(page.getByText("Commande annulée").first()).toBeVisible();
  const post = api.calls(`POST /v1/orders/${ID}/cancel`);
  expect(post).toHaveLength(1);
  expect(post[0]?.body).toEqual({ accepted_fee: "none" });
  expect(post[0]?.headers["idempotency-key"]).toBeUndefined();
});

test("CMD-08: a 409 notCancellable reads the order again and shows its real state", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    [`POST /v1/orders/${ID}/cancel`]: () => {
      api.state.order = order({ status: "picked_up" });
      return {
        status: 409,
        body: err("STATE_CONFLICT", [{ name: "status", reason: "notCancellable" }]),
      };
    },
  });
  await page.goto(`/fr/compte/commandes/${CODE}`);
  const reads = () => api.calls(`GET /v1/orders/${ID}`).length;
  await page.getByRole("button", { name: "Annuler la commande" }).click();
  const before = reads();
  await dialog(page).getByRole("button", { name: "Oui, annuler" }).click();
  await expect(page.getByRole("button", { name: "Annuler la commande" })).toHaveCount(0);
  await expect.poll(reads).toBeGreaterThan(before);
  await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
});

test("GH-151: the dialog shows the API's fee, posts applies, then shows the stored amount", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    [`POST /v1/orders/${ID}/cancel`]: () => {
      api.state.order = canceledWithFee(7500);
      return { status: 200, body: { status: "canceled", fee: "applies" } };
    },
  });
  api.state.order = order({ status: "assigned", cancel_option: WITH_FEE });
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await openCancel(page);
  await expect(dialog(page)).toContainText("Des frais d'annulation s'appliquent");
  await expect(dialog(page)).toContainText("7,500");
  await confirmCancel(page);
  await expect(page.getByRole("main")).toContainText(/Frais d'annulation\s:\s7,500\sTND/);
  expect(api.calls(`POST /v1/orders/${ID}/cancel`).map((c) => c.body)).toEqual([
    { accepted_fee: "applies", accepted_fee_millimes: 7500 },
  ]);
});

test("GH-151: a 422 feeRequired shows the new fee from one re-read, and waits for a click", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    [`POST /v1/orders/${ID}/cancel`]: (call) => {
      if ((call.body as { accepted_fee: string }).accepted_fee === "none") {
        api.state.order = order({ status: "assigned", cancel_option: WITH_FEE });
        return refused();
      }
      api.state.order = canceledWithFee(7500);
      return { status: 200, body: { status: "canceled", fee: "applies" } };
    },
  });
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await openCancel(page);
  await expect(dialog(page)).toContainText("L'annulation est gratuite");
  await confirmCancel(page);
  await expect(dialog(page)).toContainText("La situation de votre commande a changé");
  await expect(dialog(page)).toContainText("7,500");
  expect(api.calls(`POST /v1/orders/${ID}/cancel`)).toHaveLength(1);
  await confirmCancel(page);
  await expect(page.getByRole("main")).toContainText(/Frais d'annulation\s:\s7,500\sTND/);
  expect(api.calls(`POST /v1/orders/${ID}/cancel`).map((c) => c.body)).toEqual([
    { accepted_fee: "none" },
    { accepted_fee: "applies", accepted_fee_millimes: 7500 },
  ]);
});

test("GH-151: after a 422, Garder then reopening shows the new fee and posts applies (RV-37)", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    [`POST /v1/orders/${ID}/cancel`]: (call) => {
      if ((call.body as { accepted_fee: string }).accepted_fee === "none") {
        api.state.order = order({ status: "assigned", cancel_option: WITH_FEE });
        return refused();
      }
      api.state.order = canceledWithFee(7500);
      return { status: 200, body: { status: "canceled", fee: "applies" } };
    },
  });
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await openCancel(page);
  await confirmCancel(page);
  await expect(dialog(page)).toContainText("7,500");
  await dialog(page).getByRole("button", { name: "Garder la commande" }).click();
  await expect(dialog(page)).toBeHidden();
  await openCancel(page);
  await expect(dialog(page)).toContainText("7,500");
  await expect(dialog(page)).not.toContainText("gratuite");
  await confirmCancel(page);
  await expect(page.getByRole("main")).toContainText(/Frais d'annulation\s:\s7,500\sTND/);
  expect(api.calls(`POST /v1/orders/${ID}/cancel`).map((c) => c.body)).toEqual([
    { accepted_fee: "none" },
    { accepted_fee: "applies", accepted_fee_millimes: 7500 },
  ]);
});

for (const [id, from, to] of [
  ["GH-152 RV-05", 7500, 9000],
  ["T06 R212", 5000, 7000],
] as const) {
  const dt = (millimes: number) =>
    `${Math.floor(millimes / 1000)},${String(millimes % 1000).padStart(3, "0")}`;
  test(`${id}: the fee setting changed since the read: the dialog shows the new amount and posts it after a click`, async ({
    page,
  }) => {
    const api = await fakeApi(page, {
      [`POST /v1/orders/${ID}/cancel`]: (call) => {
        const body = call.body as { accepted_fee: string; accepted_fee_millimes?: number };
        if (body.accepted_fee_millimes !== to) {
          // The setting changed after the page read the order.
          api.state.order = order({
            status: "assigned",
            cancel_option: { option: "withFee", fee_millimes: to },
          });
          return {
            status: 422,
            body: err("RULE_REFUSED", [{ name: "accepted_fee_millimes", reason: "feeRequired" }]),
          };
        }
        api.state.order = canceledWithFee(to);
        return { status: 200, body: { status: "canceled", fee: "applies" } };
      },
    });
    api.state.order = order({
      status: "assigned",
      cancel_option: { option: "withFee", fee_millimes: from },
    });
    await page.goto(`/fr/compte/commandes/${CODE}`);
    await openCancel(page);
    await expect(dialog(page)).toContainText(dt(from));
    await confirmCancel(page);
    await expect(dialog(page)).toContainText("La situation de votre commande a changé");
    await expect(dialog(page)).toContainText(dt(to));
    expect(api.calls(`POST /v1/orders/${ID}/cancel`)).toHaveLength(1);
    await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
    await confirmCancel(page);
    await expect(page.getByRole("main")).toContainText("Commande annulée");
    expect(api.calls(`POST /v1/orders/${ID}/cancel`).map((c) => c.body)).toEqual([
      { accepted_fee: "applies", accepted_fee_millimes: from },
      { accepted_fee: "applies", accepted_fee_millimes: to },
    ]);
  });
}

test("GH-152 RV-05 RV-37: after a refused amount, Garder then reopening shows the new amount, not the stale one, and posts it", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    [`POST /v1/orders/${ID}/cancel`]: (call) => {
      const body = call.body as { accepted_fee: string; accepted_fee_millimes?: number };
      if (body.accepted_fee_millimes !== 9000) {
        // The setting went from 7500 to 9000 after the page read the order.
        api.state.order = order({
          status: "assigned",
          cancel_option: { option: "withFee", fee_millimes: 9000 },
        });
        return {
          status: 422,
          body: err("RULE_REFUSED", [{ name: "accepted_fee_millimes", reason: "feeRequired" }]),
        };
      }
      api.state.order = canceledWithFee(9000);
      return { status: 200, body: { status: "canceled", fee: "applies" } };
    },
  });
  api.state.order = order({ status: "assigned", cancel_option: WITH_FEE });
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await openCancel(page);
  await expect(dialog(page)).toContainText("7,500");
  await confirmCancel(page);
  await expect(dialog(page)).toContainText("9,000");
  await dialog(page).getByRole("button", { name: "Garder la commande" }).click();
  await expect(dialog(page)).toBeHidden();
  await openCancel(page);
  await expect(dialog(page)).toContainText("9,000");
  await expect(dialog(page)).not.toContainText("7,500");
  await confirmCancel(page);
  await expect(page.getByRole("main")).toContainText("Commande annulée");
  expect(api.calls(`POST /v1/orders/${ID}/cancel`).map((c) => c.body)).toEqual([
    { accepted_fee: "applies", accepted_fee_millimes: 7500 },
    { accepted_fee: "applies", accepted_fee_millimes: 9000 },
  ]);
});

test("GH-151: after a failed pickup the dialog names no amount and posts backOfficeDecides", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    [`POST /v1/orders/${ID}/cancel`]: () => {
      api.state.order = order({
        status: "canceled",
        cancel: { at: "2026-11-10T09:00:00Z", fee: "backOfficeDecides", fee_millimes: null },
        cancel_option: { option: "none", fee_millimes: null },
      });
      return { status: 200, body: { status: "canceled", fee: "backOfficeDecides" } };
    },
  });
  api.state.order = order({
    status: "pickup_failed",
    cancel_option: { option: "mayHaveFee", fee_millimes: null },
  });
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await openCancel(page);
  await expect(dialog(page)).toContainText(
    "Des frais de déplacement peuvent s'appliquer selon les CGV",
  );
  await expect(dialog(page)).toContainText("C'est Apex Delivery qui décide.");
  await expect(dialog(page)).not.toContainText("TND");
  await confirmCancel(page);
  await expect(page.getByRole("main")).toContainText("Commande annulée");
  expect(api.calls(`POST /v1/orders/${ID}/cancel`).map((c) => c.body)).toEqual([
    { accepted_fee: "backOfficeDecides" },
  ]);
});

// T43 R505: the travel fees of the failed pickups, apart from the cancellation fee, for every option that lets the customer cancel.
for (const [option, fee, travel, expected] of [
  ["free", null, 5200, "Aucuns frais d'annulation"],
  ["withFee", 7500, 5200, "Des frais d'annulation s'appliquent"],
  ["mayHaveFee", null, 5200, "C'est Apex Delivery qui décide."],
] as const) {
  test(`T43 R505 CMD-08: ${option} shows the travel fees apart, and posts what it posted before`, async ({
    page,
  }) => {
    const api = await fakeApi(page, {
      [`POST /v1/orders/${ID}/cancel`]: () => ({ status: 500, body: err("INTERNAL_ERROR") }),
    });
    api.state.order = order({
      status: option === "mayHaveFee" ? "pickup_failed" : "assigned",
      cancel_option: { option, fee_millimes: fee, travel_fees_millimes: travel },
    });
    await page.goto(`/fr/compte/commandes/${CODE}`);
    await openCancel(page);
    await expect(dialog(page)).toContainText(expected);
    await expect(dialog(page)).toContainText(
      /frais de déplacement peuvent rester à payer pour une collecte impossible\s:\s5,200\sTND/,
    );
    await expect(dialog(page)).not.toContainText("L'annulation est gratuite");
    await confirmCancel(page);
    await expect.poll(() => api.calls(`POST /v1/orders/${ID}/cancel`).length).toBe(1);
    expect(api.calls(`POST /v1/orders/${ID}/cancel`)[0]!.body).toEqual(
      option === "withFee"
        ? { accepted_fee: "applies", accepted_fee_millimes: 7500 }
        : { accepted_fee: option === "free" ? "none" : "backOfficeDecides" },
    );
  });
}

test("T43 R505 CMD-08: with no travel fee the free cancel says free and names nothing", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.order = order({
    cancel_option: { option: "free", fee_millimes: null, travel_fees_millimes: 0 },
  });
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await openCancel(page);
  await expect(dialog(page)).toContainText("L'annulation est gratuite");
  await expect(dialog(page)).not.toContainText("déplacement");
});

test("T43 R505 RV-28: a travel fee the API does not send is said as unknown, with no amount", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.order = order({ cancel_option: { option: "free", fee_millimes: null } });
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await openCancel(page);
  await expect(dialog(page)).toContainText("Des frais de déplacement peuvent rester dus");
  await expect(dialog(page)).not.toContainText("TND");
});

for (const [locale, button] of [
  ["fr", "Annuler la commande"],
  ["ar", null],
] as const) {
  test(`T43 R505 the cancel dialog with travel fees in ${locale} at 360 px: no horizontal scroll, axe`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    const api = await fakeApi(page);
    api.state.order = order({
      status: "assigned",
      cancel_option: { option: "withFee", fee_millimes: 7500, travel_fees_millimes: 5200 },
    });
    await page.goto(`/${locale}/compte/commandes/${CODE}`);
    await (
      button
        ? page.getByRole("button", { name: button })
        : page.getByRole("button", { name: "إلغاء الطلب" })
    ).click();
    await expect(dialog(page)).toContainText("5.200".replace(".", locale === "fr" ? "," : "."));
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page)).toEqual([]);
  });
}

test("GH-151: the confirmation page shows the API's fee, then the stored amount", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    [`POST /v1/orders/${ID}/cancel`]: () => {
      api.state.order = canceledWithFee(7500);
      return { status: 200, body: { status: "canceled", fee: "applies" } };
    },
  });
  api.state.order = order({ status: "assigned", cancel_option: WITH_FEE });
  await page.goto(`/fr/commander/confirmation?n=${CODE}`);
  await openCancel(page);
  await expect(dialog(page)).toContainText("7,500");
  await confirmCancel(page);
  await expect(page.getByRole("main")).toContainText(/Frais d'annulation\s:\s7,500\sTND/);
});

test("S5 N1 (GH-159): C03 says fragile, and a canceled order does not read 0 parcel", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.order = order({ fragile: true });
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await expect(page.getByText("1 colis, fragile").filter({ visible: true })).toHaveCount(1);

  const canceled = await fakeApi(page);
  canceled.state.order = order({
    status: "canceled",
    cancel: { at: "2026-11-10T09:00:00Z", fee: "none", fee_millimes: null },
    cancel_option: { option: "none", fee_millimes: null },
    parcels: [{ ...order().parcels[0]!, status: "canceled" }],
  });
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await expect(
    page
      .getByText(/\b1 colis\b/)
      .filter({ visible: true })
      .first(),
  ).toBeVisible();
  await expect(page.getByText(/\b0 colis\b/)).toHaveCount(0);
});

test("S2: a 401 on the list sends the client to sign-in, with the page to come back to", async ({
  page,
}) => {
  await fakeApi(page, { "GET /v1/orders": () => ({ status: 401, body: err("AUTH_REQUIRED") }) });
  await page.goto("/fr/compte/commandes");
  await page.waitForURL(/\/fr\/connexion\?next=%2Fcompte%2Fcommandes/);
});

test("S2 (GH-159): the guard leaves first, then the cancel answers 401: one next, the order page", async ({
  page,
}) => {
  await fakeApi(page);
  // The cancel answer is held: the account guard sends the page to sign-in before it arrives.
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let asked: () => void = () => {};
  const cancelAsked = new Promise<void>((resolve) => (asked = resolve));
  await page.route(`**/v1/orders/${ID}/cancel`, async (route) => {
    asked();
    await held;
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify(err("AUTH_REQUIRED")),
    });
  });
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await page.getByRole("button", { name: "Annuler la commande" }).click();
  await dialog(page).getByRole("button", { name: "Oui, annuler" }).click();
  await cancelAsked;
  // The session goes away: the guard redirects (client side, so the cancel call is still pending).
  await page.evaluate(() => {
    localStorage.removeItem("fg.mock.session");
    window.dispatchEvent(new StorageEvent("storage", { key: "fg.mock.session" }));
  });
  await page.waitForURL(/\/fr\/connexion\?next=/);
  // The held answer is now a 401: wait for it to reach the page (and the page to go quiet), then
  // read the URL. No fixed delay.
  let loads = 0;
  page.on("request", (request) => {
    if (loadsSignIn(request)) loads += 1;
  });
  const answered = page.waitForResponse((r) => r.url().includes(`/v1/orders/${ID}/cancel`));
  release();
  await answered;
  await page.waitForLoadState("networkidle");
  const url = new URL(page.url());
  expect(url.pathname).toBe("/fr/connexion");
  expect(url.searchParams.get("next")).toBe(`/compte/commandes/${CODE}`);
  expect(url.search.match(/next=/g)).toHaveLength(1);
  // The person may already be typing: the late answer never loads the page again.
  expect(loads).toBe(0);
});

test("GH-141: a 401 on a filtered list keeps the filters in the page to come back to", async ({
  page,
}) => {
  await fakeApi(page, { "GET /v1/orders": () => ({ status: 401, body: err("AUTH_REQUIRED") }) });
  await page.goto("/fr/compte/commandes?statut=livrees&q=Sami");
  await page.waitForURL(
    /\/fr\/connexion\?next=%2Fcompte%2Fcommandes%3Fstatut%3Dlivrees%26q%3DSami$/,
  );
});

test("SUI-01: /suivi reads GET /v1/tracking/{number}; the URL stays the source of truth", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await page.goto(`/fr/suivi?n=${CODE.toLowerCase()}`);
  await expect(page.getByText("Tunis")).toBeVisible();
  expect(api.calls(`GET /v1/tracking/${CODE}`).length).toBeGreaterThan(0);
  await expect(page.locator("input").first()).toHaveValue(CODE);
});

for (const [name, outcomes, badge, sentence] of [
  ["a failed delivery", ["delivery_failed"], "Remise ratée", "Nous n'avons pas pu livrer"],
  ["a parcel going back", ["returning"], "Retour", "Le colis repart chez l'expéditeur"],
] as const)
  test(`SUI-01 R503: /suivi says ${name}, and gives no arrival time`, async ({ page }) => {
    await fakeApi(page, {
      [`GET /v1/tracking/${CODE}`]: () => ({
        status: 200,
        body: tracking({ status: "in_transit", parcel_outcomes: outcomes }),
      }),
    });
    await page.goto(`/fr/suivi?n=${CODE}`);
    const result = page.locator("main [aria-live=polite]");
    await expect(result.getByText(badge, { exact: true })).toBeVisible();
    await expect(result).toContainText(sentence);
    await expect(result).not.toContainText("Arrivée estimée");
    await expect(result).not.toContainText("Votre livraison est en cours");
  });

test("SUI-01: a 404 is the not-found message, a 500 says tracking is unavailable", async ({
  page,
}) => {
  await fakeApi(page, {
    [`GET /v1/tracking/${CODE}`]: () => ({ status: 404, body: err("NOT_FOUND") }),
    "GET /v1/tracking/FG-7K4M-2QXP": () => ({ status: 500, body: err("INTERNAL_ERROR") }),
  });
  await page.goto(`/fr/suivi?n=${CODE}`);
  await expect(
    page
      .getByText("Numéro introuvable")
      .or(page.getByText(/introuvable/i))
      .first(),
  ).toBeVisible();
  await page.goto("/fr/suivi?n=FG-7K4M-2QXP");
  await expect(page.getByText("Suivi momentanément indisponible")).toBeVisible();
});

test("SUI-01 (S5): Try again on the same number asks the API again", async ({ page }) => {
  let hits = 0;
  const api = await fakeApi(page, {
    [`GET /v1/tracking/${CODE}`]: () =>
      ++hits === 1
        ? { status: 500, body: err("INTERNAL_ERROR") }
        : { status: 200, body: tracking() },
  });
  await page.goto(`/fr/suivi?n=${CODE}`);
  await expect(page.getByText("Suivi momentanément indisponible")).toBeVisible();
  await page.getByRole("button", { name: "Suivre" }).click();
  await expect(page.getByText("Tunis")).toBeVisible();
  expect(api.calls(`GET /v1/tracking/${CODE}`)).toHaveLength(2);
});

test("CMD-08 (S3): a server error on cancel keeps the alert and reads the order again", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    [`POST /v1/orders/${ID}/cancel`]: () => {
      // The cancel went through on the server, but the answer was an error.
      api.state.order = order({ status: "canceled" });
      return { status: 500, body: err("INTERNAL_ERROR") };
    },
  });
  await page.goto(`/fr/compte/commandes/${CODE}`);
  await page.getByRole("button", { name: "Annuler la commande" }).click();
  const reads = () => api.calls(`GET /v1/orders/${ID}`).length;
  const before = reads();
  await dialog(page).getByRole("button", { name: "Oui, annuler" }).click();
  await expect.poll(reads).toBeGreaterThan(before);
  await expect(page.getByText("Commande annulée").first()).toBeVisible();
});

test("SUI-01 GH-272: the ETA of a promise at midnight (Standard) says the end of the day before, not 00 h 00", async ({
  page,
}) => {
  await fakeApi(page, {
    // 23:00 UTC in winter = 00:00 on 6 March 2030 in Tunis
    [`GET /v1/tracking/${CODE}`]: () => ({
      status: 200,
      body: tracking({ status: "picked_up", eta_at: "2030-03-05T23:00:00.000Z" }),
    }),
  });
  await page.goto(`/fr/suivi?n=${CODE}`);
  // GH-617: that midnight is the end of 5 March.
  await expect(page.locator("main p.font-display")).toHaveText("Avant la fin du 5 mars 2030");
  await expect(page.locator("main")).not.toContainText(/00\s*h\s*00/);
});

test("SUI-01 GH-272: the ETA of a promise today shows the time only", async ({ page }) => {
  const eta = new Date().toISOString();
  await fakeApi(page, {
    [`GET /v1/tracking/${CODE}`]: () => ({
      status: 200,
      body: tracking({ status: "picked_up", eta_at: eta }),
    }),
  });
  await page.goto(`/fr/suivi?n=${CODE}`);
  await expect(page.locator("main p.font-display")).toContainText(/\d{2}\s*h\s*\d{2}/);
  await expect(page.locator("main p.font-display")).not.toContainText(/20\d\d/);
});

test("SUI-01 GH-272: a null ETA (not picked up yet) says when the time comes, no placeholder", async ({
  page,
}) => {
  await fakeApi(page, {
    [`GET /v1/tracking/${CODE}`]: () => ({ status: 200, body: tracking({ eta_at: null }) }),
  });
  await page.goto(`/fr/suivi?n=${CODE}`);
  await expect(page.getByText("L'heure sera indiquée une fois le colis collecté.")).toBeVisible();
  await expect(page.locator("main")).not.toContainText("[HEURE]");
});
