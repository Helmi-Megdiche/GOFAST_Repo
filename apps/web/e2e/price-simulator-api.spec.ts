import { type Page, type Route } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { expect, test } from "./contract";
import { apiError } from "./contract-fixtures";
import { axe, noOverflow, shot, VIEWPORTS } from "./helpers";
import { funnelReply, mapCatalog, quoteFor, ZONES } from "./funnel-api";

/**
 * FE-10: the price simulator of /services on the api adapter. Every /v1 call is answered here; the
 * amounts are odd on purpose, so a price computed in the browser would be seen. Fake data only.
 */

type QuoteRequest = components["schemas"]["QuoteRequest"];
type Reply = { status: number; body?: unknown };

const TOTAL = 23_417;

async function fakeApi(page: Page) {
  const state = {
    quotes: [] as QuoteRequest[],
    /** The next answers of POST /v1/quotes, in order; then the default. */
    next: [] as (Reply | Promise<Reply>)[],
    catalog: [] as Reply[],
  };
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const key = `${request.method()} ${new URL(request.url()).pathname}`;
    const raw = request.postData();
    const body: unknown = raw ? JSON.parse(raw) : null;
    let reply: Reply | undefined;
    if (key === "GET /v1/services")
      reply = state.catalog.shift() ?? { status: 200, body: mapCatalog() };
    else if (key === "POST /v1/quotes") {
      state.quotes.push(body as QuoteRequest);
      reply = (await state.next.shift()) ?? {
        status: 201,
        body: quoteFor(body as QuoteRequest, { total: TOTAL }),
      };
    } else reply = funnelReply(key, body) ?? undefined;
    await route.fulfill({
      status: reply?.status ?? 501,
      contentType: "application/json",
      body: JSON.stringify(reply?.body ?? {}),
    });
  });
  return state;
}

const simulator = (page: Page) => page.locator("#simulateur");
const departure = (page: Page) => simulator(page).locator('select[name="departure"]');
const arrival = (page: Page) => simulator(page).locator('select[name="arrival"]');
const weight = (page: Page) => simulator(page).locator('input[name="weight"]');
const submit = (page: Page) => simulator(page).locator('button[type="submit"]');
const estimate = (page: Page) => simulator(page).getByTestId("estimate");

/** Opens the page and waits for the catalog, which only a hydrated page reads. */
async function open(page: Page, locale = "fr") {
  await page.goto(`/${locale}/services`);
  await expect(departure(page).locator("optgroup")).toHaveCount(4);
}

async function fill(page: Page) {
  await departure(page).selectOption(ZONES.tunis);
  await arrival(page).selectOption(ZONES.marsa);
  await weight(page).fill("2,5");
}

const WORDS = {
  fr: { title: "Estimer un prix", estimated: "Prix estimé", order: "Commander" },
  ar: { title: "احسب تقديرًا للسعر", estimated: "السعر التقديري", order: "اطلب" },
  en: { title: "Estimate a price", estimated: "Estimated price", order: "Order" },
} as const;

for (const locale of ["fr", "ar", "en"] as const) {
  test(`FE-10 R204 ${locale}: the server's price with every line, at 1440 and 360`, async ({
    page,
  }) => {
    const api = await fakeApi(page);
    for (const viewport of VIEWPORTS) {
      await page.setViewportSize(viewport);
      await open(page, locale);
      await expect(
        simulator(page).getByRole("heading", { name: WORDS[locale].title }),
      ).toBeVisible();
      await fill(page);
      await submit(page).click();
      await expect(simulator(page).getByText(WORDS[locale].estimated)).toBeVisible();
      await expect(estimate(page)).toContainText(/23[.,]417/);
      // R204: the nine lines, vat and stamp without an amount.
      await expect(simulator(page).locator("dl").first().locator("dt")).toHaveCount(9);
      await page.evaluate(() => document.fonts.ready);
      expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
      await shot(page, `FE-10-services-${locale}-${viewport.width}`);
      expect(await axe(page), "axe violations").toEqual([]);
    }
    expect(api.quotes).toHaveLength(2);
  });
}

test("FE-10: at 360 px the shipment type and the weight are stacked", async ({ page }) => {
  await fakeApi(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await open(page, "en");
  const type = await page.locator('#simulateur select[name="parcelType"]').boundingBox();
  const weight = await page.locator('#simulateur input[name="weight"]').boundingBox();
  expect(weight!.y).toBeGreaterThan(type!.y + type!.height);
});

test("FE-10 the body sent: two délégations by name and id, one parcel, no pin, no code", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await open(page);
  await fill(page);
  await submit(page).click();
  await expect(estimate(page)).toBeVisible();
  expect(api.quotes).toEqual([
    {
      service: "standard",
      parcel_type: "small",
      parcels: [{ weight_g: 2500 }],
      packaging: false,
      fragile: false,
      declared_value_millimes: null,
      departure: { text: "Bab Bhar", landmark: "", zone_id: ZONES.tunis },
      arrival: { text: "La Marsa", landmark: "", zone_id: ZONES.marsa },
    },
  ]);
  const panel = simulator(page);
  await expect(panel.getByText("TTC")).toHaveCount(0);
  await expect(panel.getByText(/garanti/)).toHaveCount(0);
  await expect(panel.getByText("tant que le colis n'est pas pesé")).toBeVisible();
  await expect(panel.getByText("avant que vous confirmiez la commande")).toBeVisible();
  // R504, R505: the fees that may be added, as the review step says them.
  await expect(panel.getByText("Frais de retour")).toBeVisible();
  await expect(panel.getByText(/5,300/)).toBeVisible();
  await expect(panel.getByText(/5,200/)).toBeVisible();
});

test("FE-10 R207: each surcharge is named with its amount and ceiling", async ({ page }) => {
  const api = await fakeApi(page);
  api.next.push({
    status: 201,
    body: quoteFor(
      {
        service: "standard",
        parcel_type: "small",
        parcels: [{ weight_g: 2500 }],
        packaging: false,
        fragile: false,
        departure: { text: "Bab Bhar", landmark: "", zone_id: ZONES.tunis },
        arrival: { text: "La Marsa", landmark: "", zone_id: ZONES.marsa },
      },
      { surcharges: [{ code: "rain", millimes: 1_313, ceiling_millimes: 3_000 }] },
    ),
  });
  await open(page);
  await fill(page);
  await submit(page).click();
  await expect(
    simulator(page).getByRole("status").filter({ hasText: "Majoration pluie" }),
  ).toContainText(/1,313.*3,000/);
});

test("FE-10 a change of any field takes the price off at once", async ({ page }) => {
  await fakeApi(page);
  await open(page);
  await fill(page);
  const changes = [
    () => departure(page).selectOption(ZONES.marsa),
    () => arrival(page).selectOption(ZONES.tunis),
    () => simulator(page).locator('select[name="parcelType"]').selectOption("medium"),
    () => weight(page).fill("3"),
    () => simulator(page).locator('select[name="service"]').selectOption("express"),
  ];
  for (const change of changes) {
    await submit(page).click();
    await expect(estimate(page)).toBeVisible();
    await change();
    await expect(estimate(page)).toHaveCount(0);
    await expect(simulator(page).getByRole("button", { name: "Commander" })).toHaveCount(0);
  }
});

test("FE-10 an answer for older inputs is dropped", async ({ page }) => {
  const api = await fakeApi(page);
  let answer = (_reply: Reply) => {};
  api.next.push(new Promise<Reply>((resolve) => (answer = resolve)));
  await open(page);
  await fill(page);
  await submit(page).click();
  await expect.poll(() => api.quotes.length).toBe(1);
  await weight(page).fill("4");
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === "/v1/quotes");
  answer({ status: 201, body: quoteFor(api.quotes[0]!, { total: 99_999 }) });
  await (await answered).finished();
  await expect(estimate(page)).toHaveCount(0);
  await submit(page).click();
  await expect(estimate(page)).toContainText("23,417");
});

test("FE-10 missing délégations and a weight that is no weight send nothing", async ({ page }) => {
  const api = await fakeApi(page);
  await open(page);
  await weight(page).fill("abc");
  await submit(page).click();
  await expect(simulator(page).getByText("Choisissez la délégation de cette adresse.")).toHaveCount(
    2,
  );
  await expect(simulator(page).getByText("Indiquez un poids en kg")).toBeVisible();
  await expect(departure(page)).toBeFocused();
  expect(api.quotes).toEqual([]);
});

test("FE-10 refusals: 429, out of zone, failure; the form stays usable", async ({ page }) => {
  const api = await fakeApi(page);
  await open(page);
  await fill(page);

  api.next.push({ status: 429, body: apiError(429) });
  await submit(page).click();
  await expect(simulator(page).getByText("Trop de tentatives")).toBeVisible();
  await expect(estimate(page)).toHaveCount(0);

  api.next.push({
    status: 422,
    body: apiError(422, [{ name: "arrival", reason: "outOfZone" }]),
  });
  await submit(page).click();
  const refusal = simulator(page).getByRole("status").filter({ hasText: "pas encore desservie" });
  await expect(refusal).toContainText("Arrivée");
  await expect(refusal).not.toContainText("Départ");

  api.next.push({ status: 500, body: apiError(500) });
  await submit(page).click();
  await expect(simulator(page).getByRole("alert")).toContainText(
    "Le prix ne peut pas être calculé pour le moment.",
  );
  await expect(simulator(page).getByText("Fake error.")).toHaveCount(0);

  await submit(page).click();
  await expect(estimate(page)).toContainText("23,417");
});

test("FE-10 a catalog that cannot be read is said, with a retry", async ({ page }) => {
  const api = await fakeApi(page);
  api.catalog.push({ status: 500, body: apiError(500) });
  await page.goto("/fr/services");
  await expect(simulator(page).getByRole("alert")).toContainText("La liste des délégations");
  await simulator(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(departure(page).locator("optgroup")).toHaveCount(4);
});

test("FE-10 Commander opens the order with the values", async ({ page }) => {
  await fakeApi(page);
  await open(page);
  await fill(page);
  await submit(page).click();
  await simulator(page).getByRole("button", { name: "Commander" }).click();
  await expect(page).toHaveURL(/\/fr\/commander\/expediteur$/);
  await expect(page.locator("main select").first()).toHaveValue(ZONES.tunis);
  const draft = await page.evaluate(() => JSON.parse(localStorage.getItem("fg.order.draft.v1")!));
  expect(draft.sender.address).toMatchObject({ zoneId: ZONES.tunis, confirmed: false, text: "" });
  expect(draft.recipient.address).toMatchObject({ zoneId: ZONES.marsa, confirmed: false });
  expect(draft.parcel).toMatchObject({ type: "small", count: "1", weights: ["2,5"] });
  expect(draft.service.code).toBe("standard");
  expect(draft.quote).toBeNull();
});

test("FE-10 R205: a price past its validity is taken off and said, and can be asked again", async ({
  page,
}) => {
  await page.clock.install();
  const api = await fakeApi(page);
  await open(page);
  await fill(page);
  await submit(page).click();
  await expect(estimate(page)).toBeVisible();
  await simulator(page).getByRole("button", { name: "Commander" }).focus();
  await page.clock.fastForward("03:00:00");
  await expect(
    simulator(page).getByText("Le prix a expiré, il doit être recalculé."),
  ).toBeVisible();
  await expect(estimate(page)).toHaveCount(0);
  await expect(simulator(page).getByRole("button", { name: "Commander" })).toHaveCount(0);
  await expect(submit(page)).toBeFocused();
  await submit(page).click();
  await expect(estimate(page)).toBeVisible();
  expect(api.quotes).toHaveLength(2);
});
