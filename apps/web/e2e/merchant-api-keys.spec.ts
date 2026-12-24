import { expect, test, type Page } from "@playwright/test";
import { axe, openForm } from "./helpers";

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
