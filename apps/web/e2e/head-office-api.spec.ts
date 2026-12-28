import type { Page } from "@playwright/test";
import { routeTiles } from "@fastgo/config/e2e/tiles";
import type { components } from "@fastgo/contract";
import { expect, offContract, test } from "./contract";
import { axe, noOverflow } from "./helpers";

/**
 * FE-12 (YC3): the head office on /contact, on the API adapter (playwright.api.config.ts). GET /v1/head-office is answered here. Fake
 * address only.
 */

const OFFICE: components["schemas"]["HeadOffice"] = {
  address: {
    fr: "12 rue de l'Essai, 1000 Tunis",
    ar: "12 نهج التجربة، 1000 تونس",
    en: "12 Test Street, 1000 Tunis",
  },
  // In the tile fixture, at the centre of Tunis.
  point: { lat: 36.7988, lng: 10.1805 },
};
const ITINERARY = "https://www.google.com/maps/dir/?api=1&destination=36.7988,10.1805";

/** Returns what was read, so a "nothing is shown" check can wait for the answer first. */
async function answer(page: Page, status: 200 | 500, head_office: typeof OFFICE | null = null) {
  const seen = { reads: 0 };
  await page.route("**/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path !== "/v1/head-office")
      return route.fulfill({ status: 501, headers: offContract("not this page's"), body: "{}" });
    seen.reads += 1;
    return status === 200
      ? route.fulfill({ json: { head_office } })
      : route.fulfill({
          status,
          json: { error: { code: "INTERNAL_ERROR", message: "x", fields: [], trace_id: "tr" } },
        });
  });
  return seen;
}

const way = (page: Page) => page.locator('section[aria-labelledby="office-title"]');

for (const locale of ["fr", "ar"] as const)
  for (const width of [1440, 360])
    test(`FE-12 /${locale}/contact at ${width}px shows the address, the map and the itinerary`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await answer(page, 200, OFFICE);
      await routeTiles(page);
      await page.goto(`/${locale}/contact`);
      await expect(page.locator("main address")).toHaveText(OFFICE.address[locale]);
      const heading = locale === "fr" ? "Plan d'accès" : "كيف تصل إلينا";
      await expect(way(page).getByRole("heading", { name: heading })).toBeVisible();
      await expect(page.getByTestId("office-map")).toHaveAttribute("data-ready", "");
      await expect(page.getByTestId("office-marker")).toBeVisible();
      const link = way(page).locator("a[href^='https://www.google.com/maps']");
      await expect(link).toHaveAttribute("href", ITINERARY);
      await expect(link).toHaveAttribute("target", "_blank");
      await expect(link).toHaveAttribute("rel", "noopener noreferrer");
      await expect(link).toHaveAccessibleName(
        locale === "fr" ? "Itinéraire (nouvel onglet)" : "الاتجاهات (علامة تبويب جديدة)",
      );
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page)).toEqual([]);
    });

test("FE-12: without the tile file there is no map, and the itinerary stays", async ({ page }) => {
  await answer(page, 200, OFFICE);
  await routeTiles(page, false);
  const tiles = page.waitForResponse("**/tiles/tunisia.pmtiles");
  await page.goto("/fr/contact");
  await tiles;
  await expect(way(page).getByRole("link", { name: /Itinéraire/ })).toHaveAttribute(
    "href",
    ITINERARY,
  );
  await expect(page.getByTestId("office-map")).toHaveCount(0);
  await expect(page.locator("main address")).toHaveText(OFFICE.address.fr);
});

for (const [name, status] of [
  ["no address is set", 200],
  ["the read fails", 500],
] as const)
  test(`FE-12: when ${name}, the page is as before, with no error`, async ({ page }) => {
    const seen = await answer(page, status);
    const read = page.waitForResponse("**/v1/head-office");
    await page.goto("/fr/contact");
    await (await read).finished();
    await expect.poll(() => seen.reads).toBeGreaterThan(0);
    await expect(page.locator("main").getByText("[ADRESSE]")).toBeVisible();
    await expect(way(page)).toHaveCount(0);
    await expect(page.locator("main address")).toHaveCount(0);
    await expect(page.locator("main").getByRole("alert")).toHaveCount(0);
  });

test("FE-12: on a phone, a long address that arrives late does not move the form", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const long = "Immeuble de l'Essai, bloc B, 4e étage, 12 rue de l'Essai, zone de test, 1000 Tunis";
  await routeTiles(page, false);
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  await answer(page, 200);
  await page.route("**/v1/head-office", async (route) => {
    await held;
    await route.fulfill({
      json: { head_office: { ...OFFICE, address: { ...OFFICE.address, fr: long } } },
    });
  });
  await page.goto("/fr/contact");
  const form = page.locator("main form");
  await page.evaluate(() => document.fonts.ready);
  const before = (await form.boundingBox())!.y;
  release();
  await expect(way(page).getByText(long)).toBeVisible();
  expect((await form.boundingBox())!.y).toBe(before);
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
});
