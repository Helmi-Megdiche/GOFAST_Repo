import { expect, test } from "@playwright/test";
import { fakeApi, h1, LOCALES, tab, text } from "./helpers";

test.beforeEach(async ({ page }) => void (await fakeApi(page)));

test("APP-01 R901 first launch: welcome in French, the language changes at the tap, then never again", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/fr\/bienvenue$/);
  await expect(h1(page)).toHaveText(text("fr").clientApp.welcome.title);
  await expect(page.locator("html")).toHaveAttribute("dir", "ltr");

  for (const locale of [LOCALES[1], LOCALES[2], LOCALES[0], LOCALES[1]]) {
    const names = text(locale.code).profile.language.names;
    await page.getByRole("button", { name: names[locale.code] }).click();
    await expect(page).toHaveURL(new RegExp(`/${locale.code}/bienvenue$`));
    await expect(page.locator("html")).toHaveAttribute("lang", locale.code);
    await expect(page.locator("html")).toHaveAttribute("dir", locale.dir);
    await expect(h1(page)).toHaveText(text(locale.code).clientApp.welcome.title);
  }
  // Not left yet: it comes back, in the chosen language.
  await page.goto("/");
  await expect(page).toHaveURL(/\/ar\/bienvenue$/);

  await page.getByRole("button", { name: text("ar").clientApp.welcome.browse }).click();
  await expect(page).toHaveURL(/\/ar$/);
  await page.goto("/");
  await expect(page).toHaveURL(/\/ar$/);
  await expect(h1(page)).toHaveText(text("ar").clientApp.home.greeting);
});

test("APP-01 first launch: Commencer leads to the sign-in, and Back does not return to the welcome", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: text("fr").clientApp.welcome.start }).click();
  await expect(page).toHaveURL(/\/fr\/connexion$/);
  await page.goBack();
  expect(page.url()).not.toContain("bienvenue");
});

test("APP-01 browse without an account: home, account, a legal document, tabs and Back", async ({
  page,
}) => {
  const t = text("fr");
  await page.goto("/fr/bienvenue");
  await page.getByRole("button", { name: t.clientApp.welcome.browse }).click();
  await expect(h1(page)).toHaveText(t.clientApp.home.greeting);
  await expect(page.getByRole("link", { name: t.auth.signIn.submit })).toBeVisible();
  await expect(tab(page, "fr", "home")).toHaveAttribute("aria-current", "page");

  await tab(page, "fr", "account").click();
  await expect(tab(page, "fr", "account")).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("button", { name: t.clientApp.account.signOut })).toHaveCount(0);
  await page.getByRole("link", { name: t.clientApp.account.privacy }).click();
  await expect(page).toHaveURL(/\/fr\/legal\/confidentialite$/);
  await page.getByRole("button", { name: t.driverApp.language.back }).click();
  await expect(page).toHaveURL(/\/fr\/compte$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/fr$/);
});

test("APP-01 the back arrow of a screen opened directly leads home", async ({ page }) => {
  await page.goto("/en/compte/apparence");
  await page.getByRole("button", { name: text("en").driverApp.language.back }).click();
  await expect(page).toHaveURL(/\/en$/);
});

test("APP-01 language and appearance screens: chosen, applied and kept", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/fr/compte/apparence");
  await expect(page.getByRole("radio", { name: text("fr").theme.auto })).toBeChecked();
  await page.getByText(text("fr").theme.dark, { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.goto("/fr/compte/langue");
  await page.locator('input[value="ar"]').check();
  await page.getByRole("button", { name: text("fr").driverApp.language.save }).click();
  await expect(page).toHaveURL(/\/ar\/compte$/);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await page.goto("/");
  await expect(page).toHaveURL(/\/ar\/bienvenue$/);
});

test("APP-01 the legal documents stay inside the app, and an unknown one is not found", async ({
  page,
}) => {
  await page.goto("/fr/legal/confidentialite");
  await page.getByRole("navigation").getByRole("link", { name: "CGV" }).click();
  await expect(page).toHaveURL(/\/fr\/legal\/cgv$/);
  for (const address of ["/fr/legal/none", "/fr/nulle-part", "/de/x"]) {
    await page.goto(address);
    await expect(h1(page)).toHaveText(text("fr").driverApp.notFound.title);
  }
  await page.getByRole("link", { name: text("fr").driverApp.notFound.home }).click();
  await expect(page).toHaveURL(/\/fr(\/bienvenue)?$/);
});
