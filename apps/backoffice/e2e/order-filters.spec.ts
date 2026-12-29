import { expect, test, type Page } from "@playwright/test";
import { openDates, openStates } from "./filter-menus";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import { ITEMS, catalogHandler } from "./orders-fixtures";

// BO4 (A02): the filters on one line.

const IN_PROGRESS =
  "status=received&status=confirmed&status=assigned&status=pickup_failed&status=picked_up&status=in_transit";
const VIEWS = [
  ["En cours", IN_PROGRESS],
  ["À confirmer", "status=received"],
  ["Sans livreur", "unassigned=1"],
  ["En retard", "late=1"],
  ["Livrées", "status=delivered"],
  ["Échecs", "status=pickup_failed&status=partially_delivered&status=returned&status=lost"],
] as const;

const line = (page: Page) =>
  page.getByRole("region", { name: "Filtrer les commandes", exact: true });
const chip = (page: Page, name: string) => line(page).getByRole("button", { name, exact: true });
const address = (page: Page) => new URL(page.url()).search.slice(1);

async function open(page: Page, path = "/fr/commandes") {
  const api = await fakeApi(page, {
    me: me("agent"),
    orders: { status: 200, body: { items: ITEMS, next_cursor: null } },
    handlers: [catalogHandler],
  });
  await page.goto(path);
  await expect(page.getByRole("link", { name: "FG-R9XT-4MLA" })).toBeVisible();
  return api;
}

for (const query of ["", "?status=received"]) {
  test(`BO4 at 1280 the line is one row ${query}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await open(page, `/fr/commandes${query}`);
    // Its controls are 36 px high at most: two rows would pass 70 px.
    expect((await line(page).boundingBox())!.height).toBeLessThanOrEqual(48);
  });
}

test("BO4 each view chip writes its address, shows as active, and turns itself off", async ({
  page,
}) => {
  await open(page);
  for (const [name, query] of VIEWS) {
    await chip(page, name).click();
    await expect.poll(() => address(page)).toBe(query);
    await expect(chip(page, name)).toHaveAttribute("aria-pressed", "true");
    await expect(line(page).getByRole("button", { pressed: true })).toHaveCount(1);
    await chip(page, name).click();
    await expect.poll(() => address(page)).toBe("");
  }
});

test("BO4 several states behind Statut; Escape closes it and gives the focus back; Back undoes", async ({
  page,
}) => {
  await open(page);
  // Its text changes with what is chosen.
  const statut = line(page).getByRole("button", { name: /^Statut/ });
  await expect(statut).toHaveAttribute("aria-expanded", "false");
  await openStates(page);
  await chip(page, "Livrée").click();
  await chip(page, "Annulée").click();
  await expect.poll(() => address(page)).toBe("status=delivered&status=canceled");
  await page.keyboard.press("Escape");
  await expect(statut).toHaveAttribute("aria-expanded", "false");
  await expect(statut).toBeFocused();
  await expect(statut).toHaveText("Statut (2)");
  await expect(chip(page, "Annulée")).toBeHidden();
  await page.goBack();
  await expect.poll(() => address(page)).toBe("status=delivered");
  // One state that is also a view: its chip says so.
  await expect(chip(page, "Livrées")).toHaveAttribute("aria-pressed", "true");
});

test("BO4 the dates apply from their control, which then shows the range; reset clears", async ({
  page,
}) => {
  const api = await open(page);
  await expect(chip(page, "Réinitialiser")).toHaveCount(0);
  await openDates(page);
  await page.getByLabel("Créée à partir du").fill("2026-12-01");
  await page.getByLabel("Créée jusqu'au").fill("2026-12-09");
  await line(page).getByRole("button", { name: "Appliquer" }).click();
  await expect.poll(() => address(page)).toBe("from=2026-12-01&to=2026-12-09");
  const dates = line(page).getByRole("button", { name: /1er déc\..*9 déc\./ });
  await expect(dates).toHaveAttribute("aria-expanded", "false");
  await expect(dates).toBeFocused();
  await expect
    .poll(() => api.calls.filter((c) => c.path === "/v1/orders").at(-1)?.search)
    .toBe("?from=2026-12-01&to=2026-12-09");
  await chip(page, "Réinitialiser").click();
  await expect.poll(() => address(page)).toBe("");
  await expect(line(page)).toBeFocused();
});

test("BO4 a reversed range says so, linked to the first date", async ({ page }) => {
  await open(page, "/fr/commandes?from=2026-12-09&to=2026-12-01");
  await expect(page.getByText("La date de fin précède la date de début.")).toBeVisible();
  await expect(page.getByLabel("Créée à partir du")).toHaveAccessibleDescription(
    "La date de fin précède la date de début.",
  );
});

test("BO4 a bad number says so, linked to its field, and changes nothing", async ({ page }) => {
  await open(page);
  const field = page.getByLabel("Numéro de suivi");
  await field.fill("FG-12");
  await field.press("Enter");
  await expect(field).toHaveAccessibleDescription("Format attendu : FG-XXXX-XXXX.");
  await expect(field).toHaveAttribute("aria-invalid", "true");
  expect(address(page)).toBe("");
});

test("BO4 states that no chip shows are said in the Statut control", async ({ page }) => {
  await open(page, "/fr/commandes?status=canceled");
  await expect(chip(page, "Statut : Annulée")).toBeVisible();
  await chip(page, "Statut : Annulée").click();
  await chip(page, "Perdue").click();
  await expect(chip(page, "Statut (2)")).toBeVisible();
});

test("BO4 the zone and offer lists read short when empty, and say all of them when open", async ({
  page,
}) => {
  await open(page);
  for (const [label, short, all, pick] of [
    ["Zone", "Zone", "Toutes les zones", "Bardo, Tunis"],
    ["Offre", "Offre", "Toutes les offres", "Express"],
  ] as const) {
    const list = line(page).getByLabel(label, { exact: true });
    const chosen = () => list.evaluate((s: HTMLSelectElement) => s.selectedOptions[0]!.text);
    expect(await chosen()).toBe(short);
    await expect(list.locator("option:not([hidden])").first()).toHaveText(all);
    await list.selectOption({ label: pick });
    await expect.poll(chosen).toBe(pick);
    await list.selectOption({ label: all });
    await expect.poll(() => address(page)).toBe("");
    await expect.poll(chosen).toBe(short);
  }
});

test("BO4 the Dates control of a reversed range is described by its error", async ({ page }) => {
  await open(page, "/fr/commandes?from=2026-12-09&to=2026-12-01");
  await expect(
    line(page).getByRole("button", { name: /9 déc\..*1er déc\./ }),
  ).toHaveAccessibleDescription("La date de fin précède la date de début.");
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO4 ${locale.code} at ${viewport.width}px with the states and then the dates open: axe, no sideways scroll`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await open(page, `/${locale.code}/commandes?status=received&from=2026-12-01&late=1`);
      const controls = page.locator("main section form button[aria-expanded]");
      for (const control of [controls.first(), controls.last()]) {
        await control.click();
        await expect(control).toHaveAttribute("aria-expanded", "true");
        await checkPage(page, locale);
        // On a phone the open panel covers the line under it.
        await page.keyboard.press("Escape");
      }
    });
  }
}
