import type { Page } from "@playwright/test";
import {
  FIRST_CODE,
  LOCALES,
  VIEWPORTS,
  axe,
  checkPage,
  formHydrated,
  noOverflow,
  openForm,
  shot,
} from "./helpers";
import { expect, test } from "./texts";

/** SEC2 (PRO-01, R101): the join page on the mock data layer. Fixture accounts, fake phones. */

const PASSWORD = "fastgo-demo-2026";
const ADMIN = "+216 71 000 011";
const OTHER_MERCHANT = "+216 71 000 002";
const INVITED = "+216 20 111 222";

const main = (page: Page) => page.locator("main");
const submit = (page: Page) => main(page).locator('button[type="submit"]').last();
const codeBox = (page: Page) => main(page).locator('input[autocomplete="one-time-code"]');

/** The admin's own screen makes the invitation, then the browser is the invited person's. */
async function invite(page: Page, phone: string) {
  await openForm(page, "/fr/connexion");
  await main(page).locator('input[name="identifier"]').fill(ADMIN);
  await main(page).locator('input[name="password"]').fill(PASSWORD);
  await submit(page).click();
  await expect(page).not.toHaveURL(/\/connexion/);
  await page.goto("/fr/pro/equipe");
  await main(page).getByRole("button", { name: "Inviter" }).click();
  await main(page).getByRole("textbox", { name: "Nom", exact: true }).fill("Malek R.");
  await main(page).getByRole("textbox", { name: "Téléphone", exact: true }).fill(phone);
  await main(page).getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(main(page).getByRole("status")).toHaveText("Invitation envoyée.");
  await page.evaluate(() => localStorage.removeItem("fg.mock.session"));
}

async function toCode(page: Page, phone: string, locale = "fr") {
  await openForm(page, `/${locale}/rejoindre`);
  await main(page).locator('input[name="phone"]').fill(phone);
  await submit(page).click();
  await expect(codeBox(page)).toBeVisible();
}

test("SEC2 PRO-01 R101: an invited person joins with their phone, its code and a password", async ({
  page,
}) => {
  await invite(page, INVITED);
  await toCode(page, INVITED);
  await codeBox(page).fill(FIRST_CODE);
  await submit(page).click();
  await expect(main(page)).toContainText("Boutique Yasmine vous invite dans son équipe.");
  await expect(main(page).getByText("Utilisateur", { exact: true })).toBeVisible();
  await expect(main(page).getByRole("heading", { level: 1 })).toBeFocused();
  await submit(page).click();
  await expect(main(page).locator('input[name="password"]')).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await main(page).locator('input[name="password"]').fill("long-enough-pass");
  await main(page).locator('input[name="terms"]').check();
  await submit(page).click();
  await expect(page).toHaveURL(/\/fr\/pro$/);
});

test("SEC2 R101: a phone that has an account is told so after the code, and joins nothing", async ({
  page,
}) => {
  await invite(page, OTHER_MERCHANT);
  await toCode(page, OTHER_MERCHANT);
  await expect(main(page)).not.toContainText("déjà un compte");
  await codeBox(page).fill(FIRST_CODE);
  await submit(page).click();
  await expect(main(page).getByRole("heading", { level: 1 })).toHaveText(
    "Ce numéro a déjà un compte",
  );
  await expect(main(page).locator('a[href$="/connexion"]')).toBeVisible();
  await main(page).getByRole("button", { name: "Utiliser un autre numéro" }).click();
  await formHydrated(page);
  await expect(main(page).locator('input[name="phone"]')).toBeVisible();
});

test("SEC2 PRO-01: a phone without an invitation is told so after the code", async ({ page }) => {
  await toCode(page, INVITED);
  await codeBox(page).fill(FIRST_CODE);
  await submit(page).click();
  await expect(main(page).getByRole("heading", { level: 1 })).toHaveText(
    "Aucune invitation pour ce numéro",
  );
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`SEC2 PRO-01: the join page ${locale.code} ${viewport.width}px, axe, no overflow`, async ({
      page,
    }) => {
      const name = (step: string) => `Rejoindre-${step}-${locale.code}-${viewport.width}`;
      await page.setViewportSize(viewport);
      await invite(page, INVITED);
      await page.goto(`/${locale.code}/rejoindre`);
      await checkPage(page, locale, name("1"));
      await toCode(page, INVITED, locale.code);
      await codeBox(page).fill(FIRST_CODE);
      await submit(page).click();
      await expect(main(page).locator('input[name="password"]')).toBeVisible();
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe, last step").toEqual([]);
      await shot(page, name("2"));
    });
  }
}
