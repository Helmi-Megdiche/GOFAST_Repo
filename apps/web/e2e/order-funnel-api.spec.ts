import { expect, test, type Page, type Route } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { axe, MORNING, noOverflow, shot, watchCspViolations } from "./helpers";
import {
  chooseStandard,
  fillParcel,
  fillRecipient,
  fillSender,
  payAndAccept,
  start,
  textbox,
  toReview,
  typeAddress,
} from "./flow";
import { catalog, funnelReply, quoteFor, ZONES, type QuoteOptions } from "./funnel-api";

/**
 * GH-158: W11 to W15 on the api adapter (playwright.api.config.ts). Every /v1 call is answered here
 * (the funnel calls by funnel-api.ts). The amounts are unlike the mock's. Fake data only.
 */

type Row = Record<string, unknown>;
type Reply = { status: number; body?: unknown } | "abort";
type QuoteRequest = components["schemas"]["QuoteRequest"];

const NUMBER = "FG-5A1C-0158";

const refused = (
  status: number,
  code: string,
  fields: { name: string; reason: string }[] = [],
) => ({
  status,
  body: { error: { code, message: "SERVER TEXT", fields, trace_id: "tr-e2e" } },
});

async function fakeApi(page: Page) {
  const state = {
    calls: [] as { key: string; body: Row | null; idempotencyKey: string | null }[],
    unexpected: [] as string[],
    /** The next answers of a route, in order; then the default. */
    next: new Map<string, Reply[]>(),
    catalog: catalog(),
    quote: {} as QuoteOptions,
  };
  await page.addInitScript(() => {
    localStorage.setItem(
      "fg.mock.session",
      JSON.stringify({
        accountId: "acc-customer",
        userId: "acc-customer",
        role: null,
        kind: "customer",
        contract: null,
        phoneVerified: true,
        maskedPhone: "+216 ** *** 000",
      }),
    );
  });
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const key = `${request.method()} ${path}`;
    const raw = request.postData();
    const body = raw ? (JSON.parse(raw) as Row) : null;
    state.calls.push({ key, body, idempotencyKey: request.headers()["idempotency-key"] ?? null });
    let reply: Reply | undefined = state.next.get(key)?.shift();
    if (!reply) {
      if (key === "GET /v1/services") reply = { status: 200, body: state.catalog };
      else if (key === "POST /v1/quotes")
        reply = { status: 201, body: quoteFor(body as unknown as QuoteRequest, state.quote) };
      else if (key === "GET /v1/me")
        reply = {
          status: 200,
          body: {
            account_id: "acc-customer",
            user_id: "acc-customer",
            kind: "customer",
            role: null,
            contract: null,
            phone_verified: true,
            name: "Nour H.",
            phone: "+21620000000",
            email: null,
            google: false,
            locale: "fr",
            notifications: { sms: true, email: false, offers: false },
          },
        };
      else if (key === "GET /v1/me/addresses" || key === "GET /v1/me/recipients")
        reply = { status: 200, body: [] };
      else if (key === "POST /v1/orders")
        reply = { status: 201, body: { tracking_number: NUMBER } };
      else if (key === "GET /v1/orders")
        reply = { status: 200, body: { items: [], next_cursor: null } };
      else reply = funnelReply(key, body) ?? undefined;
    }
    if (!reply) {
      state.unexpected.push(key);
      reply = { status: 501 };
    }
    if (reply === "abort") return route.abort("failed");
    await route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
    });
  });
  const calls = (key: string) => state.calls.filter((call) => call.key === key);
  const plan = (key: string, ...replies: Reply[]) => state.next.set(key, replies);
  return { state, calls, plan };
}

type Api = Awaited<ReturnType<typeof fakeApi>>;

const main = (page: Page) => page.locator("main");
const validate = (page: Page) => page.getByRole("button", { name: "Valider la commande" });
const radio = (page: Page, name: RegExp) => page.getByRole("radio", { name });
const detail = (page: Page) => main(page).getByRole("complementary", { name: "Détail du prix" });
const quotes = (api: Api) => api.calls("POST /v1/quotes");
const orders = (api: Api) => api.calls("POST /v1/orders");

test("GH-164 R201 W11: a 429 on the zone check shows the limit text, and a retry checks", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.plan("POST /v1/zone-checks", refused(429, "TOO_MANY_ATTEMPTS"));
  await start(page);
  await typeAddress(page, "Adresse de collecte", "Avenue Habib Bourguiba");
  await expect(main(page).getByText("Trop de tentatives, réessayez plus tard.")).toBeVisible();
  await expect(main(page).getByText("SERVER TEXT")).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: /desservie/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Adresse desservie." })).toBeVisible();
});

async function toService(page: Page) {
  await start(page);
  await fillSender(page);
  await fillRecipient(page);
  await fillParcel(page);
  await expect(page).toHaveURL(/\/commander\/service$/);
}

async function review(page: Page) {
  await start(page);
  await toReview(page);
  await payAndAccept(page);
}

test("R204_T01: a whole order, every amount from the API, no pin, one catalog read", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await start(page);
  // No mock suggestion and no map: the address is text and a délégation.
  await textbox(page, "Adresse de collecte").fill("Avenu");
  await expect(main(page).getByText("Suggestions")).toHaveCount(0);
  await expect(main(page).getByRole("application")).toHaveCount(0);
  await toReview(page);

  // The API's total and lines. The mock would show 11,305 for this parcel.
  await expect(detail(page).getByText("12,750").first()).toBeVisible();
  await expect(main(page).getByText("11,305")).toHaveCount(0);
  await expect(detail(page).getByText("Total", { exact: true })).toBeVisible();
  await expect(detail(page).getByText("Total TTC")).toHaveCount(0);
  await expect(detail(page).getByText("[PRIX]")).toHaveCount(2);
  await expect(detail(page).getByText("Majoration", { exact: true })).toBeVisible();
  await expect(detail(page).getByText("zone La Marsa")).toBeVisible();
  await expect(main(page).getByText("Montants d'exemple")).toHaveCount(0);
  // Retry and return fees are the catalog's.
  await expect(main(page).getByText("5,300")).toBeVisible();
  await expect(main(page).getByText("Gratuit")).toBeVisible();

  await payAndAccept(page);
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation\?n=FG-/);

  expect(api.calls("GET /v1/services")).toHaveLength(1);
  expect(quotes(api).map((call) => call.body?.service)).toEqual(["express", "standard"]);
  const sent = JSON.stringify(api.state.calls.map((call) => call.body));
  expect(sent).not.toContain('"pin"');
  expect(orders(api)).toHaveLength(1);
  expect(orders(api)[0]!.body).toMatchObject({
    accepted_total_millimes: 12_750,
    sender: { address: { text: "Avenue Habib Bourguiba", zone_id: ZONES.tunis } },
    recipient: { address: { text: "Rue Ibn Khaldoun", zone_id: ZONES.marsa } },
  });
  expect(api.state.unexpected).toEqual([]);
});

test("W14: going back and forth asks no new quote", async ({ page }) => {
  const api = await fakeApi(page);
  await toService(page);
  await chooseStandard(page);
  await page.getByRole("button", { name: "Retour" }).click();
  await expect(page).toHaveURL(/\/commander\/colis$/);
  await page.getByRole("button", { name: "Continuer" }).click();
  await expect(radio(page, /Express/)).toBeEnabled();
  await expect(radio(page, /Standard/)).toBeEnabled();
  expect(quotes(api)).toHaveLength(2);
});

test("another delivery délégation after a quote is priced again and sent", async ({ page }) => {
  const api = await fakeApi(page);
  await review(page);
  await page.goto("/fr/commander/destinataire");
  await page.getByLabel("Délégation").selectOption(ZONES.tunis);
  await expect(page.getByRole("status").filter({ hasText: "Adresse desservie." })).toBeVisible();
  await page.goto("/fr/commander/verification");
  // The old price does not stand for the new address.
  await expect(page).toHaveURL(/\/commander\/service$/);
  await expect(radio(page, /Standard/)).toBeEnabled();
  await page.getByRole("button", { name: "Vérifier ma commande" }).click();
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
  expect(quotes(api).at(-1)!.body).toMatchObject({ arrival: { zone_id: ZONES.tunis } });
  expect(orders(api)[0]!.body).toMatchObject({
    recipient: { address: { zone_id: ZONES.tunis } },
  });
});

test("W14: Programmée is not in the catalog, packaging comes from the catalog", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await start(page);
  await fillSender(page);
  await fillRecipient(page);
  await expect(page).toHaveURL(/\/commander\/colis$/);
  // W13: the lowest "from" price of the catalog.
  await expect(main(page).getByText("11,800")).toBeVisible();
  await page.getByRole("checkbox", { name: "Emballage GOFAST (par colis)" }).check();
  await fillParcel(page);
  await expect(radio(page, /Programmée/)).toBeDisabled();
  await expect(radio(page, /Programmée/)).toHaveAccessibleName(/Pas encore disponible\./);
  await expect(radio(page, /Express/)).toBeDisabled();
  await expect(radio(page, /Express/)).toHaveAccessibleName(/avec l'emballage GOFAST/);
  // 12,750 and 2,300 of packaging.
  await expect(radio(page, /Standard/)).toHaveAccessibleName(/15,050/);
  expect(quotes(api).map((call) => call.body?.service)).toEqual(["standard"]);
});

test("W13: fragile with no fee cannot be ticked, and a ticked draft cannot continue", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.catalog = catalog({
    extras: [{ code: "fragile", fee_millimes: null }],
    offers: catalog().offers.map((offer) => ({ ...offer, from_price_millimes: null })),
  });
  await start(page);
  await fillSender(page);
  await fillRecipient(page);
  await expect(page).toHaveURL(/\/commander\/colis$/);
  const fragile = page.getByRole("checkbox", { name: /Colis fragile/ });
  await expect(fragile).toBeDisabled();
  await expect(fragile).toHaveAccessibleName(/Pas encore disponible\./);
  // No "from" price in the catalog: no amount at all.
  await expect(main(page).getByText(/Dès/)).toHaveCount(0);

  // A draft that already has it ticked: never removed silently.
  await page.evaluate(() => {
    const draft = JSON.parse(localStorage.getItem("fg.order.draft.v1")!) as {
      parcel: Record<string, unknown>;
    };
    draft.parcel.fragile = true;
    localStorage.setItem("fg.order.draft.v1", JSON.stringify(draft));
  });
  await page.reload();
  await expect(fragile).toBeChecked();
  await expect(fragile).toBeEnabled();
  await page.getByRole("radio", { name: /Petit colis/ }).check();
  await textbox(page, "Poids estimé (kg)").fill("2");
  await textbox(page, "Contenu").fill("Vêtements");
  await page.getByRole("button", { name: "Continuer" }).click();
  await expect(fragile).toBeFocused();
  await expect(page).toHaveURL(/\/commander\/colis$/);
  await fragile.click();
  await page.getByRole("button", { name: "Continuer" }).click();
  await expect(page).toHaveURL(/\/commander\/service$/);
});

test("R201_T04: an out-of-zone délégation goes to W17 before any quote", async ({ page }) => {
  const api = await fakeApi(page);
  await start(page);
  await fillSender(page, undefined, "Route de Sousse, km 40");
  await expect(page).toHaveURL(/\/commander\/hors-zone$/);
  expect(quotes(api)).toHaveLength(0);
});

test("a quote that calls an address unconfirmed asks for its délégation again", async ({
  page,
}) => {
  const api = await fakeApi(page);
  const unconfirmed = refused(422, "RULE_REFUSED", [
    { name: "arrival", reason: "addressUnconfirmed" },
  ]);
  api.plan("POST /v1/quotes", unconfirmed, unconfirmed);
  await start(page);
  await fillSender(page);
  await fillRecipient(page);
  await fillParcel(page);
  await expect(page).toHaveURL(/\/commander\/destinataire$/);
  await expect(main(page).getByText("Choisissez la délégation de cette adresse.")).toBeVisible();
  await expect(page.getByLabel("Délégation")).toHaveValue("");
  await expect(textbox(page, "Adresse de livraison")).toHaveValue("Rue Ibn Khaldoun");
});

test("a quote that fails shows no amount and can be asked again", async ({ page }) => {
  const api = await fakeApi(page);
  api.plan("POST /v1/quotes", { status: 500 }, "abort");
  await toService(page);
  const alert = main(page)
    .getByRole("alert")
    .filter({ hasText: "Le prix ne peut pas être calculé" });
  await expect(alert).toBeVisible();
  await expect(radio(page, /Standard/)).toBeDisabled();
  await expect(main(page).getByText(/\d,\d{3}/)).toHaveCount(0);
  await alert.getByRole("button", { name: "Réessayer" }).click();
  await chooseStandard(page);
  await expect(radio(page, /Standard/)).toHaveAccessibleName(/12,750/);
});

test("the délégations cannot be read: a message, then a retry", async ({ page }) => {
  const api = await fakeApi(page);
  api.plan("GET /v1/services", { status: 503 });
  await start(page);
  const alert = main(page).getByRole("alert").filter({ hasText: "La liste des délégations" });
  await expect(alert).toBeVisible();
  await alert.getByRole("button", { name: "Réessayer" }).click();
  await typeAddress(page, "Adresse de collecte", "12 rue de la Liberté");
  await expect(page.getByRole("status").filter({ hasText: "Adresse desservie." })).toBeVisible();
});

for (const [name, answer] of [
  ["404", refused(404, "NOT_FOUND")],
  ["410", refused(410, "QUOTE_EXPIRED")],
] as const) {
  test(`${name} on the order: old and new price, a new click, a new key`, async ({ page }) => {
    const api = await fakeApi(page);
    api.plan("POST /v1/orders", answer);
    await review(page);
    api.state.quote = { total: 13_400, id: "99999999-9999-4999-8999-999999999999" };
    await validate(page).click();
    await expect(detail(page).getByText("Le prix a changé : 12,750")).toContainText("13,400");
    expect(orders(api)).toHaveLength(1);
    // Never sent without a new acceptance (the button is aria-disabled but still answers).
    await expect(validate(page)).toHaveAttribute("aria-disabled", "true");
    await validate(page).click({ force: true });
    await expect(
      main(page).getByRole("alert").filter({ hasText: "Acceptez le nouveau prix pour continuer." }),
    ).toBeVisible();
    expect(orders(api)).toHaveLength(1);

    await page.getByRole("button", { name: "Accepter le nouveau prix" }).click();
    await validate(page).click();
    await expect(page).toHaveURL(/\/commander\/confirmation/);
    const [first, second] = orders(api);
    expect(second!.body).toMatchObject({
      quote_id: "99999999-9999-4999-8999-999999999999",
      accepted_total_millimes: 13_400,
    });
    expect(second!.idempotencyKey).not.toBe(first!.idempotencyKey);
  });
}

test("R202: a 500 keeps the key and bytes and says the service did not answer", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.plan("POST /v1/orders", { status: 500 });
  await review(page);
  await validate(page).click();
  await expect(main(page).getByText("Le service n'a pas répondu.")).toBeVisible();
  await expect(main(page).getByText("La connexion a été coupée.")).toHaveCount(0);
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
  const [first, second] = orders(api);
  expect(second!.body).toEqual(first!.body);
  expect(second!.idempotencyKey).toBe(first!.idempotencyKey);
});

test("RV-39: KEY_REUSED on a retry keeps the key, never a new order", async ({ page }) => {
  const api = await fakeApi(page);
  const reused = refused(409, "KEY_REUSED");
  api.plan("POST /v1/orders", "abort", reused, reused);
  await review(page);
  await validate(page).click();
  await expect(main(page).getByText("La connexion a été coupée.")).toBeVisible();
  const retry = page.getByRole("button", { name: "Réessayer" });
  await retry.click();
  await expect(main(page).getByText("Le service n'a pas répondu.")).toBeVisible();
  await retry.click();
  await expect.poll(() => orders(api).length).toBe(3);
  await expect(retry).toBeVisible();
  await expect(validate(page)).toHaveCount(0);
  expect(new Set(orders(api).map((call) => call.idempotencyKey)).size).toBe(1);
  expect(new Set(orders(api).map((call) => JSON.stringify(call.body))).size).toBe(1);
});

test("R205_T05: after 15 minutes on W15 the new price shows and is accepted again", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await review(page);
  api.state.quote = { total: 13_100 };
  await page.clock.fastForward("15:05");
  await expect(detail(page).getByText("Le prix a changé : 12,750")).toContainText("13,100");
  expect(quotes(api)).toHaveLength(3);
  expect(orders(api)).toHaveLength(0);
  await page.getByRole("button", { name: "Accepter le nouveau prix" }).click();
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
  expect(orders(api)[0]!.body).toMatchObject({ accepted_total_millimes: 13_100 });
});

test("W14 left open past 15 minutes asks again: no expired price stays on a card", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await toService(page);
  await chooseStandard(page);
  api.state.quote = { total: 13_100 };
  await page.clock.fastForward("15:05");
  await expect(radio(page, /Standard/)).toHaveAccessibleName(/13,100/);
  await expect(radio(page, /Express/)).toHaveAccessibleName(/13,100/);
  await expect(main(page).getByText("12,750")).toHaveCount(0);
  await expect(radio(page, /Standard/)).toBeChecked();
  expect(quotes(api)).toHaveLength(4);
});

test("a surcharge is named with its amount and ceiling (R207)", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.quote = { surcharge: 900 };
  await toService(page);
  await chooseStandard(page);
  await expect(main(page).getByText(/Majoration pluie de 0,900/)).toContainText("3,000");
});

for (const locale of ["fr", "ar"] as const) {
  test(`${locale} at 360 px: the délégation select, W14 and W15 (axe, no scroll)`, async ({
    page,
  }) => {
    await fakeApi(page);
    await page.setViewportSize({ width: 360, height: 800 });
    await page.clock.install({ time: MORNING });
    await page.goto(`/${locale}/commander/expediteur`);
    const select = main(page)
      .locator("select")
      .filter({ has: page.locator("optgroup") });
    await expect(select.locator("option")).toHaveCount(4);
    await expect(select.locator("optgroup").first()).toHaveAttribute(
      "label",
      locale === "ar" ? "أريانة" : "Ariana",
    );
    const check = async (name: string) => {
      expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
      await shot(page, `api-${name}-${locale}-360`);
      expect(await axe(page), "axe violations").toEqual([]);
    };
    await main(page).locator("input").first().fill("12 rue de la Liberté");
    await select.selectOption(ZONES.tunis);
    await expect(main(page).getByRole("status").first()).not.toBeEmpty();
    await check("w11");

    // A priced draft of this page, for W14 and W15.
    await page.evaluate(
      ([tunis, marsa]) => {
        const draft = JSON.parse(localStorage.getItem("fg.order.draft.v1")!);
        const zoned = (id: string, text: string) => ({
          text,
          landmark: "",
          confirmed: true,
          pin: null,
          zoneId: id,
          zone: { status: "in-zone", services: ["express", "standard"], zone: id },
        });
        const start = "2026-11-04T10:00:00.000Z";
        draft.sender = {
          address: zoned(tunis!, "12 rue de la Liberté"),
          name: "Yasmine K.",
          phone: "+216 20 000 000",
          slot: { id: "s", startUtc: start, endUtc: "2026-11-04T12:00:00.000Z" },
        };
        draft.recipient.address = zoned(marsa!, "Rue Ibn Khaldoun");
        draft.recipient.name = "Amel B.";
        draft.recipient.phone = "+216 50 000 000";
        draft.parcel = { ...draft.parcel, type: "small", weights: ["2"], content: "Vêtements" };
        localStorage.setItem("fg.order.draft.v1", JSON.stringify(draft));
      },
      [ZONES.tunis, ZONES.marsa],
    );
    await page.goto(`/${locale}/commander/service`);
    await expect(main(page).locator("#service-standard")).toBeEnabled();
    await main(page).locator("#service-standard").click();
    await expect(main(page).locator("#service-standard")).toBeChecked();
    await check("w14");
    await page.goto(`/${locale}/commander/verification`);
    await expect(
      main(page)
        .getByText(/12[,.]750/)
        .first(),
    ).toBeVisible();
    await check("w15");
  });
}

test("GH-162: the api-mode order funnel logs no CSP report-only violation", async ({ page }) => {
  const violations = watchCspViolations(page);
  const api = await fakeApi(page);
  await start(page);
  await toReview(page);
  await payAndAccept(page);
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation\?n=FG-/);
  await page.waitForLoadState("networkidle");
  expect(orders(api)).toHaveLength(1);
  expect(violations).toEqual([]);
});
