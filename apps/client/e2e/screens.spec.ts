import { test } from "@playwright/test";
import { checkScreen, LOCALES } from "./helpers";
import { SCREENS } from "./screen-list";

// APP-01: every screen in fr, ar and en: lang, dir, no horizontal scroll, axe in light and in dark.
for (const locale of LOCALES) {
  test.describe(`APP-01 R901 screens in ${locale.code}`, () => {
    for (const screen of SCREENS) {
      test(`APP-01 ${screen.name}`, async ({ page }) => {
        await screen.open(page, locale);
        await checkScreen(page, locale);
      });
    }
  });
}
