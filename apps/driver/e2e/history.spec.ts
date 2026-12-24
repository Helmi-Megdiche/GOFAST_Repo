import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  LOCALES,
  checkScreen,
  noOverflow,
  signIn,
  text,
  typePin,
  type LocaleCase,
} from "./helpers";
import { AMINE } from "../src/lib/data/fixtures/drivers";

// A Wednesday. The mock fixtures and the screens read this clock.
const NOW = new Date("2026-12-23T10:00:00Z");
// Screenshots for a person to look at: only when FG_SHOTS names a folder.
const SHOTS = process.env.FG_SHOTS;

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(NOW);
});

/** Amine has no dev button: this device is made his directly in the mock tables. */
async function signInAmine(page: Page, locale: string) {
  await page.goto(`/${locale}/connexion`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.evaluate((id) => {
    const device = localStorage.getItem("fg.driver.deviceId");
    localStorage.setItem("fg.driver.mock.devices", JSON.stringify({ [device as string]: id }));
  }, AMINE.id);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(AMINE.firstName);
  await typePin(page, AMINE.pin);
  await expect(page).toHaveURL(new RegExp(`/${locale}/missions$`));
}

/** Moves inside the app (a reload would lose nothing in the mock, but this is how the driver moves). */
async function openHistory(page: Page, locale: LocaleCase) {
  await page.getByRole("link", { name: text(locale.code).tabs.history }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(text(locale.code).history.title);
  await expect(page.getByRole("link", { name: text(locale.code).history.planning })).toBeVisible();
}

async function openPlanning(page: Page, locale: LocaleCase) {
  await page.getByRole("link", { name: text(locale.code).history.planning }).click();
  await expect(page.locator("li[data-day]").first()).toBeVisible();
}

async function capture(page: Page, name: string, locale: LocaleCase) {
  if (!SHOTS || page.viewportSize()?.width !== 360) return;
  mkdirSync(SHOTS, { recursive: true });
  // A viewport as tall as the page, so that the sticky bars stay at its ends in the picture.
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewportSize({ width: 360, height: Math.max(height, 740) });
  await page.evaluate(() => window.scrollTo(0, 0));
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({
      path: path.join(SHOTS, `${name}-${locale.code}-${scheme}.png`),
    });
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 360, height: 740 });
}

for (const locale of LOCALES) {
  const t = text(locale.code);

  test(`LIV-11 history, month change and day page (${locale.code})`, async ({ page }) => {
    await signIn(page, locale.code);
    await openHistory(page, locale);
    const tabs = page.getByRole("navigation", { name: t.tabs.label }).getByRole("link");
    await expect(tabs).toHaveCount(4);
    await expect(page.getByRole("heading", { name: t.history.week })).toBeVisible();
    await expect(page.locator("main section")).toContainText("20");
    await expect(page.locator("dl")).toContainText(locale.code === "fr" ? "4,8 / 5" : "/ 5");
    await expect(
      page.getByRole("list", { name: t.history.daysLabel }).getByRole("link"),
    ).toHaveCount(3);
    await checkScreen(page, locale, "history");
    await capture(page, "history", locale);

    const select = page.getByLabel(t.history.monthLabel);
    await select.selectOption("2026-11");
    await expect(page).toHaveURL(/\?mois=2026-11$/);
    await expect(page.getByRole("heading", { name: t.history.week })).toHaveCount(0);
    await expect(page.locator("main section")).toContainText("23");
    await page.reload();
    await expect(page.getByLabel(t.history.monthLabel)).toHaveValue("2026-11");
    await page.getByLabel(t.history.monthLabel).selectOption("2026-12");
    await expect(page).toHaveURL(/\/historique$/);

    await page.getByRole("link", { name: t.history.today }).click();
    const list = page.getByRole("list", { name: t.history.missionsLabel });
    await expect(list.getByRole("listitem")).toHaveCount(9);
    await expect(list).toContainText(t.history.succeeded);
    await checkScreen(page, locale, "history-day");
    await page.getByRole("link", { name: t.activity.back }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.history.title);

    await page.getByRole("link", { name: t.history.yesterday }).click();
    await expect(list.getByRole("listitem")).toHaveCount(11);
    await expect(list).toContainText(t.history.failed);
    await capture(page, "history-day", locale);
  });

  test(`LIV-11 a month or a day outside the history (${locale.code})`, async ({ page }) => {
    await signIn(page, locale.code);
    await openHistory(page, locale);
    for (const day of ["2020-01-01", "hier"]) {
      await page.evaluate((to) => {
        history.pushState({}, "", to);
        dispatchEvent(new PopStateEvent("popstate"));
      }, `/${locale.code}/historique/${day}`);
      await expect(page.getByRole("alert")).toContainText(t.history.dayUnknown);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      await page.getByRole("link", { name: t.history.backToHistory }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.history.title);
    }
    await page.evaluate((to) => {
      history.pushState({}, "", to);
      dispatchEvent(new PopStateEvent("popstate"));
    }, `/${locale.code}/historique?mois=2020-01`);
    await expect(page).toHaveURL(/\/historique$/);
    await expect(page.getByLabel(t.history.monthLabel)).toHaveValue("2026-12");
  });

  test(`LIV-11 planning, declare and take back unavailable days (${locale.code})`, async ({
    page,
  }) => {
    await signIn(page, locale.code);
    await openHistory(page, locale);
    await openPlanning(page, locale);
    const rows = page.locator("li[data-day]");
    await expect(rows).toHaveCount(14);
    await expect(rows.first()).toContainText(t.planning.today);
    await expect(rows.first()).toContainText(locale.code === "fr" ? "09 h 00 à 17 h 00" : "09:00");
    await expect(rows.first()).toContainText("8");
    await expect(rows.nth(3)).toContainText(t.planning.off);
    await expect(rows.nth(9)).toContainText(t.planning.leave);
    await expect(page.getByRole("navigation", { name: t.tabs.label })).toHaveCount(0);
    await checkScreen(page, locale, "planning");

    await page.getByRole("link", { name: t.planning.declare }).click();
    const boxes = page.getByRole("checkbox");
    await expect(boxes).toHaveCount(14);
    await expect(page.getByRole("navigation", { name: t.tabs.label })).toHaveCount(0);
    await boxes.nth(1).check();
    await boxes.nth(2).check();
    await checkScreen(page, locale, "unavailable");
    await capture(page, "unavailable", locale);

    // A failure keeps the choices; the retry sends them.
    await page.evaluate(() => localStorage.setItem("fg.driver.mock.offline", "1"));
    await page.getByRole("button", { name: t.unavailable.save }).click();
    await expect(page.getByRole("alert")).toContainText(t.unavailable.offline);
    await expect(boxes.nth(1)).toBeChecked();
    await expect(boxes.nth(2)).toBeChecked();
    await page.evaluate(() => localStorage.removeItem("fg.driver.mock.offline"));
    await page.getByRole("button", { name: t.unavailable.retry }).click();

    const saved = page.getByRole("status").filter({ hasText: t.planning.saved });
    await expect(saved).toBeVisible();
    await expect(page.locator("main [tabindex='-1']:focus")).toContainText(t.planning.saved);
    await expect(rows.nth(1)).toContainText(t.planning.unavailable);
    await expect(rows.nth(2)).toContainText(t.planning.unavailable);
    await checkScreen(page, locale, "planning-saved");
    await capture(page, "planning", locale);
    // Back goes to the history, not to the step screen.
    await page.getByRole("link", { name: t.activity.back }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.history.title);

    await openPlanning(page, locale);
    await expect(saved).toHaveCount(0);
    await page.getByRole("link", { name: t.planning.declare }).click();
    await expect(boxes.nth(1)).toBeChecked();
    await boxes.nth(1).uncheck();
    await boxes.nth(2).uncheck();
    await page.getByRole("button", { name: t.unavailable.save }).click();
    await expect(saved).toBeVisible();
    await expect(page.getByText(t.planning.unavailable, { exact: true })).toHaveCount(0);
  });

  test(`LIV-11 a driver with nothing sees empty states and nothing of another (${locale.code})`, async ({
    page,
  }) => {
    await signInAmine(page, locale.code);
    await openHistory(page, locale);
    await expect(page.getByText(t.history.empty)).toBeVisible();
    await expect(page.locator("dl")).toContainText(t.history.noRating);
    await expect(page.locator("dl")).toContainText(t.history.noTimed);
    await expect(page.locator("main section")).toContainText(t.history.week);
    await checkScreen(page, locale, "history-empty");
    await page.getByRole("link", { name: t.history.planning }).click();
    await expect(page.getByText(t.planning.noHours)).toBeVisible();
    await expect(page.locator("li[data-day]")).toHaveCount(0);
    await checkScreen(page, locale, "planning-empty");
  });
}
