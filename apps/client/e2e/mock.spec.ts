import { expect, test } from "@playwright/test";
import { askCode, fill, h1, tab, text, typeCode } from "./helpers";

// The mock build (the DEV APK the team tries on a phone): the website's mock data, its fixture accounts and codes.
const t = text("fr");
const CODE = "482615";

test.beforeEach(async ({ page }, info) => {
  const { mockURL } = info.config.metadata as { mockURL: string };
  // It never calls the API.
  await page.route("**/v1/**", (route) => {
    throw new Error(`the mock build called ${route.request().url()}`);
  });
  await page.goto(`${mockURL}/fr/connexion`);
});

test("APP-01 mock: a known customer signs in, keeps the session and signs out", async ({
  page,
}) => {
  await askCode(page, "fr", "98 000 001");
  await typeCode(page, CODE);
  const greeting = fill(t.clientApp.home.greetingName, { name: "Sami" });
  await expect(h1(page)).toHaveText(greeting);
  await page.reload();
  await expect(h1(page)).toHaveText(greeting);
  await tab(page, "fr", "account").click();
  await page.getByRole("button", { name: t.clientApp.account.signOut }).click();
  await expect(page.getByRole("link", { name: t.auth.signIn.submit })).toBeVisible();
});

test("APP-01 mock: a new number gets an account with no name", async ({ page }) => {
  await askCode(page, "fr", "50 000 000");
  await typeCode(page, CODE);
  await expect(page.getByRole("main")).toContainText(t.clientApp.home.where);
  await expect(h1(page)).toHaveText(t.clientApp.home.greeting);
});

test("APP-01 mock: a merchant's number is refused", async ({ page }) => {
  await askCode(page, "fr", "71 000 001");
  await typeCode(page, CODE);
  await expect(page.getByRole("alert")).toContainText(t.clientApp.signIn.notCustomer);
});
