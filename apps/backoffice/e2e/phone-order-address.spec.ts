import { expect, test, type Page } from "@playwright/test";
import { CENTRE, routeTiles } from "@fastgo/config/e2e/tiles";
import { LOCALES, VIEWPORTS, checkPage, watchCsp } from "./helpers";
import { MERCHANT, QUOTE, ZONE_BARDO, ZONE_LAC } from "./phone-order-fixtures";
import {
  aside,
  calculate,
  calls,
  create,
  fillOrder,
  findCaller,
  label,
  readyToCreate,
  region,
  setup,
  terms,
  type Options,
} from "./phone-order-setup";
import { onToday } from "./today";

// CMD-02 BO-04 D8 (A04): the address search, the pin on the street map and the handover code line of the phone order.

const PLACE = {
  name: "Avenue Habib Bourguiba",
  area: "Tunis",
  text: "Avenue Habib Bourguiba, Tunis",
  pin: CENTRE,
  zone_id: ZONE_LAC,
};
const inZone = (zone: string) => ({ status: "in_zone", zone_id: zone, services: ["standard"] });

type Answer = { status?: number; body: unknown };
/** Answers `path` in place of the shared fake, when `answer` resolves; every body sent is kept. */
async function answers(page: Page, path: string, answer: (n: number) => Answer | Promise<Answer>) {
  const sent: unknown[] = [];
  await page.route(`**${path}`, async (route) => {
    sent.push(route.request().postDataJSON());
    const { status = 200, body } = await answer(sent.length - 1);
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  });
  return sent;
}
const gate = () => {
  let open = () => {};
  const closed = new Promise<void>((resolve) => (open = resolve));
  return { closed, open };
};

async function start(page: Page, options: Options & { tiles?: boolean; locale?: string } = {}) {
  await onToday(page);
  const api = await setup(page, options);
  if (options.tiles !== false) await routeTiles(page);
  await page.goto(`/${options.locale ?? "fr"}/commandes/nouvelle`);
  return api;
}

const pickup = (page: Page) => region(page, "Collecte");
const delivery = (page: Page) => region(page, "Livraison");
const street = (page: Page) => label(pickup(page), "Adresse de collecte");
const zone = (page: Page) => label(pickup(page), "Délégation");
const map = (scope: ReturnType<typeof region>) => scope.getByTestId("street-map");
const pin = (scope: ReturnType<typeof region>) => scope.getByTestId("map-pin");
const price = (page: Page) => aside(page).getByText("8,330 TND");

async function ready(scope: ReturnType<typeof region>) {
  await expect(map(scope)).toHaveAttribute("data-ready", "");
}
async function clickMap(scope: ReturnType<typeof region>, dx = 0, dy = 0) {
  await ready(scope);
  const box = (await map(scope).boundingBox())!;
  await map(scope).click({ position: { x: box.width / 2 + dx, y: box.height / 2 + dy } });
}

test("CMD-02 D8 picked places set street, pin and délégation; quote and order carry the pins, no zone_id", async ({
  page,
}) => {
  const api = await start(page);
  const searched = await answers(page, "/v1/address-searches", () => ({
    body: { available: true, suggestions: [PLACE] },
  }));
  const checked = await answers(page, "/v1/zone-checks", () => ({ body: inZone(ZONE_LAC) }));
  await fillOrder(page);
  for (const [scope, name] of [
    [pickup(page), "Adresse de collecte"],
    [delivery(page), "Adresse de livraison"],
  ] as const) {
    await ready(scope);
    await label(scope, name).fill("");
    await label(scope, name).pressSequentially("Bourguiba");
    await scope.getByRole("option", { name: /Avenue Habib Bourguiba/ }).click();
    await expect(label(scope, name)).toHaveValue(PLACE.text);
    await expect(pin(scope)).toBeVisible();
    await expect(label(scope, "Délégation")).toHaveValue(ZONE_LAC);
  }
  expect(searched).toContainEqual({ text: "Bourguiba" });
  expect(checked).toContainEqual({ pin: CENTRE });
  expect(page.url()).not.toContain("Bourguiba");

  await calculate(page).click();
  await terms(page).check();
  await create(page).click();
  await expect.poll(() => calls(api, "POST", "/v1/orders").length).toBe(1);
  const quote = calls(api, "POST", "/v1/quotes")[0]!.body as Record<string, unknown>;
  const order = calls(api, "POST", "/v1/orders")[0]!.body as Record<string, { address: unknown }>;
  const departure = { text: PLACE.text, landmark: "Près du café", pin: CENTRE };
  const arrival = { text: PLACE.text, landmark: "", pin: CENTRE };
  expect([quote.departure, quote.arrival]).toEqual([departure, arrival]);
  expect([order.sender!.address, order.recipient!.address]).toEqual([departure, arrival]);
});

test("CMD-02 R201 a pin placed by a click decides the délégation; out of zone is said", async ({
  page,
}) => {
  await start(page);
  let served = true;
  const checked = await answers(page, "/v1/zone-checks", (n) => ({
    body:
      n === 0 || served
        ? inZone(n === 0 ? ZONE_BARDO : ZONE_LAC)
        : { status: "out_of_zone", zone_id: null, services: [] },
  }));
  await findCaller(page);
  await zone(page).selectOption(ZONE_BARDO);
  await clickMap(pickup(page));
  await expect(zone(page)).toHaveValue(ZONE_LAC);
  expect(checked[1]).toEqual({ pin: expect.any(Object) });
  await expect(pickup(page).getByText("Adresse desservie.")).toBeVisible();

  served = false;
  await clickMap(pickup(page), 60, 30);
  await expect(pickup(page).getByText("Cette adresse n'est pas encore desservie.")).toBeVisible();
  await expect(zone(page)).toHaveValue("");
});

for (const without of ["the search off", "a search refused (429)", "no tile file"] as const) {
  test(`CMD-02 D8 with ${without} the order goes on with the street and the délégation`, async ({
    page,
  }) => {
    const api = await start(page, { tiles: without !== "no tile file" });
    if (without === "a search refused (429)")
      await answers(page, "/v1/address-searches", () => ({ status: 429, body: {} }));
    await readyToCreate(page);
    if (without === "no tile file")
      await expect(pickup(page).getByText(/La carte n'est pas disponible/)).toBeVisible();
    await expect(pickup(page).locator("[role=listbox] [role=option]")).toHaveCount(0);
    await create(page).click();
    await expect.poll(() => calls(api, "POST", "/v1/orders").length).toBe(1);
    const order = calls(api, "POST", "/v1/orders")[0]!.body as { sender: { address: unknown } };
    expect(order.sender.address).toEqual({
      text: "Avenue Habib Bourguiba",
      landmark: "Près du café",
      zone_id: ZONE_LAC,
    });
  });
}

test("CMD-02 when the map's own code cannot be fetched, the form stays and says so", async ({
  page,
}) => {
  await page.route("**/_next/static/**/*.js", async (route) => {
    const response = await route.fetch();
    // The chunk of the map, told by a word of its own code.
    if ((await response.text()).includes("cooperativeGestures")) return route.abort();
    return route.fulfill({ response });
  });
  const api = await start(page);
  await readyToCreate(page);
  await expect(page.getByText("La carte n'est pas disponible pour le moment.")).toHaveCount(2);
  await create(page).click();
  await expect.poll(() => calls(api, "POST", "/v1/orders").length).toBe(1);
});

test("CMD-02 D8 what is typed while a search or a zone check is late is kept", async ({ page }) => {
  await start(page);
  const search = gate();
  const check = gate();
  const searched = await answers(page, "/v1/address-searches", async () => {
    await search.closed;
    return { body: { available: true, suggestions: [PLACE] } };
  });
  await answers(page, "/v1/zone-checks", async () => {
    await check.closed;
    return { body: inZone(ZONE_LAC) };
  });
  await findCaller(page);
  await street(page).pressSequentially("Avenue");
  await expect.poll(() => searched.length).toBe(1);
  await street(page).pressSequentially(" de Paris");
  await clickMap(pickup(page));
  await label(delivery(page), "Nom du destinataire").fill("Rim A.");
  await street(page).fill("Avenue de Paris 4");
  search.open();
  check.open();
  await expect(zone(page)).toHaveValue(ZONE_LAC);
  await expect(street(page)).toHaveValue("Avenue de Paris 4");
  await expect(label(delivery(page), "Nom du destinataire")).toHaveValue("Rim A.");
});

test("CMD-02 D8 the zone answer of a pin keeps the price, a moved pin clears it", async ({
  page,
}) => {
  const api = await start(page);
  const check = gate();
  await answers(page, "/v1/zone-checks", async (n) => {
    // The délégations picked by hand answer at once, the pin's check waits.
    if (n === 2) await check.closed;
    return { body: inZone(ZONE_LAC) };
  });
  await fillOrder(page);
  await clickMap(pickup(page));
  await calculate(page).click();
  await expect(price(page)).toBeVisible();
  check.open();
  await expect(pickup(page).getByText("Adresse desservie.")).toBeVisible();
  await expect(price(page)).toBeVisible();
  expect(calls(api, "POST", "/v1/quotes")).toHaveLength(1);

  await pin(pickup(page)).press("ArrowRight");
  await expect(price(page)).toHaveCount(0);
});

test("CMD-02 R202 on a frozen form the map changes nothing and the retry sends the same bytes", async ({
  page,
}) => {
  const api = await start(page, {
    create: (n) => (n === 0 ? "abort" : { status: 422, body: { error: { fields: [] } } }),
  });
  const checked = await answers(page, "/v1/zone-checks", () => ({ body: inZone(ZONE_LAC) }));
  await fillOrder(page);
  await clickMap(pickup(page));
  // Told once the map has stopped moving to the pin.
  await expect(pickup(page).getByTestId("pin-placed")).toContainText("Repère placé");
  await calculate(page).click();
  await terms(page).check();
  await create(page).click();
  const retry = aside(page).getByRole("button", { name: "Réessayer" });
  await expect(retry).toBeEnabled();

  // Where the marker is inside its map: the page may scroll.
  const marker = async () => {
    const at = (await pin(pickup(page)).boundingBox())!;
    const frame = (await map(pickup(page)).boundingBox())!;
    return [Math.round(at.x - frame.x), Math.round(at.y - frame.y)];
  };
  const before = await marker();
  const sent = checked.length;
  await map(pickup(page)).scrollIntoViewIfNeeded();
  const box = (await map(pickup(page)).boundingBox())!;
  await page.mouse.click(box.x + box.width / 4, box.y + box.height / 4);
  await pin(pickup(page)).evaluate((element: HTMLElement) => element.focus());
  await expect(pin(pickup(page))).not.toBeFocused();
  await page.keyboard.press("ArrowRight");
  // Longer than the delay after which a key move is told.
  await page.waitForTimeout(700);
  expect(await marker()).toEqual(before);
  expect(checked).toHaveLength(sent);

  await retry.click();
  await expect.poll(() => calls(api, "POST", "/v1/orders").length).toBe(2);
  const [first, second] = calls(api, "POST", "/v1/orders");
  expect(JSON.stringify(second!.body)).toBe(JSON.stringify(first!.body));
  expect(second!.headers["idempotency-key"]).toBe(first!.headers["idempotency-key"]);
});

test("CMD-02 BO-04 with no customer yet, a click on the map places nothing", async ({ page }) => {
  await start(page);
  const checked = await answers(page, "/v1/zone-checks", () => ({ body: inZone(ZONE_LAC) }));
  await ready(pickup(page));
  await map(pickup(page)).scrollIntoViewIfNeeded();
  const box = (await map(pickup(page)).boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(300);
  await expect(pin(pickup(page))).toHaveCount(0);
  expect(checked).toEqual([]);
});

const quoted = (threshold: number | null): Options => ({
  quote: { status: 201, body: { ...QUOTE, code_value_threshold_millimes: threshold } },
});
const codeLine = (page: Page) => aside(page).getByText(/Un code sera demandé au destinataire/);

test("D8 R401 no code line at the threshold, one above it", async ({ page }) => {
  await start(page, { ...quoted(100_000), tiles: false });
  await fillOrder(page);
  const value = region(page, "Colis et service").getByLabel(/^Valeur déclarée/);
  await value.fill("100");
  await calculate(page).click();
  await expect(price(page)).toBeVisible();
  await expect(codeLine(page)).toHaveCount(0);
  await value.fill("100,001");
  await calculate(page).click();
  await expect(codeLine(page)).toHaveText(
    "Un code sera demandé au destinataire à la remise : la valeur déclarée dépasse 100,000 TND.",
  );
});

test("D8 R401 with no threshold, no code line for a declared value", async ({ page }) => {
  await start(page, { ...quoted(null), tiles: false });
  await fillOrder(page);
  await region(page, "Colis et service")
    .getByLabel(/^Valeur déclarée/)
    .fill("5000");
  await calculate(page).click();
  await expect(price(page)).toBeVisible();
  await expect(codeLine(page)).toHaveCount(0);
});

test("D8 R401 a parcel with an amount to collect has the code line of the amount", async ({
  page,
}) => {
  await start(page, {
    ...quoted(100_000),
    customer: { status: 200, body: MERCHANT },
    tiles: false,
  });
  await fillOrder(page);
  await region(page, "Colis et service")
    .getByLabel(/^Valeur déclarée/)
    .fill("500");
  await region(page, "Colis et service")
    .getByLabel(/^Contre-remboursement/)
    .fill("45");
  await calculate(page).click();
  await expect(codeLine(page)).toHaveText(
    "Un code sera demandé au destinataire à la remise : l'envoi a un montant à encaisser.",
  );
});

test("CMD-02 #438 the open map, its worker and a pin break no rule of the policy", async ({
  page,
}) => {
  const violations = await watchCsp(page);
  await start(page);
  const worker = page.waitForEvent("worker");
  await findCaller(page);
  await clickMap(pickup(page));
  await expect(pin(pickup(page))).toBeVisible();
  expect((await worker).url()).toContain("maplibre");
  expect(violations).toEqual([]);
});

test("FE-02 BO-04 the service cards say the delays of the settings, in words", async ({ page }) => {
  await start(page);
  const service = region(page, "Colis et service");
  await expect(service).toContainText("Moins de 12 h après l'enlèvement");
  await expect(service).toContainText("Dans la journée");
  await expect(service).not.toContainText("{");
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`CMD-02 A04 with the map and a pin in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await start(page, { locale: locale.code });
      await page.locator("input[type=tel]").first().fill("20 123 456");
      await page.locator("main form").first().getByRole("button").click();
      await expect(page.locator("#po-order > fieldset:not([disabled])")).toBeVisible();
      const first = page.getByTestId("street-map").first();
      await expect(first).toHaveAttribute("data-ready", "");
      await first.click();
      await expect(page.getByTestId("map-pin")).toBeVisible();
      await checkPage(page, locale);
    });
  }
}
