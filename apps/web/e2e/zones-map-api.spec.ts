import { type Page, type Route } from "@playwright/test";
import { expect, test } from "./contract";
import { apiError } from "./contract-fixtures";
import { axe, noOverflow, shot, VIEWPORTS } from "./helpers";
import { funnelReply, mapCatalog, mapOutlines, ZONES } from "./funnel-api";

/** FE-10 (W05): the coverage map and list of /zones on the api adapter. Fake answers only. */

type Reply = { status: number; body?: unknown };

async function fakeApi(page: Page) {
  const state = {
    checks: [] as unknown[],
    outlines: { status: 200, body: mapOutlines() } as Reply,
    /** Holds the outlines back until it resolves. */
    hold: Promise.resolve(),
    /** The next answers of the catalog, in order; then the default. */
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
    else if (key === "GET /v1/zone-outlines") {
      await state.hold;
      reply = state.outlines;
    } else {
      if (key === "POST /v1/zone-checks") state.checks.push(body);
      reply = funnelReply(key, body) ?? undefined;
    }
    await route.fulfill({
      status: reply?.status ?? 501,
      contentType: "application/json",
      body: JSON.stringify(reply?.body ?? {}),
    });
  });
  return state;
}

const main = (page: Page) => page.locator("main");
const select = (page: Page) => main(page).getByRole("combobox", { name: "Délégation" });
const map = (page: Page) => main(page).locator("svg[role=img]");
const shape = (page: Page, id: string) => map(page).locator(`path[data-zone="${id}"]`);
const zoneButton = (page: Page, name: string) =>
  main(page).getByRole("button", { name, exact: true });
const label = (page: Page) => main(page).getByTestId("picked-label");

/** A click inside the zone's own shape (the middle of its box may belong to a neighbour). */
async function clickZone(page: Page, id: string) {
  const path = shape(page, id);
  await path.scrollIntoViewIfNeeded();
  const point = await path.evaluate((node: SVGPathElement) => {
    const box = node.getBoundingClientRect();
    for (let y = 0.5; y < 1; y += 0.07)
      for (let x = 0.3; x < 1; x += 0.07) {
        const px = box.left + box.width * x;
        const py = box.top + box.height * y;
        if (document.elementFromPoint(px, py) === node) return { x: px, y: py };
      }
    return null;
  });
  expect(point, "a point of the zone that can be clicked").not.toBeNull();
  await page.mouse.click(point!.x, point!.y);
}

for (const locale of ["fr", "ar", "en"] as const) {
  test(`FE-10 ${locale}: the map and list with a picked zone, at 1440 and 360`, async ({
    page,
  }) => {
    const api = await fakeApi(page);
    for (const viewport of VIEWPORTS) {
      await page.setViewportSize(viewport);
      await page.goto(`/${locale}/zones`);
      await expect(map(page).locator("path")).toHaveCount(48);
      await expect(map(page)).toHaveAccessibleName(/48/);
      await clickZone(page, ZONES.marsa);
      await expect(main(page).locator("form select")).toHaveValue(ZONES.marsa);
      await expect(label(page)).toHaveText(
        { fr: "La Marsa", ar: "المرسى", en: "Al Marsa" }[locale],
      );
      await main(page).locator('form button[type="submit"]').click();
      await expect(main(page).getByRole("link", { name: /.+/ }).first()).toBeVisible();
      await expect(main(page).locator('a[href$="/commander"]')).toBeVisible();
      await expect(
        main(page).getByRole("link", { name: "© OpenStreetMap contributors" }),
      ).toHaveAttribute("href", "https://www.openstreetmap.org/copyright");
      await page.evaluate(() => document.fonts.ready);
      expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
      await shot(page, `FE-10-zones-${locale}-${viewport.width}`);
      expect(await axe(page), "axe violations").toEqual([]);
    }
    expect(api.checks).toEqual([{ zone_id: ZONES.marsa }, { zone_id: ZONES.marsa }]);
  });
}

test("FE-10 ar: the picked name stands just over its zone, not mirrored", async ({ page }) => {
  await fakeApi(page);
  await page.goto("/ar/zones");
  await expect(map(page).locator("path")).toHaveCount(48);
  await clickZone(page, ZONES.marsa);
  const zone = (await shape(page, ZONES.marsa).boundingBox())!;
  const name = (await label(page).boundingBox())!;
  const centre = zone.x + zone.width / 2;
  expect(name.x, "label over its zone").toBeLessThan(centre);
  expect(name.x + name.width, "label over its zone").toBeGreaterThan(centre);
  // Above the middle of the zone, so the picked shape stays seen.
  expect(name.y + name.height).toBeLessThanOrEqual(zone.y + zone.height / 2 + 1);
});

test("FE-10 a pick on the map and from the list by keyboard give the same result", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await page.goto("/fr/zones");
  await expect(map(page).locator("path")).toHaveCount(48);
  const status = page.getByRole("status").filter({ hasText: "Délégation choisie" });

  await clickZone(page, ZONES.marsa);
  await expect(select(page)).toHaveValue(ZONES.marsa);
  await expect(zoneButton(page, "La Marsa")).toHaveAttribute("aria-pressed", "true");
  await expect(status).toHaveText("Délégation choisie : La Marsa.");

  await zoneButton(page, "Bab Bhar").focus();
  await expect(shape(page, ZONES.tunis)).toHaveAttribute("data-state", "marked");
  await page.keyboard.press("Enter");
  await expect(select(page)).toHaveValue(ZONES.tunis);
  await expect(shape(page, ZONES.tunis)).toHaveAttribute("data-state", "picked");
  await expect(label(page)).toHaveText("Bab Bhar");
  await expect(status).toHaveText("Délégation choisie : Bab Bhar.");
  await expect(zoneButton(page, "Bab Bhar")).toBeFocused();
  await expect(zoneButton(page, "La Marsa")).toHaveAttribute("aria-pressed", "false");

  // Picking asks nothing: the button does.
  expect(api.checks).toEqual([]);
  await main(page).getByRole("button", { name: "Vérifier" }).click();
  await expect(main(page).getByText("Cette adresse est desservie.")).toBeVisible();
  await zoneButton(page, "La Marsa").press("Enter");
  await expect(main(page).getByText("Cette adresse est desservie.")).toHaveCount(0);
  expect(api.checks).toEqual([{ zone_id: ZONES.tunis }]);
});

test("FE-10 the skeleton takes the room of the map", async ({ page }) => {
  const api = await fakeApi(page);
  let release = () => {};
  api.hold = new Promise<void>((resolve) => (release = resolve));
  await page.goto("/fr/zones");
  const box = main(page).locator("figure > div").first();
  await expect(box.getByRole("status")).toBeVisible();
  const before = (await box.boundingBox())!.height;
  release();
  await expect(map(page)).toBeVisible();
  expect((await box.boundingBox())!.height).toBeCloseTo(before, 0);
});

test("FE-10 outlines that cannot be read: one line says so and the list still picks", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.outlines = { status: 500, body: apiError(500) };
  await page.goto("/fr/zones");
  await expect(main(page).getByText("La carte ne peut pas être affichée.")).toBeVisible();
  await expect(map(page)).toHaveCount(0);
  await zoneButton(page, "La Marsa").click();
  await expect(select(page)).toHaveValue(ZONES.marsa);
  expect(await axe(page), "axe violations").toEqual([]);
});

test("FE-10 a zone with no outline is in the list all the same", async ({ page }) => {
  const api = await fakeApi(page);
  const outlines = mapOutlines();
  outlines.items = outlines.items.map((item) =>
    item.id === ZONES.marsa ? { ...item, outline: null } : item,
  );
  api.outlines = { status: 200, body: outlines };
  await page.goto("/fr/zones");
  await expect(map(page).locator("path")).toHaveCount(47);
  await zoneButton(page, "La Marsa").click();
  await expect(select(page)).toHaveValue(ZONES.marsa);
  await expect(label(page)).toHaveCount(0);
});

test("FE-10 the zones page links to the price simulator", async ({ page }) => {
  await fakeApi(page);
  await page.goto("/fr/zones");
  await main(page).getByRole("link", { name: "Estimer un prix" }).click();
  await expect(page).toHaveURL(/\/fr\/services#simulateur$/);
  await expect(page.locator("#simulateur")).toBeInViewport();
});

test("FE-10 a catalog that cannot be read: no map to pick from, and the retry brings both back", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.catalog.push({ status: 500, body: apiError(500) });
  // The outlines fail too, until the retry.
  const good = api.outlines;
  api.outlines = { status: 500, body: apiError(500) };
  await page.goto("/fr/zones");
  await expect(main(page).getByText("La carte ne peut pas être affichée.")).toBeVisible();
  await expect(map(page)).toHaveCount(0);
  api.outlines = good;
  await main(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(map(page)).toBeVisible();
  await expect(zoneButton(page, "La Marsa")).toBeVisible();
});
