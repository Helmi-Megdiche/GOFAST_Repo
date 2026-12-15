import { expect, test } from "@playwright/test";
import { LOCALES, VIEWPORTS, alertOf, apiError, checkPage, fakeApi, me } from "./helpers";
import { FULL, MONEY_NULL, RISK_ID_A, SPARSE, WEEK } from "./dashboard-fixtures";

// 26d BO-01, DR01, DR02 (A01): the dashboard, read only, against a faked /v1. The fake answers are typed on the contract.

const DR01_ROLES = [
  "management",
  "operations",
  "agent",
  "logistics",
  "customer_service",
  "admin",
] as const;
const NO_ACCESS = ["accountant", "cashier"] as const;
const answer = (query: URLSearchParams) =>
  query.get("period") === "7d" ? { status: 200, body: WEEK } : { status: 200, body: FULL };

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO-01 A01 in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await fakeApi(page, { me: me("management"), dashboard: answer });
      await page.goto(`/${locale.code}/tableau-de-bord`);
      await expect(page.locator("main h1")).toBeVisible();
      await expect(page.getByText("FG-R9XT-4MLA").first()).toBeVisible();
      await expect(page.locator("#money-title")).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

for (const role of DR01_ROLES) {
  test(`DR01 the ${role} opens the dashboard`, async ({ page }) => {
    await fakeApi(page, { me: me(role), dashboard: answer });
    await page.goto("/fr/tableau-de-bord");
    await expect(page.locator("main h1")).toHaveText("Tableau de bord");
    await expect(page.getByRole("link", { name: "FG-R9XT-4MLA" })).toBeVisible();
  });
}

for (const role of NO_ACCESS) {
  test(`DR01 the ${role} gets no access, and no dashboard is requested`, async ({ page }) => {
    const api = await fakeApi(page, { me: me(role), dashboard: answer });
    await page.goto("/fr/tableau-de-bord");
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    expect(api.calls.filter((c) => c.path === "/v1/dashboard")).toEqual([]);
  });
}

test("DR01 the API's 403 is the no-access page", async ({ page }) => {
  await fakeApi(page, { me: me("agent"), dashboard: apiError(403, "ACCESS_DENIED") });
  await page.goto("/fr/tableau-de-bord");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
});

test("BO-01 a failure offers a retry, and the retry reads again", async ({ page }) => {
  const api = await fakeApi(page, { me: me("agent"), dashboard: apiError(500, "INTERNAL_ERROR") });
  await page.goto("/fr/tableau-de-bord");
  await expect(alertOf(page)).toContainText("ne répond pas");
  api.dashboard = { status: 200, body: SPARSE };
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByRole("heading", { name: "Commandes à risque" })).toBeVisible();
});

test("BO-01 the period tabs set the address and the API query", async ({ page }) => {
  const api = await fakeApi(page, { me: me("management"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  await expect(page.getByRole("link", { name: "Aujourd'hui" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByRole("heading", { name: "Commandes par heure" })).toBeVisible();
  await page.getByRole("link", { name: "7 jours" }).click();
  await expect(page).toHaveURL(/\/fr\/tableau-de-bord\?period=7d$/);
  await expect(page.getByRole("link", { name: "7 jours" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "Commandes par heure" })).toHaveCount(0);
  expect(api.calls.filter((c) => c.path === "/v1/dashboard").map((c) => c.search)).toEqual([
    "?period=today",
    "?period=7d",
  ]);
  await page.goto("/fr/tableau-de-bord?period=bogus");
  await expect(page.getByRole("link", { name: "Aujourd'hui" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("BO-01 counters: percentages are worked out on screen, the comparison is a percent", async ({
  page,
}) => {
  await fakeApi(page, { me: me("management"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  const main = page.locator("main");
  await expect(main).toContainText("+12 %");
  await expect(main).toContainText("75 %");
  await expect(main).toContainText("88 %");
  await expect(main).not.toContainText("90 %");
  await expect(main).not.toContainText("95 %");
  await page.getByRole("link", { name: "7 jours" }).click();
  await expect(main).toContainText("Pas de comparaison");
});

test("BO-01 the hours chart has an accessible table with the same numbers", async ({ page }) => {
  await fakeApi(page, { me: me("management"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  await page.getByText("Voir les chiffres heure par heure").click();
  const table = page.getByRole("table", { name: /Commandes créées par heure/ });
  await expect(table.getByRole("row")).toHaveCount(25);
  await expect(table.getByRole("row", { name: /^09:00/ })).toContainText("6");
});

test("DR02 the money block shows with money, in millimes formatted, and is absent without", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("management"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  await expect(page.locator("#money-title")).toBeVisible();
  await expect(page.locator("main")).toContainText("1 250,500 TND".replace(" ", " "));
  api.dashboard = { status: 200, body: SPARSE };
  await page.getByRole("button", { name: "Actualiser" }).click();
  await expect(page.getByRole("heading", { name: "À traiter maintenant" })).toBeVisible();
  await expect(page.locator("#money-title")).toHaveCount(0);
  expect(api.calls.filter((c) => c.path === "/v1/dashboard")).toHaveLength(2);
});

test("DR02 a money block with null values says not available yet, never 0", async ({ page }) => {
  await fakeApi(page, { me: me("admin"), dashboard: { status: 200, body: MONEY_NULL } });
  await page.goto("/fr/tableau-de-bord");
  const money = page.locator("section", { has: page.locator("#money-title") });
  await expect(money.getByText("Pas encore disponible")).toHaveCount(3);
  await expect(money).not.toContainText("0,000");
});

test("BO-01 nulls are labelled 'not available yet', never 0", async ({ page }) => {
  await fakeApi(page, { me: me("agent"), dashboard: { status: 200, body: SPARSE } });
  await page.goto("/fr/tableau-de-bord");
  const drivers = page.locator("section", { has: page.locator("#drivers-title") });
  await expect(drivers.getByText("Pas encore disponible")).toHaveCount(2);
  await expect(drivers).toContainText("2");
  const handle = page.locator("section", { has: page.locator("#handle-title") });
  await expect(handle.getByText("Pas encore disponible")).toHaveCount(2);
  const tiles = page.locator("section[aria-label='Activité']");
  await expect(tiles.getByText("Pas encore disponible")).toHaveCount(2);
  await expect(page.getByText("Aucune commande à risque.")).toBeVisible();
});

test("BO-01 to-handle links go to existing screens, and at-risk orders to the detail", async ({
  page,
}) => {
  await fakeApi(page, { me: me("operations"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  const handle = page.locator("section", { has: page.locator("#handle-title") });
  await expect(
    handle.getByRole("link", { name: /Ouvrir.*Commandes sans livreur/ }),
  ).toHaveAttribute("href", "/fr/dispatch");
  await expect(handle.getByRole("link", { name: /Ouvrir.*Incidents ouverts/ })).toHaveAttribute(
    "href",
    "/fr/incidents",
  );
  await expect(handle.getByRole("link", { name: /Ouvrir.*à confirmer/ })).toHaveAttribute(
    "href",
    "/fr/a-confirmer",
  );
  const row = page.getByRole("row", { name: /FG-R9XT-4MLA/ });
  await expect(row).toContainText("Sami K.");
  await expect(row).toContainText("Dépassé de");
  await expect(page.getByRole("row", { name: /FG-2B8D-9WZQ/ })).toContainText(
    "Pas encore d'échéance",
  );
  await expect(page.getByRole("row", { name: /FG-7K4M-2QXP/ })).toContainText("Sans livreur");
  await page.getByRole("link", { name: "FG-R9XT-4MLA" }).click();
  await expect(page).toHaveURL(new RegExp(`/fr/commandes/${RISK_ID_A}$`));
});
