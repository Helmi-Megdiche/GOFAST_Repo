import { mkdirSync } from "node:fs";
import path from "node:path";
import { test } from "@playwright/test";
import { LOCALES } from "./helpers";
import { SCREENS } from "./screen-list";

// Pictures for a person to look at, on request only (never in CI):
//   CLIENT_SHOTS=<folder> pnpm exec playwright test shots --project=phone-360
const folder = process.env.CLIENT_SHOTS;

test.describe("APP-01 screenshots", () => {
  test.skip(!folder, "set CLIENT_SHOTS to a folder");

  for (const locale of LOCALES) {
    for (const mode of ["light", "dark"] as const) {
      for (const screen of SCREENS) {
        test(`APP-01 ${screen.name} ${locale.code} ${mode}`, async ({ page }, info) => {
          test.skip(info.project.name !== "phone-360", "360 px only");
          await page.emulateMedia({ colorScheme: mode, reducedMotion: "reduce" });
          await screen.open(page, locale);
          await page.evaluate(() => document.fonts.ready);
          mkdirSync(folder!, { recursive: true });
          await page.screenshot({
            path: path.join(folder!, `${screen.name}-${locale.code}-${mode}.png`),
            fullPage: true,
            animations: "disabled",
          });
        });
      }
    }
  }
});
