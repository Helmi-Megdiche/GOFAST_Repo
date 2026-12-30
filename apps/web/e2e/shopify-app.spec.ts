import type { Page } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { axe, LOCALES, noOverflow, shot, VIEWPORTS, watchCspViolations } from "./helpers";
import { expect, test } from "./texts";

/**
 * PRO-08: the page of the app inside the Shopify admin. App Bridge and /v1 are stubbed: the answers
 * are typed by the contract, the API itself is tested on its own side.
 */

type Schemas = components["schemas"];
type Shop = Schemas["ShopifyShop"];
type Order = Schemas["ShopifyOrder"];

const SHOP = "demo.myshopify.com";
const QUERY = `shop=${SHOP}&host=YWRtaW4&embedded=1&hmac=abc&id_token=a.b.c`;
const AT = "2026-12-20T08:00:00.000Z";

const SETTINGS: Schemas["ShopifySettings"] = {
  automatic: true,
  pickup_address: "12 rue de Test",
  pickup_landmark: "",
  pickup_city: "La Marsa",
  pickup_days: [1, 2, 3, 4, 5, 6],
  pickup_from: "09:00",
  pickup_to: "18:00",
  lead_hours: 2,
  service: "standard",
  parcel_type: "small",
  payment_mode: "cashPickup",
  default_weight_g: 1000,
  cod_payment_name: "Cash on Delivery (COD)",
  notify_customer: false,
};
const CONNECTION = { company_name: "Boutique Test", mode: "test" as const, key_last4: "1a2b" };

/** As Shopify numbers its orders. Built, or lint reads the text as a colour. */
const no = (n: number) => `${"#"}${1000 + n}`;

const order = (n: number, changes: Partial<Order>): Order => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  name: no(n),
  state: "sent",
  reason: null,
  city: null,
  test: false,
  tracking_number: null,
  tracking_url: null,
  status: null,
  total_millimes: null,
  cod_millimes: null,
  weight_price: null,
  canceled_in_shop: false,
  data_requested_at: null,
  changed_at: AT,
  ...changes,
});

const delivery = {
  status: "in_transit" as const,
  tracking_number: "FG-TEST-0001",
  tracking_url: "https://example.com/suivi/FG-TEST-0001",
  total_millimes: 8000,
  cod_millimes: 48500,
};

const ORDERS: Order[] = [
  order(1, delivery),
  order(2, { state: "waiting", reason: "manual" }),
  order(3, { state: "refused", reason: "phone" }),
  order(4, { state: "refused", reason: "recipient.city:outOfZone" }),
  order(5, { state: "refused", reason: "unknown" }),
  order(6, {
    ...delivery,
    status: "picked_up",
    weight_price: {
      status: "pending",
      previous_total_millimes: 8000,
      total_millimes: 11000,
      asked_at: AT,
      answered_at: null,
    },
  }),
  order(7, { ...delivery, canceled_in_shop: true, data_requested_at: AT }),
  order(8, { state: "waiting", reason: "notPaid" }),
];

const zone = (name: string, nameAr: string) => ({
  id: name,
  name,
  name_ar: nameAr,
  name_en: name,
  governorate: "Tunis",
});
const SERVICES = {
  offers: [],
  parcel_types: [],
  extras: [],
  forbidden_objects: null,
  terms: { quote_validity_minutes: 15, claim_report_delay_hours: 48, claim_answer_hours: 48 },
  zones: [zone("La Marsa", "المرسى"), zone("Le Bardo", "باردو")],
};

type Call = { method: string; path: string; body: unknown; authorization: string | null };

/** The API and App Bridge of one shop. `shop` and `orders` are what the next read answers. */
async function stub(
  page: Page,
  start: { shop?: Partial<Shop>; orders?: Order[]; bridge?: boolean } = {},
) {
  const state = {
    shop: { shop: SHOP, connection: CONNECTION, settings: SETTINGS, ...start.shop } as Shop,
    orders: start.orders ?? ORDERS,
    calls: [] as Call[],
  };
  await page.route("https://cdn.shopify.com/**", (route) =>
    start.bridge === false
      ? route.abort()
      : route.fulfill({
          contentType: "application/javascript",
          body: 'let n = 0; window.shopify = { idToken: async () => "token-" + ++n };',
        }),
  );
  await page.route("**/v1/services", (route) => route.fulfill({ json: SERVICES }));
  await page.route("**/v1/shopify/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace("/v1/shopify/", "");
    const method = request.method();
    const body = request.postDataJSON() as Record<string, unknown> | null;
    state.calls.push({
      method,
      path,
      body,
      authorization: (await request.allHeaders()).authorization ?? null,
    });
    const refuse = (status: number, name: string, reason: string) =>
      route.fulfill({
        status,
        json: {
          error: {
            code: "RULE_REFUSED",
            message: "x",
            trace_id: "t",
            fields: [{ name, reason }],
          },
        },
      });
    if (path === "shop") return route.fulfill({ json: state.shop });
    if (path === "orders")
      return route.fulfill({ json: { items: state.orders, next_cursor: null } });
    if (path === "connection") {
      if (method === "PUT" && body?.api_key !== "fg_test_right")
        return refuse(422, "api_key", "unknownKey");
      state.shop = { ...state.shop, connection: method === "PUT" ? CONNECTION : null };
      return route.fulfill({ json: state.shop });
    }
    if (path === "settings") {
      state.shop = { ...state.shop, settings: body as Schemas["ShopifySettings"] };
      return route.fulfill({ json: state.shop });
    }
    const [, id, action] = path.split("/");
    const found = state.orders.find((item) => item.id === id)!;
    if (action === "send") {
      const next: Order = { ...found, state: "queued", reason: null };
      state.orders = state.orders.map((item) => (item.id === id ? next : item));
      return route.fulfill({ json: next });
    }
    const price = {
      ...found.weight_price!,
      status: body?.decision === "accept" ? ("accepted" as const) : ("refused" as const),
      answered_at: AT,
    };
    state.orders = state.orders.map((item) =>
      item.id === id ? { ...item, weight_price: price } : item,
    );
    return route.fulfill({ json: price });
  });
  return state;
}

const main = (page: Page) => page.locator("main");
const card = (page: Page, name: string) => page.getByRole("article", { name });
const open = (page: Page, locale = "fr", query = QUERY) => page.goto(`/${locale}/shopify?${query}`);
const sent = (state: { calls: Call[] }) => state.calls.filter((call) => call.method !== "GET");

test("PRO-08: what Shopify opens goes to the admin's language, with headers for its frame", async ({
  request,
}) => {
  const first = await request.get(`/shopify?${QUERY}&locale=ar-TN`, { maxRedirects: 0 });
  expect(first.status()).toBe(307);
  expect(first.headers().location).toContain(`/ar/shopify?${QUERY}&locale=ar-TN`);
  for (const response of [first, await request.get(`/fr/shopify?${QUERY}`)]) {
    const headers = response.headers();
    expect(headers["content-security-policy"]).toContain(
      "frame-ancestors https://demo.myshopify.com https://admin.shopify.com",
    );
    expect(headers["content-security-policy"]).toContain(
      "script-src 'self' 'unsafe-inline' https://cdn.shopify.com",
    );
    expect(headers["content-security-policy"]).toContain(
      "connect-src 'self' https://cdn.shopify.com",
    );
    expect(headers["x-frame-options"]).toBeUndefined();
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(headers["set-cookie"] ?? "").not.toContain("NEXT_LOCALE");
  }
  const other = await request.get("/en/shopify?shop=evil.tn");
  expect(other.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
  const site = await request.get("/fr/suivi?shop=demo.myshopify.com");
  expect(site.headers()["x-frame-options"]).toBe("DENY");
  expect(site.headers()["content-security-policy"]).not.toContain("shopify");
});

test("PRO-08: App Bridge is in the served head, the first script that blocks", async ({
  request,
}) => {
  const html = await (await request.get(`/fr/shopify?${QUERY}`)).text();
  expect(html).toContain('<meta name="shopify-api-key" content="fake-shopify-client-id"');
  const blocking = [...html.matchAll(/<script\b[^>]*>/g)]
    .map((match) => match[0])
    .filter((tag) => !/\s(async|defer|nomodule)\b|type="(module|application)/i.test(tag));
  expect(blocking[0]).toBe('<script src="https://cdn.shopify.com/shopifycloud/app-bridge.js">');
  expect(html.indexOf(blocking[0]!)).toBeLessThan(html.indexOf("</head>"));
  expect(await (await request.get("/fr")).text()).not.toContain("app-bridge");
});

test("PRO-08: a wrong key is refused, the right one connects", async ({ page }) => {
  const csp = watchCspViolations(page);
  const state = await stub(page, { shop: { connection: null, settings: null } });
  await open(page);
  await expect(main(page).getByRole("link", { name: "API et webhooks" })).toHaveAttribute(
    "target",
    "_blank",
  );
  const key = main(page).locator('input[type="password"]');
  await key.fill("fg_test_wrong");
  await main(page).getByRole("button", { name: "Connecter", exact: true }).click();
  await expect(main(page)).toContainText("refuse la clé");
  await key.fill("fg_test_right");
  await main(page).getByRole("button", { name: "Connecter", exact: true }).click();
  await expect(main(page).getByRole("heading", { name: "Boutique Test" })).toBeVisible();
  await expect(main(page)).toContainText("Aucune commande n'est livrée ni facturée");
  expect(sent(state).map((call) => call.body)).toEqual([
    { api_key: "fg_test_wrong" },
    { api_key: "fg_test_right" },
  ]);
  const tokens = state.calls.map((call) => call.authorization);
  expect(new Set(tokens).size).toBe(tokens.length);
  expect(tokens.every((token) => /^Bearer token-\d+$/.test(token!))).toBe(true);
  expect(csp).toEqual([]);
});

test("PRO-08: the first settings start from the proposed values", async ({ page }) => {
  const state = await stub(page, { shop: { settings: null } });
  await open(page);
  const save = main(page).getByRole("button", { name: "Enregistrer" });
  await save.click();
  await expect(main(page)).toContainText("il faut l'adresse d'enlèvement");
  await main(page)
    .getByRole("textbox", { name: "Adresse d'enlèvement" })
    .fill(SETTINGS.pickup_address);
  await main(page)
    .getByRole("combobox", { name: "Délégation d'enlèvement" })
    .selectOption("La Marsa");
  await save.click();
  await expect(main(page)).toContainText("Réglages enregistrés.");
  expect(sent(state).map((call) => call.body)).toEqual([SETTINGS]);
  await expect(main(page)).toContainText("Commandes");
});

test("PRO-08: the list puts first what needs somebody, each in words", async ({ page }) => {
  await stub(page);
  await open(page);
  await expect(page.getByRole("article").locator("h3")).toHaveText(
    [2, 3, 4, 5, 6, 7, 1, 8].map(no),
  );
  await expect(card(page, no(3))).toContainText("8 chiffres");
  await expect(card(page, no(8))).toContainText("paiement dans Shopify");
  await expect(card(page, no(8)).getByRole("button")).toHaveCount(0);
  await expect(card(page, no(1))).toContainText("En route");
  await expect(card(page, no(1)).getByRole("link", { name: "FG-TEST-0001" })).toHaveAttribute(
    "href",
    delivery.tracking_url,
  );
  await expect(card(page, no(1))).toContainText("48,500");
  await expect(card(page, no(7))).toContainText("demande à voir ses données");
  await expect(card(page, no(7)).getByRole("link", { name: /Annuler dans/ })).toHaveAttribute(
    "href",
    "/fr/pro/commandes",
  );
});

test("PRO-08: send, send again, choose the délégation, send once checked", async ({ page }) => {
  const state = await stub(page);
  await open(page);
  await card(page, no(2))
    .getByRole("button", { name: /^Envoyer à/ })
    .click();
  await expect(card(page, no(2))).toContainText("En attente d'envoi");
  await card(page, no(3)).getByRole("button", { name: "Renvoyer" }).click();
  await expect(card(page, no(3))).toContainText("En attente d'envoi");
  await card(page, no(4)).getByRole("button", { name: "Renvoyer" }).click();
  await expect(card(page, no(4))).toContainText("Choisissez d'abord la délégation.");
  await card(page, no(4)).getByRole("combobox").selectOption("Le Bardo");
  await card(page, no(4)).getByRole("button", { name: "Renvoyer" }).click();
  await expect(card(page, no(4))).toContainText("En attente d'envoi");
  await card(page, no(5)).getByRole("button", { name: "J'ai vérifié, renvoyer" }).click();
  await expect(card(page, no(5))).toContainText("En attente d'envoi");
  expect(sent(state).map((call) => call.body)).toEqual([
    { checked: false },
    { checked: false },
    { checked: false, city: "Le Bardo" },
    { checked: true },
  ]);
});

test("PRO-08: after a lost send, the order is read again", async ({ page }) => {
  const state = await stub(page);
  await page.route("**/v1/shopify/orders/*/send", (route) => {
    // The server took it; only the answer is lost.
    state.orders = state.orders.map((item) =>
      item.reason === "manual" ? { ...item, state: "queued", reason: null } : item,
    );
    return route.abort();
  });
  await open(page);
  await card(page, no(2))
    .getByRole("button", { name: /^Envoyer à/ })
    .click();
  await expect(card(page, no(2))).toContainText("En attente d'envoi");
});

test("PRO-08 R208: the new price is accepted", async ({ page }) => {
  const state = await stub(page);
  await open(page);
  await expect(card(page, no(6))).toContainText("8,000");
  await card(page, no(6))
    .getByRole("button", { name: /^Accepter/ })
    .click();
  await expect(card(page, no(6)).getByRole("button", { name: /^Accepter/ })).toHaveCount(0);
  expect(sent(state).map((call) => call.body)).toEqual([
    { decision: "accept", total_millimes: 11000 },
  ]);
});

test("PRO-08 R208: refusing the new price is confirmed first", async ({ page }) => {
  const state = await stub(page);
  await open(page);
  await card(page, no(6)).getByRole("button", { name: "Refuser", exact: true }).click();
  expect(sent(state)).toEqual([]);
  await page.locator("dialog[open]").getByRole("button", { name: "Refuser le prix" }).click();
  await expect(card(page, no(6))).toContainText("Nouveau prix refusé");
  expect(sent(state).map((call) => call.body)).toEqual([
    { decision: "refuse", total_millimes: 11000 },
  ]);
});

test("PRO-08: disconnecting is confirmed, then the key is asked again", async ({ page }) => {
  const state = await stub(page);
  await open(page);
  await main(page).getByRole("button", { name: "Déconnecter la boutique" }).click();
  await page.locator("dialog[open]").getByRole("button", { name: "Revenir" }).click();
  expect(sent(state)).toEqual([]);
  await main(page).getByRole("button", { name: "Déconnecter la boutique" }).click();
  await page.locator("dialog[open]").getByRole("button", { name: "Déconnecter" }).click();
  await expect(main(page).locator('input[type="password"]')).toBeVisible();
  expect(sent(state).map((call) => call.method)).toEqual(["DELETE"]);
});

test("PRO-08: a lost read offers to try again, and an empty shop says so", async ({ page }) => {
  await stub(page, { orders: [] });
  await page.route("**/v1/shopify/shop", (route) => route.abort(), { times: 1 });
  await open(page);
  await main(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(main(page)).toContainText("Aucune commande pour le moment.");
});

test("PRO-08: a blocked App Bridge is said plainly", async ({ page }) => {
  const state = await stub(page, { bridge: false });
  await open(page);
  await expect(main(page)).toContainText("bloqueur de publicité");
  expect(state.calls).toEqual([]);
});

test("PRO-08: opened outside Shopify, the page says where to open it", async ({ page }) => {
  await stub(page, { bridge: false });
  await open(page, "fr", "");
  await expect(main(page)).toContainText("Ouvrez cette page depuis Shopify");
});

for (const locale of [...LOCALES, { code: "en", dir: "ltr" } as const]) {
  for (const viewport of VIEWPORTS) {
    test(`PRO-08: the page ${locale.code} ${viewport.width}px, ready and to connect, axe, no overflow`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const state = await stub(page);
      await open(page, locale.code);
      await expect(page.locator("html")).toHaveAttribute("dir", locale.dir);
      await expect(page.getByRole("article")).toHaveCount(ORDERS.length);
      await page.evaluate(() => document.fonts.ready);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page)).toEqual([]);
      const name = `shopify-ready-${locale.code}-${viewport.width}`;
      await shot(page, `${name}-light`);
      await page.emulateMedia({ colorScheme: "dark" });
      await shot(page, `${name}-dark`);
      state.shop = { ...state.shop, connection: null };
      await page.reload();
      await expect(page.locator('input[type="password"]')).toBeVisible();
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page)).toEqual([]);
    });
  }
}

test("PRO-08: /pro/api leads to the steps of the Shopify app", async ({ page }) => {
  await page.goto("/fr/connexion");
  await page.getByRole("textbox", { name: "Téléphone ou e-mail" }).fill("+216 71 000 012");
  await page.locator('input[name="password"]').fill("fastgo-demo-2026");
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).not.toHaveURL(/\/connexion/);
  await page.goto("/fr/pro/api");
  await main(page).getByRole("link", { name: "Connecter Shopify" }).click();
  await expect(main(page).getByRole("link", { name: /App Store/ })).toHaveAttribute(
    "href",
    "https://apps.shopify.com/fake-app",
  );
  expect(await axe(page)).toEqual([]);
});
