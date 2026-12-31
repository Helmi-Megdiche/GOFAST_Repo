import { expect } from "@playwright/test";
import { test } from "./contract";
import { axe } from "./helpers";

// PRO-08: this build has no Shopify app, so its two pages are not there. They answer as every other unknown address does.
for (const [locale, title] of [
  ["fr", "Ce colis s'est perdu, pas le vôtre."],
  ["ar", "هذا الطرد ضاع، لا طردك."],
] as const)
  for (const path of ["shopify", "pro/api/shopify"])
    test(`PRO-08: /${locale}/${path} is the site's own not-found page`, async ({ page }) => {
      const answer = await page.goto(`/${locale}/${path}`);
      expect(answer?.status()).toBe(404);
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.locator("main")).toHaveCount(1);
      await expect(page.locator("main h1")).toHaveText(title);
      await expect(page.getByRole("banner")).toBeVisible();
      expect(await axe(page)).toEqual([]);
    });
