import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { LOCALES, checkScreen, text } from "./helpers";
import { brandText } from "@fastgo/i18n/brand";

// LIV-01 ZC2 (mockup IP01): a home-screen app's storage is apart from Safari's, so an iPhone is told to install before registering.

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const install = (locale: string) =>
  (
    JSON.parse(
      brandText(
        readFileSync(
          path.resolve(import.meta.dirname, `../../../packages/i18n/src/messages/${locale}.json`),
          "utf8",
        ),
      ),
    ) as { install: { continue: string; iphone: { share: string; home: string; add: string } } }
  ).install;

const guideTitle = (page: Page, title: string) =>
  page.getByRole("heading", { level: 1, name: title });

test.describe("in Safari on an iPhone", () => {
  test.use({ userAgent: IPHONE });

  for (const locale of LOCALES.filter((l) => l.code !== "en")) {
    test(`LIV-01 ZC2 an unknown iPhone is shown how to install before the number (${locale.code})`, async ({
      page,
    }) => {
      const t = text(locale.code);
      await page.goto(`/${locale.code}/connexion`);
      await expect(guideTitle(page, t.install.title)).toBeVisible();
      const { iphone } = install(locale.code);
      await expect(page.getByRole("listitem")).toContainText([
        iphone.share,
        iphone.home,
        iphone.add,
      ]);
      await checkScreen(page, locale, "zc2-install-guide");

      await page.getByRole("button", { name: install(locale.code).continue }).click();
      await page.getByRole("link", { name: t.unknownDevice.start }).click();
      // Skipped once: not shown again on the way to the number.
      await expect(page.getByLabel(t.firstLaunch.phone.label)).toBeVisible();
    });
  }

  test("LIV-01 ZC2 the first launch opened directly shows it too", async ({ page }) => {
    const t = text("fr");
    await page.goto("/fr/premiere-connexion");
    await expect(guideTitle(page, t.install.title)).toBeVisible();
    await page.getByRole("button", { name: install("fr").continue }).click();
    await expect(page.getByLabel(t.firstLaunch.phone.label)).toBeVisible();
  });

  test("LIV-01 ZC2 not in the installed app", async ({ page }) => {
    await page.addInitScript(() =>
      Object.defineProperty(Navigator.prototype, "standalone", { get: () => true }),
    );
    const t = text("fr");
    await page.goto("/fr/connexion");
    await expect(page.getByRole("link", { name: t.unknownDevice.start })).toBeVisible();
    await expect(guideTitle(page, t.install.title)).toHaveCount(0);
  });
});

test("LIV-01 ZC2 not on Android", async ({ page }) => {
  const t = text("fr");
  await page.goto("/fr/connexion");
  await expect(page.getByRole("link", { name: t.unknownDevice.start })).toBeVisible();
  await expect(guideTitle(page, t.install.title)).toHaveCount(0);
});
