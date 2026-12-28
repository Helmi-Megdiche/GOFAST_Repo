import { expect, test, type Page } from "@playwright/test";
import { fakeApi, fill, h1, signIn, tab, text } from "./helpers";

const t = text("fr");
const greeting = fill(t.clientApp.home.greetingName, { name: "Amel" });
const token = (page: Page) => page.evaluate(() => sessionStorage.getItem("fg-client-dev-token"));

test("APP-01 a reload keeps the session", async ({ page }) => {
  const api = await fakeApi(page);
  await signIn(page);
  await page.reload();
  await expect(h1(page)).toHaveText(greeting);
  expect(api.sent("POST /v1/app/sessions")).toHaveLength(1);
  expect(await token(page)).toBe("tok-secret-1");
});

test("APP-01 a 401 at start signs out and wipes the token", async ({ page }) => {
  const api = await fakeApi(page);
  await signIn(page);
  api.answers["GET /v1/me"] = () => ({ status: 401 });
  await page.reload();
  await expect(h1(page)).toHaveText(t.clientApp.home.greeting);
  await expect(page.getByRole("link", { name: t.auth.signIn.submit })).toBeVisible();
  await expect.poll(() => token(page)).toBeNull();
});

test("APP-01 no network at start keeps the session", async ({ page }) => {
  const api = await fakeApi(page);
  await signIn(page);
  api.answers["GET /v1/me"] = () => "lost";
  const before = api.sent("GET /v1/me").length;
  await page.reload();
  await expect.poll(() => api.sent("GET /v1/me").length).toBeGreaterThan(before);
  await expect(page.getByRole("main")).toContainText(t.clientApp.home.where);
  expect(await token(page)).toBe("tok-secret-1");
});

for (const [name, answer] of [
  ["answered", { status: 204 }],
  ["lost", "lost"],
  ["a 500", { status: 500 }],
] as const) {
  test(`APP-01 sign-out ends the session, its answer ${name}`, async ({ page }) => {
    const api = await fakeApi(page);
    api.answers["DELETE /v1/sessions"] = () => answer;
    await signIn(page);
    await tab(page, "fr", "account").click();
    await expect(h1(page)).toHaveText("Amel B.");
    await expect(page.getByRole("main")).not.toContainText("50 000 000");
    await page.getByRole("button", { name: t.clientApp.account.signOut }).click();
    await expect(page.getByRole("link", { name: t.auth.signIn.submit })).toBeVisible();
    await expect.poll(() => token(page)).toBeNull();
    expect(api.sent("DELETE /v1/sessions")[0]!.authorization).toBe("Bearer tok-secret-1");
    await page.reload();
    await expect(page.getByRole("link", { name: t.auth.signIn.submit })).toBeVisible();
  });
}
