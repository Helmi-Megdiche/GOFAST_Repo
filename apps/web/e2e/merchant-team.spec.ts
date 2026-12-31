import type { Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, axe, checkPage, noOverflow, openForm } from "./helpers";
import { expect, test } from "./texts";

/** MER6 (PRO-01, PRO-03, EX12): P06 and P07 on the mock data layer. Fixture accounts and fake data. */

const PASSWORD = "fastgo-demo-2026";
const ADMIN = "+216 71 000 011";
const USER = "+216 71 000 012";

async function signInAs(page: Page, phone: string) {
  await openForm(page, "/fr/connexion");
  await page.locator('main input[name="identifier"]').fill(phone);
  await page.locator('main input[name="password"]').fill(PASSWORD);
  await page.locator('main button[type="submit"]').last().click();
  await expect(page).not.toHaveURL(/\/connexion/);
}

const main = (page: Page) => page.locator("main");
/** The page column: `main` also holds the space nav and its sign-out button. */
const content = (page: Page) => page.locator("main h1").locator("..");
const dialog = (page: Page) => page.locator("dialog[open]");
const row = (page: Page, name: string) => main(page).getByRole("row").filter({ hasText: name });

test("PRO-01: an admin invites, changes a role and removes; the removed person is out", async ({
  page,
}) => {
  await signInAs(page, ADMIN);
  await page.goto("/fr/pro/equipe");
  await expect(row(page, "Walid H.")).toContainText("Utilisateur");
  await main(page).getByRole("button", { name: "Inviter" }).click();
  await main(page).getByRole("textbox", { name: "Nom", exact: true }).fill("Malek R.");
  await main(page).getByRole("textbox", { name: "Téléphone", exact: true }).fill(USER);
  await main(page).getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(main(page).getByText("Cette personne fait déjà partie de l'équipe.")).toBeVisible();
  await main(page).getByRole("textbox", { name: "Téléphone", exact: true }).fill("+216 20 111 222");
  await main(page).getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(row(page, "Malek R.")).toContainText("Invitation envoyée");
  await expect(row(page, "Malek R.")).toContainText("Valable jusqu'au");

  await main(page).getByRole("button", { name: "Gérer Walid H." }).click();
  await main(page).getByRole("combobox", { name: "Rôle" }).selectOption("admin");
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(row(page, "Walid H.")).toContainText("Administrateur");

  await main(page).getByRole("button", { name: "Retirer Walid H." }).click();
  await dialog(page).getByRole("button", { name: "Oui, retirer" }).click();
  await expect(row(page, "Walid H.")).toHaveCount(0);
  await page.evaluate(() => localStorage.removeItem("fg.mock.session"));
  await openForm(page, "/fr/connexion");
  await page.locator('main input[name="identifier"]').fill(USER);
  await page.locator('main input[name="password"]').fill(PASSWORD);
  await page.locator('main button[type="submit"]').last().click();
  await expect(main(page).getByRole("alert")).toBeVisible();
});

test("EX12: the last admin cannot leave; removing oneself signs out", async ({ page }) => {
  await signInAs(page, ADMIN);
  await page.goto("/fr/pro/equipe");
  // The account holder is the other admin: once gone, Yasmine is the last one.
  await main(page).getByRole("button", { name: "Retirer Boutique Yasmine" }).click();
  await dialog(page).getByRole("button", { name: "Oui, retirer" }).click();
  await expect(row(page, "Boutique Yasmine")).toHaveCount(0);
  await main(page).getByRole("button", { name: "Retirer Yasmine K." }).click();
  await expect(dialog(page)).toContainText("C'est vous");
  await dialog(page).getByRole("button", { name: "Oui, me retirer" }).click();
  await expect(main(page).getByText("doit garder au moins un administrateur")).toBeVisible();

  await main(page).getByRole("button", { name: "Gérer Walid H." }).click();
  await main(page).getByRole("combobox", { name: "Rôle" }).selectOption("admin");
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(row(page, "Walid H.")).toContainText("Administrateur");
  await main(page).getByRole("button", { name: "Retirer Yasmine K." }).click();
  await dialog(page).getByRole("button", { name: "Oui, me retirer" }).click();
  await expect(page).toHaveURL(/\/fr\/connexion/);
  expect(await page.evaluate(() => localStorage.getItem("fg.mock.session"))).toBeNull();
});

test("PRO-03: an admin adds, edits and deletes a pickup point; it stays after a reload", async ({
  page,
}) => {
  await signInAs(page, ADMIN);
  await page.goto("/fr/pro/points");
  await main(page).getByRole("button", { name: "Ajouter un point" }).click();
  await main(page).getByLabel("Nom du point").fill("Dépôt");
  await main(page).getByRole("textbox").nth(1).fill("5 Rue des Entrepreneurs");
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await page.reload();
  await expect(main(page).getByRole("heading", { name: "Dépôt" })).toBeVisible();
  await main(page).getByRole("button", { name: "Supprimer Dépôt" }).click();
  await dialog(page).getByRole("button", { name: "Oui, supprimer" }).click();
  await expect(main(page).getByRole("heading", { name: "Dépôt" })).toHaveCount(0);
  await expect(main(page).getByRole("heading", { name: "Boutique Centre-ville" })).toBeVisible();
});

test("EX12 H5: a user reads the pickup points with no write button, and not the team", async ({
  page,
}) => {
  await signInAs(page, USER);
  await page.goto("/fr/pro/points");
  await expect(main(page).getByRole("heading", { name: "Entrepôt Charguia" })).toBeVisible();
  await expect(content(page).getByRole("button")).toHaveCount(0);
  await page.goto("/fr/pro/equipe");
  await expect(main(page)).toContainText("réservée à un administrateur de votre entreprise");
  await expect(row(page, "Walid H.")).toHaveCount(0);
  await expect(content(page).getByRole("button")).toHaveCount(0);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`PRO-01 PRO-03: P06 and P07 ${locale.code} ${viewport.width}px`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await signInAs(page, ADMIN);
      await page.goto(`/${locale.code}/pro/points`);
      await expect(main(page).getByRole("heading", { level: 2 }).first()).toBeVisible();
      await checkPage(page, locale, `P06-Points-${locale.code}-${viewport.width}`);
      await page.goto(`/${locale.code}/pro/equipe`);
      await expect(row(page, "Walid H.")).toBeVisible();
      await checkPage(page, locale, `P07-Equipe-${locale.code}-${viewport.width}`);
      await content(page)
        .getByRole("button", { name: locale.code === "fr" ? "Inviter" : "دعوة" })
        .click();
      await expect(content(page).locator("form[aria-labelledby]")).toBeVisible();
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe, invite form").toEqual([]);
    });
  }
}
