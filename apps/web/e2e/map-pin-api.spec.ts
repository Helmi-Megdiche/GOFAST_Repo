import { type Page, type Route } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { expect, offContract, test } from "./contract";
import { apiError } from "./contract-fixtures";
import {
  openContact,
  fillParcel,
  chooseStandard,
  payAndAccept,
  start,
  textbox,
  addressBox,
} from "./flow";
import { axe, MORNING, noOverflow, shot, watchCspViolations } from "./helpers";
import { CENTRE, routeTiles } from "@fastgo/config/e2e/tiles";
import { ACCOUNTS, funnelReply, mapOutlines, meFor, orderFor, ZONES } from "./funnel-api";

/**
 * CMD-02 (GH-163): the map pin of W11 and W12 on the api adapter. The tiles are a small cut of the
 * centre of Tunis (e2e/fixtures, © OpenStreetMap contributors, ODbL), answered here with Range, as
 * Caddy does. It has zooms 13 to 15 only, so the views start on a pin there. Fake data only.
 */

type OrderCreate = components["schemas"]["OrderCreate"];
type Body = Record<string, unknown>;
type Pin = { x: number; y: number };

const DRAFT_KEY = "fg.order.draft.v1";
const UNAVAILABLE =
  "La carte n'est pas disponible pour le moment. Un agent confirmera l'adresse avec vous.";

async function setup(page: Page, { tiles = true } = {}) {
  const calls: { key: string; body: Body | null }[] = [];
  const unexpected: string[] = [];
  const outside: string[] = [];
  const scripts: Promise<string>[] = [];
  const plan = new Map<string, { status: number; body: unknown }[]>();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!["localhost", "127.0.0.1"].includes(url.hostname) && url.protocol.startsWith("http"))
      outside.push(request.url());
    if (request.url().startsWith("blob:")) outside.push(request.url());
  });
  page.on("response", (response) => {
    if (response.url().endsWith(".js") || response.url().endsWith(".mjs"))
      scripts.push(response.text().catch(() => ""));
  });
  await page.addInitScript((id) => {
    localStorage.setItem(
      "fg.mock.session",
      JSON.stringify({
        accountId: id,
        userId: id,
        role: null,
        kind: "customer",
        contract: null,
        phoneVerified: true,
        maskedPhone: "+216 ** *** 000",
      }),
    );
  }, ACCOUNTS.customer);
  await routeTiles(page, tiles);
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const key = `${request.method()} ${new URL(request.url()).pathname}`;
    const raw = request.postData();
    const body = raw ? (JSON.parse(raw) as Body) : null;
    calls.push({ key, body });
    let reply = plan.get(key)?.shift();
    if (!reply) {
      if (key === "GET /v1/me") reply = { status: 200, body: meFor() };
      else if (key === "GET /v1/me/addresses" || key === "GET /v1/me/recipients")
        reply = { status: 200, body: [] };
      else if (key === "POST /v1/orders")
        reply = { status: 201, body: orderFor(body as unknown as OrderCreate) };
      else if (key === "GET /v1/orders")
        reply = { status: 200, body: { items: [], next_cursor: null } };
      else reply = funnelReply(key, body) ?? undefined;
    }
    if (!reply) unexpected.push(key);
    await route.fulfill({
      status: reply?.status ?? 501,
      contentType: "application/json",
      body: JSON.stringify(reply?.body ?? null),
      headers: reply ? undefined : offContract("a call this spec does not fake"),
    });
  });
  const bodies = (key: string) =>
    calls.filter((call) => call.key === key).map((call) => call.body!);
  return { bodies, plan, unexpected, outside, scripts };
}

const main = (page: Page) => page.locator("main");
const map = (page: Page) => main(page).getByTestId("street-map");
const marker = (page: Page) => main(page).getByTestId("map-pin");
const delegation = (page: Page) => page.getByLabel("Délégation");
const checks = (api: Awaited<ReturnType<typeof setup>>) => api.bodies("POST /v1/zone-checks");

const stored = (page: Page, side: "sender" | "recipient" = "sender") =>
  page.evaluate(
    ([key, who]) => JSON.parse(localStorage.getItem(key!)!)[who!].address,
    [DRAFT_KEY, side],
  ) as Promise<{ pin: Pin | null; zoneId?: string; confirmed: boolean }>;

/** W11 with a saved pin at the fixture's centre: the fixture has no low zoom to start from. */
async function openOnPin(page: Page, pin: Pin = CENTRE) {
  await start(page);
  await addressBox(page, "Adresse de collecte").fill("12 rue de Rome");
  await page.evaluate(
    ([key, at]) => {
      const draft = JSON.parse(localStorage.getItem(key as string)!);
      draft.sender.address = { ...draft.sender.address, pin: at, confirmed: true, zone: null };
      localStorage.setItem(key as string, JSON.stringify(draft));
    },
    [DRAFT_KEY, pin] as const,
  );
  await page.reload();
  await expect(map(page)).toHaveAttribute("data-ready", "");
  await expect(delegation(page)).toHaveValue(ZONES.tunis);
  await expect(marker(page)).toBeVisible();
}

test("CMD-02 R201 W11: a pin placed by click, drag or keys decides the délégation", async ({
  page,
}) => {
  const violations = watchCspViolations(page);
  const api = await setup(page);
  await openOnPin(page);
  expect(checks(api).at(-1)).toEqual({ pin: CENTRE });

  // Click: east of the centre is the fake's La Marsa.
  const box = (await map(page).boundingBox())!;
  await page.mouse.click(box.x + box.width / 2 + 120, box.y + box.height / 2);
  await expect(delegation(page)).toHaveValue(ZONES.marsa);
  const clicked = (await stored(page)).pin!;
  expect(clicked.x).toBeGreaterThan(CENTRE.x);
  expect(String(clicked.x).split(".")[1]!.length).toBeLessThanOrEqual(6);
  expect(checks(api).at(-1)).toEqual({ pin: clicked });
  await expect(main(page).getByTestId("pin-placed")).toHaveText(/^Repère placé( près de .+)?$/);

  // Drag, checked on release.
  const before = checks(api).length;
  const at = (await marker(page).boundingBox())!;
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 100, box.y + box.height / 2, { steps: 8 });
  expect(checks(api)).toHaveLength(before);
  await page.mouse.up();
  await expect(delegation(page)).toHaveValue(ZONES.tunis);
  const dragged = (await stored(page)).pin!;
  expect(dragged.x).toBeLessThan(CENTRE.x);
  expect(checks(api)).toHaveLength(before + 1);

  // Keys: one check, 500 ms after the last one.
  await marker(page).focus();
  for (let i = 0; i < 4; i += 1) await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("ArrowUp");
  await expect.poll(async () => (await stored(page)).pin!.x).toBeGreaterThan(dragged.x);
  await expect.poll(() => checks(api).length).toBe(before + 2);
  expect((await stored(page)).pin!.y).toBeGreaterThan(dragged.y);
  await expect(marker(page)).toBeFocused();

  // Typing keeps the pin; a délégation picked by hand removes it.
  const kept = (await stored(page)).pin;
  await addressBox(page, "Adresse de collecte").fill("14 rue de Rome");
  expect((await stored(page)).pin).toEqual(kept);
  // R209 could confirm an old pin with the new street: the person is asked to look, until the pin moves.
  await expect(main(page).getByTestId("pin-placed")).toHaveText(
    "L'adresse a changé : vérifiez que le repère est toujours au bon endroit.",
  );
  await marker(page).focus();
  await page.keyboard.press("ArrowDown");
  await expect(main(page).getByTestId("pin-placed")).toHaveText(/^Repère placé( près de .+)?$/);

  // Two quick clicks are one pin.
  const beforeDouble = checks(api).length;
  await page.mouse.dblclick(box.x + box.width / 2 + 60, box.y + 40);
  await expect.poll(() => checks(api).length).toBe(beforeDouble + 1);
  // The line is written once the map has settled: a second check would have been sent by then.
  await expect(main(page).getByTestId("pin-placed")).not.toBeEmpty();
  expect(checks(api)).toHaveLength(beforeDouble + 1);
  await delegation(page).selectOption(ZONES.marsa);
  await expect(marker(page)).toHaveCount(0);
  expect((await stored(page)).pin).toBeNull();
  await expect(main(page).getByTestId("map-crosshair")).toBeVisible();
  expect(checks(api).at(-1)).toEqual({ zone_id: ZONES.marsa });

  // The buttons: at the centre, then off again, checked by the délégation.
  await page.getByRole("button", { name: "Placer le repère au centre de la carte" }).click();
  await expect(marker(page)).toBeVisible();
  await expect.poll(async () => (await stored(page)).pin).not.toBeNull();
  await page.getByRole("button", { name: "Retirer le repère" }).click();
  await expect(marker(page)).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Adresse desservie." })).toBeVisible();

  expect(violations).toEqual([]);
  expect(api.outside).toEqual([]);
  expect(api.unexpected).toEqual([]);
});

test("CMD-02 W11: the view follows a délégation picked while the map is still opening", async ({
  page,
}) => {
  await setup(page);
  // No animation: the view is read as soon as it is there.
  await page.emulateMedia({ reducedMotion: "reduce" });
  // The probe answers at once, what the map reads after it is slow.
  let reads = 0;
  await page.route("**/tiles/tunisia.pmtiles", async (route) => {
    reads += 1;
    if (reads > 1) await new Promise((done) => setTimeout(done, 1_500));
    await route.fallback();
  });
  await start(page);
  await addressBox(page, "Adresse de collecte").fill("12 rue de Rome");
  await expect.poll(() => reads).toBeGreaterThan(1);
  await delegation(page).selectOption(ZONES.marsa);
  await expect(map(page)).toHaveAttribute("data-ready", "");
  await page.getByRole("button", { name: "Placer le repère au centre de la carte" }).click();
  const pin = (await stored(page)).pin!;
  const points = mapOutlines()
    .items.find((zone) => zone.id === ZONES.marsa)!
    .outline!.flatMap((polygon) => polygon[0]!);
  const within = (value: number, axis: number) => {
    const all = points.map((point) => point[axis]!);
    expect(value).toBeGreaterThan(Math.min(...all));
    expect(value).toBeLessThan(Math.max(...all));
  };
  within(pin.x, 0);
  within(pin.y, 1);
});

test("CMD-02 R209 W15: quote and order carry both pins and no zone_id; a reload keeps them", async ({
  page,
}) => {
  const api = await setup(page);
  await openOnPin(page);
  await page.reload();
  await expect(marker(page)).toBeVisible();
  expect((await stored(page)).pin).toEqual(CENTRE);
  await openContact(page);
  await textbox(page, "Votre nom").fill("Yasmine K.");
  await textbox(page, "Téléphone").fill("+216 20 000 000");
  await page.getByLabel("Créneau de collecte").selectOption({ index: 1 });
  await page.getByRole("button", { name: "Continuer" }).click();

  await expect(page).toHaveURL(/\/commander\/destinataire$/);
  await addressBox(page, "Adresse de livraison").fill("Rue Ibn Khaldoun");
  await delegation(page).selectOption(ZONES.marsa);
  await expect(map(page)).toHaveAttribute("data-ready", "");
  await page.getByRole("button", { name: "Placer le repère au centre de la carte" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Adresse desservie." })).toBeVisible();
  const arrival = (await stored(page, "recipient")).pin!;
  await textbox(page, "Nom du destinataire").fill("Amel B.");
  await textbox(page, "Téléphone").fill("+216 50 000 000");
  await page.getByRole("button", { name: "Continuer" }).click();
  await fillParcel(page);
  await chooseStandard(page);
  await page.getByRole("button", { name: "Vérifier ma commande" }).click();
  await expect(page).toHaveURL(/\/commander\/verification$/);
  await expect(main(page).getByText("Repère placé sur la carte")).toHaveCount(2);
  await payAndAccept(page);
  await page.getByRole("button", { name: "Valider la commande" }).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);

  const quote = api.bodies("POST /v1/quotes").at(-1)!;
  const order = api.bodies("POST /v1/orders")[0]! as unknown as OrderCreate;
  for (const [address, pin] of [
    [quote.departure, CENTRE],
    [quote.arrival, arrival],
    [order.sender.address, CENTRE],
    [order.recipient.address, arrival],
  ] as const) {
    expect(address).toMatchObject({ pin });
    expect(address).not.toHaveProperty("zone_id");
  }
  expect(api.unexpected).toEqual([]);
});

test("CMD-02 W11: without the tile file there is no map, no MapLibre, and the order goes on", async ({
  page,
}) => {
  const api = await setup(page, { tiles: false });
  await start(page);
  await addressBox(page, "Adresse de collecte").fill("Avenue Habib Bourguiba");
  await delegation(page).selectOption(ZONES.tunis);
  await expect(main(page).getByText(UNAVAILABLE)).toBeVisible();
  await expect(map(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /repère/ })).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  // A name only MapLibre's own code has.
  expect(
    (await Promise.all(api.scripts)).filter((s) => s.includes("REGISTERED_PROTOCOLS")),
  ).toEqual([]);
  await openContact(page);
  await textbox(page, "Votre nom").fill("Yasmine K.");
  await textbox(page, "Téléphone").fill("+216 20 000 000");
  await page.getByLabel("Créneau de collecte").selectOption({ index: 1 });
  await page.getByRole("button", { name: "Continuer" }).click();
  await expect(page).toHaveURL(/\/commander\/destinataire$/);
  expect(checks(api).at(-1)).toEqual({ zone_id: ZONES.tunis });
  expect(api.unexpected).toEqual([]);
});

test("CMD-02 W11: a pin placed before is said and can be taken off when the map is gone", async ({
  page,
}) => {
  await setup(page);
  await openOnPin(page);
  await page.route("**/tiles/tunisia.pmtiles", (route) => route.fulfill({ status: 404, body: "" }));
  await page.reload();
  const remove = page.getByRole("button", { name: "Retirer le repère" });
  await expect(page.getByTestId("street-map")).toHaveCount(0);
  await expect(page.getByText("Repère placé sur la carte")).toBeVisible();
  await remove.click();
  await expect(page.getByText(/^La carte n.est pas disponible/)).toBeVisible();
  await expect(remove).toHaveCount(0);
});

for (const present of [true, false]) {
  test(`CMD-02 W11: at 360 px nothing under the map moves when it ${present ? "opens" : "is missing"}, with a pin to move to the door`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    await setup(page);
    await openOnPin(page);
    await page.evaluate((key) => {
      const draft = JSON.parse(localStorage.getItem(key)!);
      draft.sender.address.suggested = true;
      localStorage.setItem(key, JSON.stringify(draft));
    }, DRAFT_KEY);
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/tiles/tunisia.pmtiles", async (route) => {
      await held;
      await (present ? route.fallback() : route.fulfill({ status: 404, body: "" }));
    });
    await page.reload();
    const under = page.getByLabel("Créneau de collecte");
    const top = () => under.evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
    await expect(main(page).getByTestId("pin-placed")).not.toBeEmpty();
    const before = await top();
    answer();
    if (present) await expect(map(page)).toHaveAttribute("data-ready", "");
    else {
      // O3: no map, no empty box: one line says it, and the form comes up.
      const line = main(page).getByTestId("pin-map-none");
      await expect(line).toBeVisible();
      expect((await line.boundingBox())!.height).toBeLessThanOrEqual(80);
      expect(await top()).toBeLessThan(before - 100);
      return;
    }
    expect(await top()).toBeCloseTo(before, 0);
  });
}

test("CMD-02 R201: a pin out of zone goes to W17", async ({ page }) => {
  const api = await setup(page);
  await openOnPin(page);
  api.plan.set("POST /v1/zone-checks", [
    {
      status: 200,
      body: {
        status: "out_of_zone",
        reason: "outOfZone",
        services: [],
        zone_id: null,
        zone_name: null,
      },
    },
  ]);
  await page.getByRole("button", { name: "Retirer le repère" }).waitFor();
  await marker(page).focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("status").filter({ hasText: "pas encore desservie" })).toBeVisible();
  await expect(delegation(page)).toHaveValue("");
  await openContact(page);
  await textbox(page, "Votre nom").fill("Yasmine K.");
  await textbox(page, "Téléphone").fill("+216 20 000 000");
  await page.getByLabel("Créneau de collecte").selectOption({ index: 1 });
  await page.getByRole("button", { name: "Continuer" }).click();
  await expect(page).toHaveURL(/\/commander\/hors-zone$/);
});

test("CMD-02: a 429 on the pin's check says so, keeps the pin, and a retry checks it", async ({
  page,
}) => {
  const api = await setup(page);
  await openOnPin(page);
  api.plan.set("POST /v1/zone-checks", [
    { status: 429, body: apiError(429, [], "TOO_MANY_ATTEMPTS") },
  ]);
  await page.getByRole("button", { name: "Retirer le repère" }).click();
  await expect(marker(page)).toHaveCount(0);
  api.plan.set("POST /v1/zone-checks", [
    { status: 429, body: apiError(429, [], "TOO_MANY_ATTEMPTS") },
  ]);
  await page.getByRole("button", { name: "Placer le repère au centre de la carte" }).click();
  await expect(main(page).getByText("Trop de tentatives, réessayez plus tard.")).toBeVisible();
  await expect(marker(page)).toBeVisible();
  const pin = (await stored(page)).pin!;
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Adresse desservie." })).toBeVisible();
  expect(checks(api).at(-1)).toEqual({ pin });
});

const SAVED = {
  id: "0b6f7f0e-1111-4222-8333-444455550001",
  label: "Bureau",
  text: "12 rue de Rome",
  landmark: "Porte bleue",
  pin: CENTRE,
};

test("CMD-02 R201 W11: a saved address gives its pin back, and its zone is checked once", async ({
  page,
}) => {
  const api = await setup(page);
  api.plan.set("GET /v1/me/addresses", [{ status: 200, body: [SAVED] }]);
  await start(page);
  await page.getByLabel("Adresse enregistrée").selectOption({ label: "Bureau" });
  await expect(addressBox(page, "Adresse de collecte")).toHaveValue(SAVED.text);
  await expect(delegation(page)).toHaveValue(ZONES.tunis);
  await expect(page.getByRole("status").filter({ hasText: "Adresse desservie." })).toBeVisible();
  await expect(map(page)).toHaveAttribute("data-ready", "");
  await expect(marker(page)).toBeVisible();
  expect(await stored(page)).toMatchObject({ pin: CENTRE, confirmed: true });
  expect(checks(api)).toEqual([{ pin: CENTRE }]);
  expect(api.unexpected).toEqual([]);
});

test("CMD-02 C08: an address is saved with its pin, and a changed street asks to check it", async ({
  page,
}) => {
  const violations = watchCspViolations(page);
  const api = await setup(page);
  api.plan.set("POST /v1/me/addresses", [{ status: 201, body: SAVED }]);
  await page.setViewportSize({ width: 360, height: 900 });
  await page.goto("/fr/compte/adresses");
  await main(page).getByRole("button", { name: "Ajouter" }).click();
  await main(page).getByLabel("Nom de l'adresse").fill(SAVED.label);
  const street = main(page).getByRole("combobox", { name: "Adresse", exact: true });
  await street.fill(SAVED.text);
  await expect(map(page)).toHaveAttribute("data-ready", "");
  await page.getByRole("button", { name: "Placer le repère au centre de la carte" }).click();
  await expect(marker(page)).toBeVisible();
  await street.fill("14 rue de Rome");
  await expect(main(page).getByTestId("pin-placed")).toHaveText(
    "L'adresse a changé : vérifiez que le repère est toujours au bon endroit.",
  );
  expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
  await shot(page, "api-c08-pin-fr-360");
  expect(await axe(page), "axe violations").toEqual([]);
  // Moved by the customer, the pin is this street's again; one still to check is not saved (R209).
  await marker(page).focus();
  await page.keyboard.press("ArrowRight");
  await expect(main(page).getByTestId("pin-placed")).not.toContainText("L'adresse a changé");
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect.poll(() => api.bodies("POST /v1/me/addresses")).toHaveLength(1);
  const body = api.bodies("POST /v1/me/addresses")[0] as { pin: Pin; text: string };
  expect(body.text).toBe("14 rue de Rome");
  expect(body.pin.x).toBeGreaterThan(7.4);
  expect(String(body.pin.x).split(".")[1]?.length ?? 0).toBeLessThanOrEqual(6);
  expect(checks(api)).toEqual([]);
  expect(violations).toEqual([]);
  expect(api.unexpected).toEqual([]);
});

for (const locale of ["fr", "ar", "en"] as const) {
  for (const width of [1440, 360]) {
    test(`CMD-02 ${locale} at ${width} px: W11 with a pin (axe, no scroll, no CSP)`, async ({
      page,
    }) => {
      const violations = watchCspViolations(page);
      const api = await setup(page);
      await page.setViewportSize({ width, height: 900 });
      await page.clock.install({ time: MORNING });
      await page.goto(`/${locale}/commander/expediteur`);
      await main(page).locator("input").first().fill("12 rue de Rome");
      await page.evaluate(
        ([key, at]) => {
          const draft = JSON.parse(localStorage.getItem(key as string)!);
          draft.sender.address = { ...draft.sender.address, pin: at, confirmed: true, zone: null };
          localStorage.setItem(key as string, JSON.stringify(draft));
        },
        [DRAFT_KEY, CENTRE] as const,
      );
      await page.reload();
      await expect(map(page)).toHaveAttribute("data-ready", "");
      await expect(marker(page)).toBeVisible();
      await expect(main(page).getByText("© OpenStreetMap")).toBeVisible();
      expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
      await shot(page, `api-w11-pin-${locale}-${width}`);
      expect(await axe(page), "axe violations").toEqual([]);
      expect(violations).toEqual([]);
      expect(api.outside).toEqual([]);
      expect(api.unexpected).toEqual([]);
    });
  }
}
