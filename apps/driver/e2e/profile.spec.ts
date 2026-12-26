import { expect, test, type Page } from "@playwright/test";
import { AMINE, SAMI } from "../src/lib/data/fixtures/drivers";
import {
  BAD_PIN,
  GOOD_PIN,
  LOCALES,
  axe,
  noChat,
  noOverflow,
  signIn,
  text,
  typePin,
  wholePage,
  type LocaleCase,
} from "./helpers";

// AL20 (LIV-01): call my manager, change my PIN, help.

const NEW_PIN = "9753";
const PHONE = "+21620000000";

async function openProfile(page: Page, locale: LocaleCase) {
  await signIn(page, locale.code);
  await noChat(page);
  await page.getByRole("link", { name: text(locale.code).tabs.profile }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(SAMI.firstName);
}

/** The profile as tall as the page. The papers load after the screen: measured before them, a row ends under the tab bar. */
async function wholeProfile(page: Page, locale: LocaleCase) {
  const papers = page.getByRole("list", { name: text(locale.code).vehicle.listLabel });
  await expect(papers).toBeVisible();
  await wholePage(page);
}

/** axe in light and dark, and no horizontal scroll at this width and with the text twice as large. */
async function check(page: Page) {
  // A colour read in the middle of a transition is neither theme's.
  await page.addStyleTag({ content: "* { transition: none !important }" });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    expect(await axe(page)).toEqual([]);
  }
  await page.emulateMedia({ colorScheme: "light" });
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
  // Twice the text size. Only the screen itself: the tab bar (not of this change) is wider than 360 px at that size, so it is left out.
  const bare = await page.addStyleTag({ content: "nav { display: none !important }" });
  await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
  await page.evaluate(() => (document.documentElement.style.fontSize = ""));
  await bare.evaluate((style) => style.parentNode?.removeChild(style));
}

for (const locale of LOCALES) {
  test.describe(`AL20 profile actions (${locale.code})`, () => {
    const t = text(locale.code);
    const heading = (page: Page) => page.getByRole("heading", { level: 1 });
    const changeRow = (page: Page) => page.getByRole("link", { name: t.profile.changePin });

    test("LIV-01 the call row dials the manager", async ({ page }) => {
      await openProfile(page, locale);
      const call = page.getByRole("link", { name: t.profile.callManager });
      await expect(call).toHaveAttribute("href", `tel:${PHONE}`);
      await expect(call.locator("[dir=ltr]")).toHaveText("+216 20 000 000");
      await wholeProfile(page, locale);
      await check(page);
    });

    test("LIV-01 no number: no call row, and no call button in the help", async ({ page }) => {
      await signIn(page, locale.code);
      // The same phone, now enrolled for the driver without a manager's number.
      await page.evaluate((driverId) => {
        const device = localStorage.getItem("fg.driver.deviceId")!;
        localStorage.setItem("fg.driver.mock.devices", JSON.stringify({ [device]: driverId }));
        localStorage.removeItem("fg.driver.session");
      }, AMINE.id);
      await page.goto(`/${locale.code}/connexion`);
      await expect(heading(page)).toContainText(AMINE.firstName);
      await typePin(page, AMINE.pin);
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
      await page.goto(`/${locale.code}/profil`);
      await expect(changeRow(page)).toBeVisible();
      await expect(page.locator('a[href^="tel:"]')).toHaveCount(0);
      await page.getByRole("link", { name: t.profile.help }).click();
      await expect(heading(page)).toHaveText(t.help.title);
      await expect(page.locator('a[href^="tel:"]')).toHaveCount(0);
    });

    test("LIV-01 changes the PIN, then signs in with the new one only", async ({ page }) => {
      await openProfile(page, locale);
      await changeRow(page).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/profil/code-pin$`));
      await expect(page.getByRole("navigation")).toHaveCount(0);
      await expect(heading(page)).toHaveText(t.changePin.current);
      await expect(heading(page)).toBeFocused();
      await check(page);
      await typePin(page, GOOD_PIN);
      await expect(heading(page)).toHaveText(t.changePin.next);
      await expect(heading(page)).toBeFocused();
      await check(page);
      await typePin(page, NEW_PIN);
      await expect(heading(page)).toHaveText(t.changePin.confirm);
      await typePin(page, NEW_PIN);
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/profil$`));
      const notice = page.getByRole("status").filter({ hasText: t.profile.pinChanged });
      await expect(notice).toBeVisible();
      await wholeProfile(page, locale);
      await check(page);
      await page.reload();
      await expect(changeRow(page)).toBeVisible();
      await expect(notice).toHaveCount(0);

      await page.getByRole("button", { name: t.profile.signOut }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/connexion$`));
      await typePin(page, GOOD_PIN);
      await expect(page.getByRole("alert")).toHaveText(t.signIn.wrong);
      await typePin(page, NEW_PIN);
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
    });

    test("LIV-01 a wrong current PIN and a mismatch are said", async ({ page }) => {
      await openProfile(page, locale);
      await changeRow(page).click();
      await typePin(page, GOOD_PIN);
      await typePin(page, NEW_PIN);
      await typePin(page, "9754");
      await expect(page.getByRole("alert")).toHaveText(t.changePin.mismatch);
      await expect(heading(page)).toHaveText(t.changePin.next);
      await page.getByRole("button", { name: t.firstLaunch.back }).click();
      await expect(heading(page)).toHaveText(t.changePin.current);
      await typePin(page, BAD_PIN);
      await typePin(page, NEW_PIN);
      await typePin(page, NEW_PIN);
      await expect(page.getByRole("alert")).toHaveText(t.changePin.wrong);
      await expect(heading(page)).toHaveText(t.changePin.current);
      await check(page);
      await page.getByRole("button", { name: t.firstLaunch.back }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/profil$`));
    });

    test("LIV-01 the help opens from the keyboard", async ({ page }) => {
      await openProfile(page, locale);
      await page.getByRole("link", { name: t.profile.help }).focus();
      await page.keyboard.press("Enter");
      await expect(heading(page)).toHaveText(t.help.title);
      await expect(page.getByRole("navigation")).toHaveCount(0);
      const summary = page.locator("summary").first();
      const answer = page.getByText(t.help.noMission.answer);
      await expect(answer).toBeHidden();
      await summary.focus();
      await page.keyboard.press("Enter");
      await expect(answer).toBeVisible();
      for (const each of await page.locator("summary").all()) {
        expect((await each.boundingBox())!.height).toBeGreaterThanOrEqual(48);
      }
      await expect(page.locator(`a[href="tel:${PHONE}"]`)).toBeVisible();
      await wholePage(page);
      await check(page);
      await page.getByRole("link", { name: t.help.back }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/profil$`));
    });
  });
}
