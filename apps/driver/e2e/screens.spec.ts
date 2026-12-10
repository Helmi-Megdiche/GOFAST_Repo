import { expect, test } from "@playwright/test";
import {
  LOCALES,
  checkScreen,
  phonePlaceholder,
  knowDevice,
  signIn,
  text,
  fill,
  DRIVER_PIN_LENGTH,
  SAMI,
} from "./helpers";

// LIV-01, LIV-02 (GH-49 D0): every screen in fr and ar, at the width of the project (360 and 412 px): lang, dir,
// no horizontal scroll, axe. The three signed-in screens are visited by their tabs after one sign-in per test.
for (const locale of LOCALES) {
  const t = text(locale.code);

  test.describe(`LIV-01 screens in ${locale.code}`, () => {
    test("AL01 sign-in on a known device", async ({ page }) => {
      await knowDevice(page, locale.code);
      await page.goto(`/${locale.code}/connexion`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(
        fill(t.signIn.greeting, { name: SAMI.firstName }),
      );
      await expect(
        page.getByRole("group", {
          name: fill(t.signIn.pinLabel, { length: String(DRIVER_PIN_LENGTH) }),
        }),
      ).toBeVisible();
      await expect(page.getByRole("button")).toHaveCount(12); // 10 digits, erase, confirm (the language entry is a link)
      await checkScreen(page, locale, "al01");
    });

    test("unknown device: the message and the visible phone placeholder", async ({ page }) => {
      await page.goto(`/${locale.code}/connexion`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.unknownDevice.title);
      await expect(page.getByRole("main")).toContainText(phonePlaceholder(locale.code));
      await expect(page.getByRole("button")).toHaveCount(0); // no keypad: nothing to type on an unknown device
      await checkScreen(page, locale, "unknown-device");
    });

    test("unknown device in a dev build (this e2e build): a link goes to the dev enrolment screen", async ({
      page,
    }) => {
      await page.goto(`/${locale.code}/connexion`);
      await page.getByRole("link", { name: t.dev.title }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/dev$`));
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.dev.title);
    });

    test("AL22 language", async ({ page }) => {
      await page.goto(`/${locale.code}/langue`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.language.title);
      await expect(page.getByRole("radio")).toHaveCount(3);
      await expect(
        page.getByRole("radio", { name: t.language.options[locale.code] }),
      ).toBeChecked();
      await checkScreen(page, locale, "al22");
    });

    test("not-found, unknown path and unknown language", async ({ page }) => {
      await page.goto(`/${locale.code}/nimporte-quoi`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.notFound.title);
      await checkScreen(page, locale, "not-found");
      // an unknown first segment is a not-found, in the last chosen language (none chosen here: fr)
      await page.goto(`/de/profil`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(text("fr").notFound.title);
    });

    test("AL03 missions, caisse and AL20 profile after one sign-in", async ({ page }) => {
      await signIn(page, locale.code);
      await expect(page.getByRole("heading", { level: 2 })).toHaveText(t.home.offTitle);
      await checkScreen(page, locale, "al03");

      const tabs = page.getByRole("navigation", { name: t.tabs.label });
      await expect(tabs.getByRole("link")).toHaveCount(3);
      await expect(tabs.getByRole("link", { name: t.tabs.missions })).toHaveAttribute(
        "aria-current",
        "page",
      );

      await tabs.getByRole("link", { name: t.tabs.cash }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.notYet.title);
      await expect(tabs.getByRole("link", { name: t.tabs.cash })).toHaveAttribute(
        "aria-current",
        "page",
      );
      await checkScreen(page, locale, "caisse");

      await tabs.getByRole("link", { name: t.tabs.profile }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(SAMI.firstName);
      await checkScreen(page, locale, "al20");
    });
  });
}

test("LIV-02 AL03 on duty: axe, lang, dir, no horizontal scroll", async ({ page }) => {
  await signIn(page, "fr");
  await page.getByRole("button", { name: text("fr").home.goOn }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(text("fr").missions.header);
  await checkScreen(page, LOCALES[0], "al03-on-duty");
});

test("LIV-02 AL03 on duty in ar: axe, lang, dir, no horizontal scroll", async ({ page }) => {
  await signIn(page, "ar");
  await page.getByRole("button", { name: text("ar").home.goOn }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(text("ar").missions.header);
  await checkScreen(page, LOCALES[1], "al03-on-duty");
});

test("LIV-01 no Gains tab and no Apparence screen (L2)", async ({ page }) => {
  await signIn(page, "fr");
  await expect(
    page.getByRole("navigation", { name: text("fr").tabs.label }).getByRole("link"),
  ).toHaveText([text("fr").tabs.missions, text("fr").tabs.cash, text("fr").tabs.profile]);
});
