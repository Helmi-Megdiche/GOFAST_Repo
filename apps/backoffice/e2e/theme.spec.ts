import { expect, test } from "@playwright/test";
import { fakeApi, me } from "./helpers";

// T35 (ESP-07): the back-office follows the device; the choice of the user menu stays. The contrasts are read in both modes by every
// page check (packages/config/e2e/axe.ts).

test("T35 the back-office follows the device, then keeps the choice", async ({ page }) => {
  await fakeApi(page, { me: me("admin") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/fr/commandes");
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: "Nadia B." }).click();
  await page.getByRole("button", { name: "Passer en mode clair" }).click();
  await expect(html).toHaveAttribute("data-theme", "light");
  await page.reload();
  await expect(html).toHaveAttribute("data-theme", "light");
  await page.getByRole("button", { name: "Nadia B." }).click();
  await page.getByRole("link", { name: "عربي" }).click();
  await expect(html).toHaveAttribute("lang", "ar");
  await expect(html).toHaveAttribute("data-theme", "light");
});
