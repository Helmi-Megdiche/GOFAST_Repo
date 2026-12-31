import type { Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, axe, checkPage, openForm } from "./helpers";
import { expect, test } from "./texts";

/** PRO-07 (P08): the API keys page on the mock data layer. Fixture accounts and fake data. */

const main = (page: Page) => page.locator("main");

async function signInAs(page: Page, phone: string) {
  await openForm(page, "/fr/connexion");
  await page.locator('main input[name="identifier"]').fill(phone);
  await page.locator('main input[name="password"]').fill("fastgo-demo-2026");
  await page.locator('main button[type="submit"]').last().click();
  await expect(page).not.toHaveURL(/\/connexion/);
}

test("PRO-07 P08: an admin creates a key seen once, only its end is kept, then revokes it", async ({
  page,
}) => {
  await signInAs(page, "+216 71 000 011");
  await page.goto("/fr/pro/api");
  await main(page).getByRole("button", { name: "Créer une clé" }).click();
  await main(page).getByRole("textbox", { name: "Nom", exact: true }).fill("Nouveau site");
  await main(page).getByRole("button", { name: "Créer la clé" }).click();
  const field = main(page).getByRole("textbox", { name: "Clé secrète" });
  await expect(field).toHaveValue(/^fg_test_[0-9a-f]{64}$/);
  const secret = await field.inputValue();
  expect(await axe(page), "axe, shown key").toEqual([]);
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  expect(stored).not.toContain(secret.slice("fg_test_".length));
  await main(page).getByRole("button", { name: "J'ai copié la clé" }).click();
  await page.reload();
  const row = main(page).getByRole("row").filter({ hasText: "Nouveau site" });
  await expect(row).toContainText(`fg_test_••••••${secret.slice(-4)}`);
  await expect(field).toHaveCount(0);
  await main(page).getByRole("button", { name: "Révoquer Nouveau site" }).click();
  await page.locator("dialog[open]").getByRole("button", { name: "Oui, révoquer" }).click();
  await expect(row).toContainText("Révoquée le");
});

test("PRO-07 EX13: on the mock, an admin adds a webhook, sees its secret once and deletes it", async ({
  page,
}) => {
  await signInAs(page, "+216 71 000 011");
  await page.goto("/fr/pro/api");
  const url = "https://nouveau.example/gofast";
  await main(page).getByRole("button", { name: "Ajouter un webhook" }).click();
  await main(page).getByRole("textbox", { name: "Adresse", exact: true }).fill(url);
  await main(page).getByRole("button", { name: "Ajouter le webhook" }).click();
  const field = main(page).getByRole("textbox", { name: "Secret de signature" });
  await expect(field).toHaveValue(/^whsec_[A-Za-z0-9+/]{43}=$/);
  const secret = await field.inputValue();
  expect(await axe(page), "axe, shown secret").toEqual([]);
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  expect(stored).not.toContain(secret.slice("whsec_".length));
  await main(page).getByRole("button", { name: "J'ai copié le secret" }).click();
  await page.reload();
  const row = main(page).getByRole("row").filter({ hasText: url });
  await expect(row).toContainText("Aucun envoi");
  await expect(field).toHaveCount(0);
  await main(page)
    .getByRole("button", { name: `Supprimer ${url}` })
    .click();
  await page.locator("dialog[open]").getByRole("button", { name: "Oui, supprimer" }).click();
  await expect(row).toHaveCount(0);
});

for (const locale of LOCALES) {
  test(`SEC3 R104 PRO-07: before the contract is approved only a test key and a test webhook are offered ${locale.code}`, async ({
    page,
  }) => {
    await page.setViewportSize(VIEWPORTS[VIEWPORTS.length - 1]!);
    await signInAs(page, "+216 71 000 002"); // merchant, contract pending
    await page.goto(`/${locale.code}/pro/api`);
    const ar = locale.code === "ar";
    await expect(main(page)).toContainText(
      ar ? "لم يُعتمد عقدك بعد" : "Votre contrat n'est pas encore validé",
    );
    const live = main(page).locator('input[type="radio"][value="live"]');
    const test = main(page).locator('input[type="radio"][value="test"]');
    for (const heading of ["#api-keys-heading", "#webhooks-heading"]) {
      await main(page).locator(`section:has(${heading})`).getByRole("button").first().click();
      await expect(live).toBeDisabled();
      await expect(test).toBeChecked();
      await checkPage(page, locale, `p08-contract-${heading.slice(1, 5)}-${locale.code}`);
      await main(page)
        .locator("form")
        .getByRole("button", { name: ar ? "إلغاء" : "Annuler" })
        .click();
    }
  });
}

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`PRO-08 P08: the WooCommerce card leads to its page ${locale.code} ${viewport.width}px, axe, no overflow`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await signInAs(page, "+216 71 000 011");
      await page.goto(`/${locale.code}/pro/api`);
      await checkPage(page, locale, `P08-API-mock-${locale.code}-${viewport.width}`);
      await main(page).locator('a[href$="/pro/api/woocommerce"]').click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/pro/api/woocommerce$`));
      await expect(
        main(page).getByRole("listitem").filter({ hasText: "WordPress 6.8" }),
      ).toBeVisible();
      await checkPage(page, locale, `P08-WooCommerce-${locale.code}-${viewport.width}`);
    });
  }
}

test("PRO-08: a member downloads the WooCommerce extension as a zip", async ({ page }) => {
  await signInAs(page, "+216 71 000 012");
  await page.goto("/fr/pro/api");
  await main(page).getByRole("link", { name: "Connecter", exact: true }).click();
  const link = main(page).getByRole("link", { name: "Télécharger l'extension" });
  const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
  expect(download.suggestedFilename()).toBe("apex-delivery-woocommerce.zip");
  const response = await page.request.get((await link.getAttribute("href"))!);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toBe("application/zip");
  expect(response.headers()["content-disposition"]).toContain("attachment");
  const body = await response.body();
  expect(body.subarray(0, 2).toString()).toBe("PK");
  // The names of a zip are stored as plain text.
  expect(body.includes("gofast-delivery/gofast-delivery.php")).toBe(true);
});
