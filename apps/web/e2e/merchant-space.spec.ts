import type { Page } from "@playwright/test";
import { NEW_ACCOUNT_LIMITS } from "@fastgo/domain";
import { LOCALES, MORNING, VIEWPORTS, checkPage, openForm } from "./helpers";
import { expect, test } from "./texts";

/** MER7 (PRO-02, PRO-04, PRO-05, PRO-09, P01): the merchant space on the mock data layer. Fake data. */

const PASSWORD = "fastgo-demo-2026";
const ADMIN = "+216 71 000 011";
/** A company whose contract waits for its approval. */
const PENDING = "+216 71 000 002";
const PAYOUT = "00000000-0000-4000-8000-000000000012";

async function signIn(page: Page, phone = ADMIN) {
  await openForm(page, "/fr/connexion");
  await page.locator('main input[name="identifier"]').fill(phone);
  await page.locator('main input[name="password"]').fill(PASSWORD);
  await page.locator('main button[type="submit"]').last().click();
  await expect(page).not.toHaveURL(/\/connexion/);
}

const main = (page: Page) => page.locator("main");

const FILE = {
  name: "commandes-exemple.csv",
  mimeType: "text/csv",
  buffer: Buffer.from("nom;telephone\nExemple;+21620000000\n"),
};

async function fillImport(page: Page, locale: string) {
  await page.goto(`/${locale}/pro/import`);
  await main(page).locator('input[type="file"]').setInputFiles(FILE);
  await expect(main(page).getByText(FILE.name)).toBeVisible();
  await main(page).locator('[data-field="zoneId"]').selectOption({ index: 1 });
  await main(page).locator('[data-field="slot"]').selectOption({ index: 1 });
}

const PAGES = [
  { path: "/pro", name: "p01", ready: "[data-chart]" },
  { path: "/pro/retours", name: "pro09", ready: "tbody tr" },
  { path: "/pro/import", name: "p02", ready: '[data-field="slot"]' },
  { path: "/pro/cod", name: "p04", ready: "tbody tr" },
  { path: `/pro/cod/${PAYOUT}`, name: "p05", ready: "[data-net]" },
  { path: "/pro/releves", name: "pro05", ready: "tbody tr" },
  { path: "/pro/entreprise", name: "pro01", ready: "[data-company] a[href$='/pro/releves']" },
  { path: "/pro/email", name: "esp01", ready: 'input[type="email"]' },
];

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    // One page, one test (CI8): the eight in one test took 18 s of their 30.
    for (const item of PAGES)
      test(`PRO-01 PRO-02 PRO-04 PRO-05 PRO-09: ${item.name} renders in ${locale.code} at ${viewport.width}`, async ({
        page,
      }) => {
        await page.clock.setFixedTime(MORNING);
        await page.setViewportSize(viewport);
        await signIn(page);
        await page.goto(`/${locale.code}${item.path}`);
        await expect(main(page).locator(item.ready).first()).toBeVisible();
        await checkPage(page, locale, `mer7-${item.name}-${locale.code}-${viewport.width}`);
      });

    test(`PRO-02: p03, the import report, renders in ${locale.code} at ${viewport.width}`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(MORNING);
      await page.setViewportSize(viewport);
      await signIn(page);
      await fillImport(page, locale.code);
      await main(page)
        .locator('main form button[type="submit"], form button[type="submit"]')
        .click();
      await expect(main(page).locator("tbody tr")).toHaveCount(1);
      await checkPage(page, locale, `mer7-p03-${locale.code}-${viewport.width}`);
    });
  }
}

for (const locale of LOCALES) {
  test(`SEC3 R104 PRO-02: before the contract is approved the import says what waits for it ${locale.code}`, async ({
    page,
  }) => {
    await page.setViewportSize(VIEWPORTS[VIEWPORTS.length - 1]!);
    await signIn(page, PENDING);
    await page.goto(`/${locale.code}/pro/import`);
    await expect(main(page)).toContainText(
      locale.code === "ar" ? "لم يُعتمد عقدك بعد" : "Votre contrat n'est pas encore validé",
    );
    // both limits of a company not approved yet, with their figures
    const { companyOrders, waitingOrders } = NEW_ACCOUNT_LIMITS;
    for (const limit of locale.code === "ar"
      ? [`${companyOrders} طلبات على الأكثر`, `أكثر من ${waitingOrders} طلبات`]
      : [`au plus ${companyOrders} commandes`, `au plus ${waitingOrders} commandes`])
      await expect(main(page)).toContainText(limit);
    await expect(main(page).locator('option[value="account"]')).toBeDisabled();
    await checkPage(page, locale, `p02-contract-${locale.code}`);
  });
}

test("T08 PRO-02: the check, the focus on the report, then the created orders", async ({
  page,
}) => {
  await page.clock.setFixedTime(MORNING);
  await signIn(page);
  await fillImport(page, "fr");
  await main(page).getByRole("button", { name: "Vérifier le fichier" }).click();
  await expect(main(page).getByRole("heading", { name: "Vérifiez votre import" })).toBeFocused();
  await main(page).getByRole("button", { name: "Créer les 2 commandes valides" }).click();
  await expect(main(page).getByRole("heading", { name: "Import terminé" })).toBeFocused();
  await expect(main(page)).toContainText("FG-7K4M-2QXP");
});

test("PRO-05: with room, the cells of the merchant's lists take back their 12 px", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  await page.goto("/fr/pro/factures");
  const cell = main(page).locator("tbody td").first();
  await expect(cell).toHaveCSS("padding-inline-start", "12px");
});
