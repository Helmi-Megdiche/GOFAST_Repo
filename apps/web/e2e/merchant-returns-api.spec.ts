import { type Page, type Route } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { expect, test } from "./contract";
import { NOTIFICATIONS, apiError, uuid } from "./contract-fixtures";
import { LOCALES, VIEWPORTS, checkPage } from "./helpers";

/**
 * PRO-09: /pro/retours and its link on P01, on the API adapter. Every /v1 call is answered here with
 * page.route: no API runs. Fake names and figures.
 */

type S = components["schemas"];
type Analysis = S["ReturnsAnalysis"];

/** 22 December 2026, 10:30 in Tunis: the last 30 days are 23 November to 22 December. */
const NOW = new Date("2026-12-22T09:30:00Z");
const COMPANY = uuid(1);
const LONG_PRODUCT = "Ensemble-pyjama-en-coton-biologique-taille-unique-modele-hiver-2026";

const city = (
  n: number,
  name: string,
  name_ar: string,
  delivered: number,
  returned: number,
  main_reason: Analysis["cities"]["rows"][number]["main_reason"],
) => ({ zone_id: uuid(100 + n), name, name_ar, name_en: name, delivered, returned, main_reason });

const ANALYSIS: Omit<Analysis, "from" | "to"> = {
  generated_at: "2026-12-22T08:00:00Z",
  total: { delivered: 120, returned: 40 },
  reasons: [
    { reason_code: "recipientAbsent", count: 20 },
    { reason_code: "recipientRefused", count: 10 },
    { reason_code: "addressIncorrect", count: 6 },
  ],
  without_reason: 4,
  cities: {
    rows: [
      city(1, "La Marsa", "المرسى", 30, 10, "recipientAbsent"),
      {
        zone_id: null,
        name: null,
        name_ar: null,
        name_en: null,
        delivered: 0,
        returned: 2,
        main_reason: null,
      },
    ],
    others: { count: 1, returned: 1 },
  },
  products: {
    rows: [
      { content: "Robe d'été", delivered: 27, returned: 9, main_reason: "recipientRefused" },
      { content: LONG_PRODUCT, delivered: 5, returned: 4, main_reason: "addressIncorrect" },
      { content: null, delivered: 10, returned: 3, main_reason: null },
    ],
    others: { count: 12, returned: 15 },
  },
};

const EMPTY: Omit<Analysis, "from" | "to"> = {
  generated_at: "2026-12-22T08:00:00Z",
  total: { delivered: 0, returned: 0 },
  reasons: [],
  without_reason: 0,
  cities: { rows: [], others: { count: 0, returned: 0 } },
  products: { rows: [], others: { count: 0, returned: 0 } },
};

const DASHBOARD: S["MerchantDashboard"] = {
  generated_at: "2026-12-22T08:00:00Z",
  parcels: { in_progress: 7, to_collect_today: 2, delivery_failed: 0 },
  deliveries_by_day: Array.from({ length: 14 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 11, 9 + i)).toISOString().slice(0, 10),
    delivered: (i % 5) + 2,
  })),
  results_30d: { delivered: 9, returned: 3 },
  return_reasons: [{ reason_code: "recipientAbsent", count: 2 }],
  cod: null,
};

async function fakeApi(page: Page, role: "admin" | "user" = "admin") {
  const state = {
    analysis: ANALYSIS,
    failures: 0,
    /** The from and to of every read of the analysis. */
    asked: [] as { from: string; to: string }[],
  };
  await page.clock.setFixedTime(NOW);
  await page.addInitScript(
    (session) => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem("fg.mock.session", JSON.stringify(session));
    },
    {
      accountId: COMPANY,
      userId: COMPANY,
      role,
      kind: "merchant",
      contract: "validated",
      phoneVerified: true,
      maskedPhone: "+216 20 ••• 011",
    },
  );
  await page.route("**/v1/**", async (route: Route) => {
    const url = new URL(route.request().url());
    const reply = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (url.pathname === "/v1/me")
      return reply(200, {
        account_id: COMPANY,
        user_id: COMPANY,
        kind: "merchant",
        role,
        contract: "validated",
        phone_verified: true,
        email_verified: false,
        password_set: true,
        name: "Boutique Test",
        phone: "+21620000011",
        email: null,
        google: false,
        locale: "fr",
        notifications: NOTIFICATIONS,
        suspended: false,
      });
    if (url.pathname === "/v1/me/company")
      return reply(200, {
        id: COMPANY,
        status: "active",
        legal_name: "Boutique Test",
        tax_number: "0000000/A/M/000",
        billing_address: null,
        created_at: "2026-01-05T08:00:00Z",
      });
    if (url.pathname === "/v1/me/merchant-dashboard") return reply(200, DASHBOARD);
    // R208: P01 also asks for the orders whose price waits.
    if (url.pathname === "/v1/orders") return reply(200, { items: [], next_cursor: null });
    if (url.pathname === "/v1/recurring-orders") return reply(200, { items: [] });
    if (url.pathname === "/v1/me/returns-analysis") {
      const from = url.searchParams.get("from")!;
      const to = url.searchParams.get("to")!;
      state.asked.push({ from, to });
      if (state.failures > 0) {
        state.failures -= 1;
        return reply(500, apiError(500));
      }
      return reply(200, { from, to, ...state.analysis });
    }
    return route.fulfill({ status: 501 });
  });
  return state;
}

const main = (page: Page) => page.locator("main");
const reasons = (page: Page) => main(page).locator('[data-returns="reasons"] li');
const rows = (page: Page, table: "cities" | "products") =>
  main(page).locator(`[data-returns="${table}"] tbody tr`);
const period = (page: Page) => main(page).getByRole("combobox", { name: "Période" });

test("PRO-09: the figures, the reasons, the cities and the products of the last 30 days", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await page.goto("/fr/pro/retours");
  await expect(main(page).getByRole("heading", { level: 1, name: "Retours" })).toBeVisible();
  await expect(reasons(page)).toHaveCount(4);
  expect(api.asked[0]).toEqual({ from: "2026-11-23", to: "2026-12-22" });

  for (const text of ["Colis retournés", "Taux de retour", "Colis livrés", "25 %", "120"])
    await expect(main(page).getByText(text).first()).toBeVisible();
  // Percent of ALL the returns (40), the parcels with no attempt included.
  await expect(reasons(page).nth(0)).toContainText("Destinataire absent");
  await expect(reasons(page).nth(0)).toContainText("20");
  await expect(reasons(page).nth(0)).toContainText("50 %");
  await expect(reasons(page).nth(3)).toContainText("Renvoyé sans livraison tentée");
  await expect(reasons(page).nth(3)).toContainText("10 %");

  await expect(rows(page, "cities").nth(0)).toContainText("La Marsa");
  await expect(rows(page, "cities").nth(0)).toContainText("25 %");
  await expect(rows(page, "cities").nth(1)).toContainText("Ville non précisée");
  await expect(rows(page, "cities").nth(1)).toContainText("Aucun motif");
  await expect(main(page).getByText("Et 1 autre ville, 1 retour")).toBeVisible();

  await expect(rows(page, "products").nth(0)).toContainText("Robe d'été");
  await expect(rows(page, "products").nth(0).locator('[dir="auto"]')).toHaveText("Robe d'été");
  await expect(rows(page, "products").nth(2)).toContainText("Contenu non précisé");
  await expect(main(page).getByText("Et 12 autres produits, 15 retours")).toBeVisible();
  await expect(main(page).getByText(/Un produit correspond au contenu/)).toBeVisible();
});

test("PRO-09: a user sees the page, its nav entry and the link on the home", async ({ page }) => {
  await fakeApi(page, "user");
  await page.goto("/fr/pro");
  await main(page).getByRole("link", { name: "Voir l'analyse" }).click();
  await expect(page).toHaveURL(/\/fr\/pro\/retours$/);
  await expect(reasons(page)).toHaveCount(4);
  await expect(
    page.getByRole("navigation", { name: "Mon espace" }).getByText("Retours"),
  ).toHaveAttribute("aria-current", "page");
});

test("PRO-09: a month is asked whole, kept in the URL and through a reload", async ({ page }) => {
  const api = await fakeApi(page);
  await page.goto("/fr/pro/retours");
  await expect(reasons(page)).toHaveCount(4);

  await period(page).selectOption("2026-11");
  await expect(page).toHaveURL(/\?mois=2026-11$/);
  await expect.poll(() => api.asked.at(-1)).toEqual({ from: "2026-11-01", to: "2026-11-30" });
  await expect(reasons(page)).toHaveCount(4);

  await page.reload();
  await expect(period(page)).toHaveValue("2026-11");
  await expect(reasons(page)).toHaveCount(4);
  expect(api.asked.at(-1)).toEqual({ from: "2026-11-01", to: "2026-11-30" });

  // The current month ends today.
  await period(page).selectOption("2026-12");
  await expect.poll(() => api.asked.at(-1)).toEqual({ from: "2026-12-01", to: "2026-12-22" });

  await period(page).selectOption("");
  await expect(page).toHaveURL(/\/pro\/retours$/);
  await expect.poll(() => api.asked.at(-1)).toEqual({ from: "2026-11-23", to: "2026-12-22" });
});

test("PRO-09: a month that is not offered reads as the last 30 days", async ({ page }) => {
  const api = await fakeApi(page);
  await page.goto("/fr/pro/retours?mois=2019-13");
  await expect(reasons(page)).toHaveCount(4);
  await expect(period(page)).toHaveValue("");
  expect(api.asked[0]).toEqual({ from: "2026-11-23", to: "2026-12-22" });
});

test("PRO-09: a period with nothing says so", async ({ page }) => {
  const api = await fakeApi(page);
  api.analysis = EMPTY;
  await page.goto("/fr/pro/retours");
  await expect(main(page).getByText("Aucun retour sur la période")).toBeVisible();
  await expect(main(page).getByText("Aucune livraison sur la période")).toBeVisible();
  await expect(main(page).locator("table")).toHaveCount(0);
});

test("PRO-09: a failed read says so and asks again", async ({ page }) => {
  const api = await fakeApi(page);
  api.failures = 1;
  await page.goto("/fr/pro/retours");
  await expect(main(page).getByRole("alert")).toContainText("Impossible de charger vos retours.");
  await main(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(reasons(page)).toHaveCount(4);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`PRO-09: the page renders in ${locale.code} at ${viewport.width}`, async ({ page }) => {
      await fakeApi(page);
      await page.setViewportSize(viewport);
      await page.goto(`/${locale.code}/pro/retours`);
      await expect(reasons(page)).toHaveCount(4);
      await checkPage(page, locale, `pro09-${locale.code}-${viewport.width}`);
    });
  }
}
