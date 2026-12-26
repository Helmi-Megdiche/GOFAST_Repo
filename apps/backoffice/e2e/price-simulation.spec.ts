import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import { merchantApi } from "./merchant-fixtures";
import { draft, grid, pricingApi } from "./pricing-fixtures";
import { onToday } from "./today";

// BO-14 (XB5): the effect of a price change before it applies, on the new grid page and on a draft, against a fake /v1.

type Role = Parameters<typeof me>[0] & string;

async function signIn(page: Page, role: Role, grids = [grid(), draft()]) {
  const merchants = merchantApi();
  const api = pricingApi({ grids, contracts: () => merchants.state.contracts });
  api.state.actor = `acc-${role}`;
  merchants.state.actor = `acc-${role}`;
  await onToday(page);
  const fake = await fakeApi(page, { me: me(role), handlers: [api.handler, merchants.handler] });
  return { api, fake };
}
const panel = (page: Page) => page.locator("main [data-simulation]");
const result = (page: Page) => page.locator("main [data-result]");
const run = (page: Page) => page.getByRole("button", { name: "Simuler l'effet" });
const effect = (page: Page) => page.getByRole("heading", { name: /Effet estimé/ });
const base = (page: Page, n: number) =>
  page
    .getByRole("group", { name: `Ligne ${n}`, exact: true })
    .getByRole("textbox", { name: "Base (TND)" });
const percent = (page: Page) => page.getByRole("textbox", { name: "Hausse de la base (%)" });
const STALE = "Les prix ont changé. Relancez la simulation.";
const DRAFT = `/fr/contrats?grille=${draft().id}`;

test("BO-14: past orders are shown at the new prices", async ({ page }) => {
  const { api, fake } = await signIn(page, "operations", [grid()]);
  await page.goto("/fr/contrats/grilles/nouvelle");
  await expect(base(page, 3)).toHaveValue("4,000");
  await page.getByRole("combobox", { name: "Offre à ajuster" }).selectOption("standard");
  await percent(page).fill("10");
  // Enter applies the percentage and does not send the form.
  await percent(page).press("Enter");
  await expect(base(page, 3)).toHaveValue("4,400");
  await expect(base(page, 1)).toHaveValue("6,000");
  await expect(percent(page)).toHaveValue("");

  // No start date is asked for.
  await run(page).click();
  await expect(effect(page)).toBeFocused();
  await expect(effect(page)).toContainText("+0,800 TND");
  await expect(result(page)).toContainText("Sur les 30 derniers jours");
  await expect(result(page)).toContainText("5 commandes comparées");
  await expect(result(page)).toContainText("2 en hausse");
  await expect(result(page)).toContainText("0 en baisse");
  await expect(result(page)).toContainText("3 inchangées");
  const order = result(page).getByRole("row", { name: /FG-7K4M-2QX1/ });
  await expect(order).toContainText("4,500 TND");
  await expect(order).toContainText("4,900 TND");
  await expect(order).toContainText("+0,400 TND");
  await expect(order.getByRole("link")).toHaveAttribute("href", /\/fr\/commandes\/cd1d7c1e/);
  await expect(result(page)).toContainText("1 commande de la période n'a pas pu être calculée");

  expect(api.state.simulations).toHaveLength(1);
  expect(api.state.simulations[0]!.prices[2]!.base_millimes).toBe(4400);
  expect(api.state.simulations[0]).not.toHaveProperty("effective_on");
  expect(fake.calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual([
    "/v1/price-simulations",
  ]);
  expect(api.state.grids).toHaveLength(1);
  expect(fake.unexpected).toEqual([]);
});

test("BO-14 RV-05: an edit hides the result, which belongs to the prices simulated", async ({
  page,
}) => {
  await signIn(page, "operations", [grid()]);
  await page.goto("/fr/contrats/grilles/nouvelle");
  await run(page).click();
  await expect(effect(page)).toBeVisible();
  await base(page, 1).fill("7");
  await expect(result(page)).toHaveCount(0);
  await expect(panel(page)).toContainText(STALE);
  await run(page).click();
  await expect(effect(page)).toContainText("+2,000 TND");
  await expect(panel(page)).not.toContainText(STALE);

  // A fee, then the scope: each one makes it stale.
  await page.getByRole("textbox", { name: "Option fragile (TND)" }).fill("1");
  await expect(panel(page)).toContainText(STALE);
  await expect(result(page)).toHaveCount(0);
  await run(page).click();
  await expect(effect(page)).toBeVisible();
  await page.getByRole("radio", { name: "Un contrat" }).check();
  await expect(result(page)).toHaveCount(0);
  await expect(panel(page)).toContainText(STALE);
});

test("BO-14: errors are shown as on submit, and a bad percentage changes nothing", async ({
  page,
}) => {
  const { api } = await signIn(page, "operations", [grid()]);
  await page.goto("/fr/contrats/grilles/nouvelle");
  await base(page, 3).fill("abc");
  await run(page).click();
  await expect(base(page, 3)).toHaveAttribute("aria-invalid", "true");
  await expect(base(page, 3)).toBeFocused();
  await expect(page.getByText("Choisissez une date de départ.")).toHaveCount(0);
  expect(api.state.simulations).toEqual([]);

  await page.getByRole("combobox", { name: "Offre à ajuster" }).selectOption("standard");
  await percent(page).fill("10");
  await page.getByRole("button", { name: "Appliquer" }).click();
  await expect(page.getByText("Corrigez d'abord les prix de base de cette offre.")).toBeVisible();
  await percent(page).fill("-100");
  await page.getByRole("button", { name: "Appliquer" }).click();
  await expect(page.getByText(/Saisissez un pourcentage valide/)).toBeVisible();
  await expect(base(page, 1)).toHaveValue("6,000");
});

test("BO-14: an answer that arrives for older prices is not shown", async ({ page }) => {
  const { api } = await signIn(page, "operations", [grid()]);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let first = true;
  await page.route("**/v1/price-simulations", async (route) => {
    if (first) {
      first = false;
      await held;
    }
    await route.fallback();
  });
  await page.goto("/fr/contrats/grilles/nouvelle");
  await run(page).click();
  await expect(panel(page)).toContainText("Calcul en cours");
  await base(page, 1).fill("7");
  await expect(panel(page)).toContainText(STALE);
  await run(page).click();
  await expect(effect(page)).toContainText("+2,000 TND");
  const late = page.waitForResponse("**/v1/price-simulations");
  release();
  await (await late).finished();
  expect(api.state.simulations).toHaveLength(2);
  await expect(effect(page)).toContainText("+2,000 TND");
  await expect(panel(page)).not.toContainText(STALE);
});

test("BO-14 DR02 DR03: management sees the effect of a draft without the orders, then approves", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "management");
  await page.goto(DRAFT);
  await run(page).click();
  await expect(effect(page)).toBeFocused();
  await expect(effect(page)).toContainText("+2,000 TND");
  await expect(result(page)).toContainText("La liste des commandes est réservée");
  await expect(result(page)).toContainText("1 commande n'est pas proposée par cette grille");
  await expect(result(page)).not.toContainText("FG-7K4M");
  expect(api.state.simulations).toEqual([
    { contract_id: null, prices: draft().prices, fees: draft().fees },
  ]);
  await page.getByRole("button", { name: "Valider la grille" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Valider la grille" }).click();
  await expect(page.getByText("Grille validée.")).toBeVisible();
  // An approved grid is not simulated, and no other grid inherits the result.
  await expect(panel(page)).toHaveCount(0);
  expect(fake.unexpected).toEqual([]);
});

test("BO-14: the result does not follow to another draft", async ({ page }) => {
  const other = draft({ id: "bd1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0003", version: 3 });
  await signIn(page, "operations", [grid(), draft(), other]);
  await page.goto(DRAFT);
  await run(page).click();
  await expect(result(page).getByRole("row", { name: /FG-7K4M-2QX5/ })).toContainText(
    "Non proposé",
  );
  await page.getByRole("button", { name: "Voir : Grille générale v3" }).click();
  await expect(page.locator("main [data-grid]")).toContainText("Grille générale v3");
  await expect(panel(page)).toBeVisible();
  await expect(result(page)).toHaveCount(0);
});

test("BO-14 DR14: the accountant reads a draft and has no button", async ({ page }) => {
  await signIn(page, "accountant");
  await page.goto(DRAFT);
  await expect(page.locator("main [data-grid]")).toContainText("Grille générale v2");
  await expect(run(page)).toHaveCount(0);
  await expect(panel(page)).toHaveCount(0);
});

test("BO-14: a refusal and a failure are said, and can be tried again", async ({ page }) => {
  const { api } = await signIn(page, "operations");
  api.state.refuseSimulation = { status: 422, code: "RULE_REFUSED", reason: "unknownZone" };
  await page.goto(DRAFT);
  await run(page).click();
  const alert = panel(page).getByRole("alert");
  await expect(alert).toContainText("Une zone de la grille n'existe plus.");
  await expect(alert).not.toContainText("SERVER TEXT");
  api.state.refuseSimulation = { status: 500, code: "INTERNAL_ERROR" };
  await alert.getByRole("button", { name: "Réessayer" }).click();
  await expect(alert).toContainText("Le service ne répond pas. Réessayez.");
  await alert.getByRole("button", { name: "Réessayer" }).click();
  await expect(effect(page)).toBeFocused();
  await expect(alert).toHaveCount(0);
});

const PLACES = [
  { name: "nouvelle-grille", path: "/contrats/grilles/nouvelle", role: "operations" },
  { name: "validation", path: `/contrats?grille=${draft().id}`, role: "operations" },
  { name: "validation-direction", path: `/contrats?grille=${draft().id}`, role: "management" },
] as const;
const SHOTS = process.env.SHOTS_DIR;

test.describe("BO-14 pages", () => {
  test.use({ deviceScaleFactor: SHOTS ? 2 : 1 });
  for (const place of PLACES) {
    for (const locale of LOCALES) {
      for (const viewport of VIEWPORTS) {
        test(`BO-14 ${place.name} in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
          page,
        }) => {
          await page.setViewportSize(viewport);
          const { fake } = await signIn(page, place.role);
          await page.goto(`/${locale.code}${place.path}`);
          if (place.name === "nouvelle-grille") {
            // A change to see: the standard base raised by 10 %.
            await page.locator("main [data-raise] select").selectOption("standard");
            await page.locator("main [data-raise] input").fill("10");
            await page.locator("main [data-raise] button").click();
          }
          await panel(page).getByRole("button").click();
          await expect(result(page)).toBeVisible();
          await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
          await checkPage(page, locale);
          if (SHOTS) {
            await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
            await page.screenshot({
              path: `${SHOTS}/${place.name}-${locale.code}-${viewport.width}.png`,
              fullPage: true,
            });
          }
          expect(fake.unexpected).toEqual([]);
        });
      }
    }
  }
});

test("BO-14: nothing to compare says why: no order, or orders the grid in force cannot price", async ({
  page,
}) => {
  await signIn(page, "operations", [grid()]);
  let left_out = 0;
  await page.route("**/v1/price-simulations", (route) =>
    route.fulfill({
      json: {
        from: "2026-11-25",
        to: "2026-12-24",
        orders: 0,
        raised: 0,
        lowered: 0,
        unchanged: 0,
        current_millimes: 0,
        simulated_millimes: 0,
        difference_millimes: 0,
        not_offered: { orders: 0, current_millimes: 0 },
        left_out,
        services: [],
        items: [],
      },
    }),
  );
  await page.goto("/fr/contrats/grilles/nouvelle");
  await run(page).click();
  await expect(effect(page)).toContainText("Aucune commande sur la période");
  await expect(result(page)).toContainText("Les clients qui ont leur propre grille");
  left_out = 2;
  await run(page).click();
  await expect(effect(page)).toContainText("La grille en vigueur ne permet de calculer aucune");
  await expect(result(page)).not.toContainText("Aucune commande sur la période");
});
