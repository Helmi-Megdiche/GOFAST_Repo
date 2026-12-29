import { type Page, type Route } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { expect, offContract, test } from "./contract";
import { apiError } from "./contract-fixtures";
import { openContact, addressBox, start, textbox } from "./flow";
import { axe, noOverflow } from "./helpers";
import { ACCOUNTS, funnelReply, meFor, ZONES } from "./funnel-api";
import { CENTRE, routeTiles } from "@fastgo/config/e2e/tiles";

/** CMD-02 (GH-163): the address search of W11, W12 and C08. Places and people are fake. */

type Search = components["schemas"]["AddressSearch"];
type Reply = { status: number; body: unknown; wait?: number };

const DRAFT_KEY = "fg.order.draft.v1";
const FAR = { x: 10.1855, y: 36.8001 };
const FOUND: Search = {
  available: true,
  suggestions: [
    {
      name: "Rue de Rome",
      area: "Bab Bhar, Tunis",
      text: "12 Rue de Rome, Tunis",
      pin: CENTRE,
      zone_id: ZONES.tunis,
    },
    {
      name: "نهج روما",
      area: "المرسى",
      text: "12 نهج روما، المرسى",
      pin: FAR,
      zone_id: ZONES.marsa,
    },
    { name: "Route de Sousse", area: "", text: "Route de Sousse", pin: FAR, zone_id: null },
  ],
};
const reply = (body: unknown, status = 200, wait?: number): Reply => ({ status, body, wait });

async function setup(page: Page, { tiles = true } = {}) {
  const searches: string[] = [];
  const urls: string[] = [];
  const logs: string[] = [];
  const unexpected: string[] = [];
  const plan: Reply[] = [];
  const state = { fallback: reply(FOUND) };
  page.on("request", (request) => urls.push(request.url()));
  page.on("console", (message) => logs.push(message.text()));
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
    const body = raw ? (JSON.parse(raw) as { text?: string }) : null;
    let answer: Reply | undefined;
    if (key === "POST /v1/address-searches") {
      searches.push(body!.text!);
      answer = plan.shift() ?? state.fallback;
    } else if (key === "GET /v1/me") answer = reply(meFor());
    else if (key === "GET /v1/me/addresses" || key === "GET /v1/me/recipients") answer = reply([]);
    else answer = funnelReply(key, body) ?? undefined;
    if (!answer) unexpected.push(key);
    if (answer?.wait) await new Promise((done) => setTimeout(done, answer.wait));
    // An aborted request can no longer be answered.
    await route
      .fulfill({
        status: answer?.status ?? 501,
        contentType: "application/json",
        body: JSON.stringify(answer?.body ?? null),
        headers: answer ? undefined : offContract("a call this spec does not fake"),
      })
      .catch(() => {});
  });
  return { searches, urls, logs, unexpected, plan, state };
}

const main = (page: Page) => page.locator("main");
const field = (page: Page) => addressBox(page, "Adresse de collecte");
const options = (page: Page) =>
  main(page)
    .getByRole("option")
    .filter({ hasText: /Rome|روما|Sousse/ });
const delegation = (page: Page) => page.getByLabel("Délégation");
const map = (page: Page) => main(page).getByTestId("street-map");
const marker = (page: Page) => main(page).getByTestId("map-pin");
const line = (page: Page) => main(page).getByTestId("pin-placed");
const DOOR =
  "La suggestion est souvent au milieu de la rue\u00a0: déplacez le repère jusqu'à la porte.";

const stored = (page: Page) =>
  page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key)!).sender.address,
    DRAFT_KEY,
  ) as Promise<{ text: string; pin: unknown; zoneId?: string; suggested?: boolean }>;

async function toRecipient(page: Page) {
  await openContact(page);
  await textbox(page, "Votre nom").fill("Yasmine K.");
  await textbox(page, "Téléphone").fill("+216 20 000 000");
  await page.getByLabel("Créneau de collecte").selectOption({ index: 1 });
  await page.getByRole("button", { name: "Continuer" }).click();
  await expect(page).toHaveURL(/\/commander\/destinataire$/);
}

test("CMD-02 R201 W11: a picked place sets the text, the pin and the délégation", async ({
  page,
}) => {
  const api = await setup(page);
  await start(page);
  await expect(map(page)).toHaveAttribute("data-ready", "");
  await field(page).pressSequentially("ru");
  await page.waitForTimeout(500);
  expect(api.searches).toEqual([]);
  await field(page).pressSequentially("e de Rome", { delay: 20 });
  await expect(options(page)).toHaveCount(3);
  expect(api.searches).toEqual(["rue de Rome"]);
  await expect(field(page)).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("status").filter({ hasText: "3 suggestions" })).toHaveCount(1);
  await expect(options(page).nth(0)).toContainText("Bab Bhar, Tunis");
  await expect(options(page).nth(2)).toContainText("pas encore desservie");
  await expect(main(page).getByRole("listbox").locator("..")).toContainText("© OpenStreetMap");
  expect(await axe(page), "axe violations").toEqual([]);

  // With the mouse; the second place is out of the view the map is on.
  await options(page).nth(1).click();
  await expect(field(page)).toHaveValue(FOUND.suggestions[1]!.text);
  await expect(field(page)).toBeFocused();
  await expect(field(page)).toHaveAttribute("aria-expanded", "false");
  await expect(marker(page)).toBeInViewport();
  await expect(delegation(page)).toHaveValue(ZONES.marsa);
  await expect(line(page)).toHaveText(DOOR);
  expect(await stored(page)).toMatchObject({ pin: FAR, suggested: true });

  // No request for the picked text, and the line stays over a reload.
  await page.reload();
  await expect(line(page)).toHaveText(DOOR);
  await field(page).focus();
  await page.waitForTimeout(500);
  expect(api.searches).toHaveLength(1);

  // Moving the pin takes the line off.
  await expect(map(page)).toHaveAttribute("data-ready", "");
  await marker(page).focus();
  await page.keyboard.press("ArrowDown");
  await expect(line(page)).toHaveText(/^Repère placé( près de .+)?$/);

  // Typed text is in no URL and no log.
  expect(api.urls.filter((url) => /rome|روما/i.test(decodeURIComponent(url)))).toEqual([]);
  expect(api.logs.filter((text) => /rome|روما/i.test(text))).toEqual([]);
  expect(api.unexpected).toEqual([]);
});

test("CMD-02 W11: the keyboard picks, Escape closes, Enter with no option goes on", async ({
  page,
}) => {
  const api = await setup(page);
  await start(page);
  await expect(map(page)).toHaveAttribute("data-ready", "");
  await field(page).fill("rue de Rome");
  await expect(options(page)).toHaveCount(3);
  await expect(field(page)).not.toHaveAttribute("aria-activedescendant");
  await page.keyboard.press("ArrowUp");
  await expect(options(page).nth(2)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowDown");
  await expect(options(page).nth(0)).toHaveAttribute("aria-selected", "true");
  const id = await options(page).nth(0).getAttribute("id");
  await expect(field(page)).toHaveAttribute("aria-activedescendant", id!);

  await page.keyboard.press("Escape");
  await expect(field(page)).toHaveAttribute("aria-expanded", "false");
  await expect(field(page)).toHaveValue("rue de Rome");
  await page.keyboard.press("ArrowDown");
  await expect(field(page)).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveValue(FOUND.suggestions[0]!.text);
  await expect(delegation(page)).toHaveValue(ZONES.tunis);
  await expect(line(page)).toHaveText(DOOR);
  await expect(page).toHaveURL(/\/commander\/expediteur$/);

  // Leaving the field closes the list.
  await field(page).fill("rue de Rome x");
  await expect(options(page)).toHaveCount(3);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(options(page)).toHaveCount(0);

  // Enter with the list open and no option chosen submits the step as before.
  await field(page).fill("rue de Rome y");
  await expect(options(page)).toHaveCount(3);
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveAttribute("aria-expanded", "false");
  await expect(main(page).locator('[aria-invalid="true"]').first()).toBeVisible();
  expect(api.unexpected).toEqual([]);
});

test.describe("touch", () => {
  test.use({ hasTouch: true, viewport: { width: 360, height: 800 } });
  test("CMD-02 W11: a tap picks, at 360 px with no horizontal scroll", async ({ page }) => {
    await setup(page);
    await start(page);
    await expect(map(page)).toHaveAttribute("data-ready", "");
    await field(page).fill("rue de Rome");
    await expect(options(page)).toHaveCount(3);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    for (const box of await options(page).all())
      expect((await box.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await options(page).nth(0).tap();
    await expect(field(page)).toHaveValue(FOUND.suggestions[0]!.text);
    await expect(line(page)).toHaveText(DOOR);
  });
});

test("CMD-02 R209 W11: with no map a pick sets the délégation and no pin", async ({ page }) => {
  const api = await setup(page, { tiles: false });
  await start(page);
  await field(page).fill("rue de Rome");
  await options(page).nth(1).click();
  await expect(field(page)).toHaveValue(FOUND.suggestions[1]!.text);
  await expect(delegation(page)).toHaveValue(ZONES.marsa);
  expect((await stored(page)).pin).toBeNull();
  await toRecipient(page);
  expect(api.unexpected).toEqual([]);
});

test("CMD-02 R209 W11: a pick made before the map answers waits for it", async ({ page }) => {
  await setup(page);
  let open = () => {};
  const held = new Promise<void>((done) => (open = done));
  await page.route("**/tiles/tunisia.pmtiles", async (route) => {
    await held;
    await route.fulfill({ status: 404, body: "" });
  });
  await start(page);
  await field(page).fill("rue de Rome");
  await options(page).nth(1).click();
  await expect(field(page)).toHaveValue(FOUND.suggestions[1]!.text);
  await expect(delegation(page)).toHaveValue("");
  expect((await stored(page)).pin).toBeNull();
  open();
  await expect(delegation(page)).toHaveValue(ZONES.marsa);
  expect((await stored(page)).pin).toBeNull();
});

test("CMD-02 R209 W11: a pick made before the map answers takes the earlier pin and délégation away", async ({
  page,
}) => {
  await setup(page);
  await start(page);
  await field(page).fill("rue de Rome");
  await options(page).nth(0).click();
  await expect(delegation(page)).toHaveValue(ZONES.tunis);
  // The tile file never answers.
  await page.route("**/tiles/tunisia.pmtiles", () => {});
  await page.reload();
  await expect(field(page)).toHaveValue(FOUND.suggestions[0]!.text);
  await field(page).fill("nahj roma");
  await options(page).nth(1).click();
  await expect(delegation(page)).toHaveValue("");
  expect(await stored(page)).toMatchObject({ text: FOUND.suggestions[1]!.text, pin: null });
  // After 4 s the place counts as without a map: its délégation, no pin.
  await expect(delegation(page)).toHaveValue(ZONES.marsa, { timeout: 8_000 });
  expect((await stored(page)).pin).toBeNull();
});

for (const [name, answer] of [
  ["off", reply({ available: false, suggestions: [] })],
  ["500", reply(apiError(500, [], "INTERNAL_ERROR"), 500)],
  ["429", reply(apiError(429, [], "TOO_MANY_ATTEMPTS"), 429)],
  ["slow", reply(FOUND, 200, 6_000)],
] as const) {
  test(`CMD-02 W11: search ${name} shows nothing and the form goes on`, async ({ page }) => {
    const api = await setup(page);
    api.state.fallback = answer;
    await start(page);
    await field(page).fill("rue de Rome");
    await expect.poll(() => api.searches.length).toBe(1);
    if (name === "slow") await page.waitForTimeout(6_500);
    await field(page).fill("rue de Rome 2");
    await page.waitForTimeout(600);
    // Off or failed: not asked again for 30 s.
    expect(api.searches).toHaveLength(1);
    await expect(options(page)).toHaveCount(0);
    await expect(main(page).getByText("Aucun lieu trouvé", { exact: false })).toHaveCount(0);
    await expect(main(page).getByRole("alert")).toHaveCount(0);
    await delegation(page).selectOption(ZONES.tunis);
    await toRecipient(page);
    expect(api.unexpected).toEqual([]);
  });
}

test("CMD-02 W11: no place found says so, and an overtaken answer is ignored", async ({ page }) => {
  const api = await setup(page);
  await start(page);
  await expect(map(page)).toHaveAttribute("data-ready", "");
  api.plan.push(reply(FOUND, 200, 1_500));
  api.plan.push(reply({ available: true, suggestions: [] }));
  await field(page).fill("rue de");
  await expect.poll(() => api.searches.length).toBe(1);
  await field(page).fill("zzz inconnu");
  const none = page
    .getByRole("status")
    .filter({ hasText: "Aucun lieu trouvé. Placez le repère sur la carte." });
  await expect(none).toBeVisible();
  await page.waitForTimeout(1_500);
  await expect(options(page)).toHaveCount(0);
  await expect(none).toBeVisible();
  expect(api.unexpected).toEqual([]);
});

test("CMD-02 W11: a street typed after its pin and reloaded before blur is still checked", async ({
  page,
}) => {
  const api = await setup(page);
  api.state.fallback = reply({ available: false, suggestions: [] });
  await start(page);
  await field(page).focus();
  await page.evaluate(
    ([key, at]) => {
      const draft = JSON.parse(localStorage.getItem(key as string) ?? "null");
      draft.sender.address = {
        ...draft.sender.address,
        text: "12 rue de Rome",
        pin: at,
        confirmed: true,
      };
      localStorage.setItem(key as string, JSON.stringify(draft));
    },
    [DRAFT_KEY, CENTRE] as const,
  );
  await page.reload();
  await expect(marker(page)).toBeVisible();
  await field(page).fill("14 avenue de Carthage");
  await expect(line(page)).toHaveText(/^L'adresse a changé/);
});

test("CMD-02 C08: the address book has the same search", async ({ page }) => {
  const api = await setup(page);
  await page.goto("/fr/compte/adresses");
  await main(page).getByRole("button", { name: "Ajouter" }).click();
  await expect(map(page)).toHaveAttribute("data-ready", "");
  const street = addressBox(page, "Adresse");
  await street.fill("rue de Rome");
  await expect(options(page)).toHaveCount(3);
  await expect(options(page).nth(0)).toContainText("Bab Bhar");
  expect(await axe(page), "axe violations").toEqual([]);
  await options(page).nth(0).click();
  await expect(street).toHaveValue(FOUND.suggestions[0]!.text);
  await expect(marker(page)).toBeVisible();
  await expect(line(page)).toHaveText(DOOR);
  expect(api.searches).toEqual(["rue de Rome"]);
  expect(api.unexpected).toEqual([]);

  // R209: another street typed after the pin is saved without it.
  await street.fill("99 avenue de Carthage");
  await expect(line(page)).toContainText("L'adresse a changé");
  await textbox(page, "Nom de l'adresse").fill("Bureau");
  const saved = page.waitForRequest(
    (request) => request.method() === "POST" && request.url().endsWith("/v1/me/addresses"),
  );
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  expect((await saved).postDataJSON()).toMatchObject({ text: "99 avenue de Carthage", pin: null });
});

test("CMD-02 W11 ar: the open list reads right to left and passes axe", async ({ page }) => {
  await setup(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await start(page, "ar");
  const street = main(page).getByRole("combobox").first();
  await expect(map(page)).toHaveAttribute("data-ready", "");
  // The saved pickers are empty here: the first combobox is the address.
  await street.fill("نهج روما");
  await expect(options(page)).toHaveCount(3);
  await expect(options(page).nth(0).locator("bdi").first()).toHaveAttribute("dir", "auto");
  await expect(options(page).nth(2)).toContainText("غير مشمول");
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
  expect(await axe(page), "axe violations").toEqual([]);
});
