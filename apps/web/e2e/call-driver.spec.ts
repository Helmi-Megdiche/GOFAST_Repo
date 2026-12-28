import type { Page } from "@playwright/test";
import ar from "@fastgo/i18n/ar";
import fr from "@fastgo/i18n/fr";
import { LOCALES, VIEWPORTS, axe, noOverflow, openForm } from "./helpers";
import { expect, test } from "./texts";

/** SUI-08: the masked call to the driver on C03, mock adapter. */

/** A fixture order in transit, and one handed over: fixtures/orders.ts. */
const ON_THE_WAY = "FG-7K4M-2QXP";
const HANDED_OVER = "FG-5A1D-0008";
const TEXTS = { fr: fr.maskedCall, ar: ar.maskedCall };

async function signIn(page: Page) {
  await openForm(page, "/fr/connexion");
  await page.getByRole("textbox", { name: "Téléphone ou e-mail" }).fill("+216 98 000 001");
  await page.locator('input[name="password"]').fill("fastgo-demo-2026");
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).not.toHaveURL(/\/connexion/);
}

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`SUI-08 calls the driver (${locale.code}, ${viewport.width})`, async ({ page }) => {
      const t = TEXTS[locale.code];
      await page.setViewportSize(viewport);
      await signIn(page);
      await page.goto(`/${locale.code}/compte/commandes/${ON_THE_WAY}`);
      const name = page.getByText("Sami", { exact: true }).first();
      await expect(name).toBeVisible();
      expect((await name.boundingBox())!.height, "the name on one line").toBeLessThan(40);
      const button = page.getByRole("button", { name: t.button, exact: true });
      await button.click();
      const dialog = page.getByRole("dialog", { name: t.title });
      await expect(dialog).toContainText(t.body);
      await expect(dialog).toContainText(t.private);
      expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
      expect(await axe(page), "axe violations").toEqual([]);
      await dialog.getByRole("button", { name: t.confirm, exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(page.getByRole("status").filter({ hasText: t.ringing })).toBeVisible();
      expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
    });
  }
}

test("SUI-08 offers no call once the order is handed over", async ({ page }) => {
  await signIn(page);
  await page.goto(`/fr/compte/commandes/${HANDED_OVER}`);
  await expect(page.locator("main")).toContainText(HANDED_OVER);
  await expect(page.getByRole("button", { name: fr.maskedCall.button })).toHaveCount(0);
});
