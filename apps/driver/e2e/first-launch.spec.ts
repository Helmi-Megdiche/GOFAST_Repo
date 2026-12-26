import { CODE_MAX_ATTEMPTS } from "@fastgo/domain";
import { expect, test, type Page } from "@playwright/test";
import type { Locale } from "@fastgo/i18n/locales";
import { WALID } from "../src/lib/data/fixtures/drivers";
import {
  DRIVER_PIN_LENGTH,
  LOCALES,
  checkScreen,
  fill,
  goOnDuty,
  sendOffer,
  text,
  typePin,
} from "./helpers";

// LIV-01 first launch (#189): a phone nobody knows registers itself (number, SMS code, PIN twice) and signs in.

const PIN = "9071";
const BAD_CODE = "000000";
const NUMBER = WALID.phone.slice(4);
const UNREGISTERED = "29999999";

const heading = (page: Page) => page.getByRole("heading", { level: 1 });

async function toCode(page: Page, locale: Locale, number = NUMBER) {
  const t = text(locale);
  await page.goto(`/${locale}/connexion`);
  await page.getByRole("link", { name: t.unknownDevice.start }).click();
  await page.getByLabel(t.firstLaunch.phone.label).fill(number);
  await page.getByRole("button", { name: t.firstLaunch.phone.submit }).click();
  await expect(heading(page)).toHaveText(t.firstLaunch.code.title);
}

async function enterCode(page: Page, locale: Locale, code: string) {
  const t = text(locale);
  await page
    .getByLabel(fill(t.firstLaunch.code.label, { length: String(WALID.smsCode.length) }))
    .fill(code);
  await page.getByRole("button", { name: t.firstLaunch.code.submit }).click();
}

async function choosePin(page: Page, locale: Locale, pin = PIN) {
  const t = text(locale);
  await expect(heading(page)).toHaveText(t.firstLaunch.pin.choose);
  await typePin(page, pin);
  await expect(heading(page)).toHaveText(t.firstLaunch.pin.confirm);
  await typePin(page, pin);
}

// A whole run of characters: four digits also turn up by chance inside a random id, salt or hash.
const whole = (secret: string) =>
  new RegExp(`(?<![0-9a-f])${secret.replace("+", "\\+")}(?![0-9a-f])`);

/** No code, PIN or number in the URL, the history state or the storage. */
async function nothingSecret(page: Page) {
  const seen = await page.evaluate(() =>
    JSON.stringify([
      location.href,
      history.state,
      Object.entries(localStorage),
      Object.entries(sessionStorage),
    ]),
  );
  for (const secret of [PIN, WALID.smsCode, NUMBER]) expect(seen).not.toMatch(whole(secret));
}

test("LIV-01 a new phone, from the first launch to the first mission, then the chosen PIN again", async ({
  page,
}) => {
  const t = text("fr");
  await toCode(page, "fr");
  await nothingSecret(page);
  await enterCode(page, "fr", WALID.smsCode);
  await choosePin(page, "fr");
  await expect(page).toHaveURL(/\/fr\/missions$/);
  await expect(heading(page)).toHaveText(fill(t.home.greeting, { name: WALID.firstName }));
  await nothingSecret(page);

  await goOnDuty(page, "fr");
  await sendOffer(page, "fr");
  const alert = page.getByRole("alertdialog");
  await alert.getByRole("button", { name: t.alert.accept }).click();
  await expect(alert).toHaveCount(0);
  await expect(page.getByRole("article", { name: "Boutique Yasmine" })).toBeVisible();

  await page
    .getByRole("navigation", { name: t.tabs.label })
    .getByRole("link", { name: t.tabs.profile })
    .click();
  await page.getByRole("button", { name: t.profile.signOut }).click();
  await expect(heading(page)).toHaveText(fill(t.signIn.greeting, { name: WALID.firstName }));
  await typePin(page, PIN);
  await expect(page).toHaveURL(/\/fr\/missions$/);
  await nothingSecret(page);
});

for (const locale of LOCALES) {
  const t = text(locale.code);
  const f = t.firstLaunch;

  // Two tests (CI8): the nine screens in one test took 11 s of its 30.
  test(`LIV-01 first launch screens, number and code, in ${locale.code}: axe, dir, no horizontal scroll`, async ({
    page,
  }) => {
    await page.goto(`/${locale.code}/connexion`);
    await expect(page.getByRole("link", { name: t.unknownDevice.start })).toBeVisible();
    await checkScreen(page, locale, "fl-unknown-device");
    await page.getByRole("link", { name: t.unknownDevice.start }).click();
    await expect(heading(page)).toHaveText(f.phone.title);
    await checkScreen(page, locale, "fl-phone");
    await page.getByLabel(f.phone.label).fill("12");
    await page.getByRole("button", { name: f.phone.submit }).click();
    await expect(page.getByRole("alert")).toHaveText(f.phone.invalid);
    await checkScreen(page, locale, "fl-phone-error");
    await page.getByLabel(f.phone.label).fill(NUMBER);
    await page.getByRole("button", { name: f.phone.submit }).click();
    await expect(heading(page)).toHaveText(f.code.title);
    await checkScreen(page, locale, "fl-code");

    await enterCode(page, locale.code, BAD_CODE);
    await choosePin(page, locale.code);
    await expect(heading(page)).toHaveText(f.code.title);
    await expect(page.getByRole("alert")).toBeVisible();
    await checkScreen(page, locale, "fl-code-error");
  });

  test(`LIV-01 first launch screens, the PIN, in ${locale.code}: axe, dir, no horizontal scroll`, async ({
    page,
  }) => {
    await toCode(page, locale.code);
    await enterCode(page, locale.code, BAD_CODE);
    await choosePin(page, locale.code);
    await expect(page.getByRole("alert")).toBeVisible();
    // Back to the number and on with the same one: the PIN is chosen again.
    await page.getByRole("button", { name: f.code.changeNumber }).click();
    await page.getByRole("button", { name: f.phone.submit }).click();
    await enterCode(page, locale.code, WALID.smsCode);
    await expect(heading(page)).toHaveText(f.pin.choose);
    await checkScreen(page, locale, "fl-pin-choose");
    await typePin(page, PIN);
    await expect(heading(page)).toHaveText(f.pin.confirm);
    await checkScreen(page, locale, "fl-pin-confirm");
    await typePin(page, "1111");
    await expect(page.getByRole("alert")).toHaveText(f.pin.mismatch);
    await checkScreen(page, locale, "fl-pin-mismatch");

    await page.evaluate(() => localStorage.setItem("fg.driver.mock.offline", "1"));
    await choosePin(page, locale.code);
    await expect(page.getByRole("alert")).toHaveText(t.genericError);
    await checkScreen(page, locale, "fl-pin-unavailable");
    await page.evaluate(() => localStorage.removeItem("fg.driver.mock.offline"));
    await page.getByRole("button", { name: t.retry }).click();
    await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
  });
}

test("LIV-01 a wrong code, then the right one: no PIN step again", async ({ page }) => {
  const t = text("fr");
  await toCode(page, "fr");
  await enterCode(page, "fr", BAD_CODE);
  await choosePin(page, "fr");
  await expect(page.getByRole("alert")).toContainText(String(CODE_MAX_ATTEMPTS - 1));
  const input = page.getByLabel(
    fill(t.firstLaunch.code.label, { length: String(WALID.smsCode.length) }),
  );
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("");
  await enterCode(page, "fr", WALID.smsCode);
  await expect(page).toHaveURL(/\/fr\/missions$/);
});

test("LIV-01 a number nobody registered never gets in", async ({ page }) => {
  const t = text("fr");
  await toCode(page, "fr", UNREGISTERED);
  await enterCode(page, "fr", WALID.smsCode);
  await choosePin(page, "fr");
  for (let tries = 2; tries <= CODE_MAX_ATTEMPTS; tries++) {
    await expect(heading(page)).toHaveText(t.firstLaunch.code.title);
    await expect(page.getByRole("alert")).toContainText(String(CODE_MAX_ATTEMPTS - tries + 1));
    await enterCode(page, "fr", WALID.smsCode);
  }
  await expect(page.getByRole("alert")).toContainText(String(0));
  await enterCode(page, "fr", WALID.smsCode);
  await expect(page.getByRole("button", { name: t.firstLaunch.code.submit })).toBeDisabled();
  await page.goto("/fr/missions");
  await expect(heading(page)).toHaveText(t.unknownDevice.title);
});

test("LIV-01 keyboard only", async ({ page }) => {
  const t = text("fr");
  await page.goto("/fr/connexion");
  const start = page.getByRole("link", { name: t.unknownDevice.start });
  await expect(start).toBeVisible();
  for (let i = 0; i < 6 && !(await start.evaluate((el) => el === document.activeElement)); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(start).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByLabel(t.firstLaunch.phone.label)).toBeFocused();
  await page.keyboard.type(NUMBER);
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText(t.firstLaunch.code.title);
  await expect(
    page.getByLabel(fill(t.firstLaunch.code.label, { length: String(WALID.smsCode.length) })),
  ).toBeFocused();
  await page.keyboard.type(WALID.smsCode);
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText(t.firstLaunch.pin.choose);
  await expect(heading(page)).toBeFocused();
  expect(PIN).toHaveLength(DRIVER_PIN_LENGTH);
  await page.keyboard.type(PIN);
  await expect(heading(page)).toHaveText(t.firstLaunch.pin.confirm);
  await page.keyboard.type(PIN);
  await expect(page).toHaveURL(/\/fr\/missions$/);
});
