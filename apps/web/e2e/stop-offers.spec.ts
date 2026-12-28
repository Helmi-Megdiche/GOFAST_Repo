import type { Page } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import { axe, LOCALES, noOverflow, VIEWPORTS, watchCspViolations } from "./helpers";
import { expect, test } from "./texts";

// BO-18 (YB1): the link that stops the offers, on the mock.
const TOKEN = "Fx7kM2qPzR9tLw3NvB8cYa";
const UNKNOWN = "Zz0unknown0token0000AA";
const LIMITED = "Zz0limited0token0000AA";

const clean = async (page: Page) => {
  await expect(page.locator("h1")).toHaveCount(1);
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
  expect(await axe(page)).toEqual([]);
};

// ZA8: where GET /v1/offer-opt-outs/{token}, the address of the e-mails' List-Unsubscribe header, sends a person.
test("BO-18 the link without a language opens the page", async ({ page }) => {
  await page.goto(`/stop/${TOKEN}`);
  await expect(page).toHaveURL(new RegExp(`/fr/stop/${TOKEN}$`));
  await expect(page.locator("h1")).toHaveText(messages.fr.offerOptOut.title);
});

for (const locale of LOCALES) {
  const t = messages[locale.code].offerOptOut;
  for (const viewport of VIEWPORTS) {
    test(`BO-18 opening does nothing, the button stops the offers, ${locale.code} at ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const violations = watchCspViolations(page);
      const response = await page.goto(`/${locale.code}/stop/${TOKEN}`);
      expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
      expect(response?.headers()["cache-control"]).toContain("no-store");
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
        "content",
        "noindex, nofollow",
      );
      await expect(page).not.toHaveTitle(new RegExp(TOKEN));
      await expect(page.locator("html")).toHaveAttribute("dir", locale.dir);
      await expect(page.locator("h1")).toHaveText(t.title);
      await expect(page.locator("main")).toContainText(t.orders);
      await expect(page.locator("main button")).toHaveCount(1);
      await clean(page);

      await page.getByRole("button", { name: t.button }).click();
      await expect(page.locator("h1")).toHaveText(t.doneTitle);
      await expect(page.locator("h1")).toBeFocused();
      await expect(page.locator("main")).toContainText(t.again);
      await expect(page.locator("main button")).toHaveCount(0);
      await clean(page);
      expect(violations).toEqual([]);
    });

    test(`BO-18 unknown link, too many tries and no network, ${locale.code} at ${viewport.width}px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto(`/${locale.code}/stop/${UNKNOWN}`);
      await page.getByRole("button", { name: t.button }).click();
      await expect(page.locator("h1")).toHaveText(t.unknownTitle);
      await expect(page.locator("main")).toContainText(t.unknownText);
      await clean(page);

      await page.goto(`/${locale.code}/stop/${LIMITED}`);
      await page.getByRole("button", { name: t.button }).click();
      await expect(page.locator("main")).toContainText(t.wait);
      await clean(page);

      await page.goto(`/${locale.code}/stop/${TOKEN}`);
      await page.evaluate(() => localStorage.setItem("fg.mock.failNext:offerOptOut", "true"));
      await page.getByRole("button", { name: t.button }).click();
      await expect(page.locator("main")).toContainText(t.unavailable);
      await clean(page);
      await page.getByRole("button", { name: t.retry }).click();
      await expect(page.locator("h1")).toHaveText(t.doneTitle);
    });
  }
}

test.describe("screenshots", () => {
  test.use({ deviceScaleFactor: 2 });
  test.skip(!process.env.SHOTS, "only when screenshots are asked for");

  for (const [name, locale, width, height] of [
    ["fr", "fr", 1440, 900],
    ["ar", "ar", 1440, 900],
    ["en", "en", 1440, 900],
    ["fr-360", "fr", 360, 800],
  ] as const) {
    test(`BO-18 screenshot ${name}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.goto(`/${locale}/stop/${TOKEN}`);
      const button = page.getByRole("button", { name: messages[locale].offerOptOut.button });
      await expect(button).toBeVisible();
      await page.screenshot({ path: `${process.env.SHOTS}/web-stop-${name}.png` });
      await button.click();
      await expect(page.locator("h1")).toHaveText(messages[locale].offerOptOut.doneTitle);
      await page.screenshot({ path: `${process.env.SHOTS}/web-stop-done-${name}.png` });
    });
  }
});
