import type { Page } from "@playwright/test";
import { FIRST_CODE, openBeforeScripts } from "./helpers";
import { expect, test } from "./texts";

/**
 * FIX8: what a visitor types and focuses before the scripts load is kept, on the screen and in the
 * form (it sends without typing again). The contact page has the same test in public-site.spec.ts.
 * Fixture values only.
 */

const input = (page: Page, name: string) => page.locator(`main input[name="${name}"]`);
const submit = (page: Page) => page.locator('main button[type="submit"]').last();

const NEXT = "/compte/adresses";
const WITH_NEXT = `?next=${encodeURIComponent(NEXT)}`;

test("tracking: a number typed before the scripts load is kept", async ({ page }) => {
  const loadScripts = await openBeforeScripts(page, "/fr/suivi");
  await input(page, "code").fill("FG-7K4M-2QXP");
  await loadScripts();

  await expect(input(page, "code")).toHaveValue("FG-7K4M-2QXP");
  await expect(input(page, "code")).toBeFocused();
  await submit(page).click();
  await expect(page).toHaveURL(/\/fr\/suivi\?n=/);
});

for (const query of ["", WITH_NEXT]) {
  const label = query ? "with ?next=" : "without ?next=";

  test(`sign-in ${label}: what is typed before the scripts load is kept`, async ({ page }) => {
    const loadScripts = await openBeforeScripts(page, `/fr/connexion${query}`);
    await input(page, "identifier").fill("+216 98 000 001");
    await input(page, "remember").check();
    await input(page, "password").fill("fastgo-demo-2026");
    await loadScripts();

    await expect(input(page, "identifier")).toHaveValue("+216 98 000 001");
    await expect(input(page, "password")).toHaveValue("fastgo-demo-2026");
    await expect(input(page, "remember")).toBeChecked();
    await expect(input(page, "password")).toBeFocused();
    await submit(page).click();
    await expect(page).toHaveURL(query ? new RegExp(`/fr${NEXT}$`) : /\/fr\/compte$/);
  });

  test(`sign-up ${label}: what is typed before the scripts load is kept`, async ({ page }) => {
    const loadScripts = await openBeforeScripts(page, `/fr/inscription${query}`);
    await page.locator('main input[name="kind"][value="merchant"]').check({ force: true });
    await input(page, "name").fill("Nour H.");
    await input(page, "phone").fill("+216 55 123 456");
    await input(page, "terms").check();
    await input(page, "password").fill("long-enough-pass");
    await loadScripts();

    await expect(page.locator('main input[name="kind"][value="merchant"]')).toBeChecked();
    await expect(input(page, "name")).toHaveValue("Nour H.");
    await expect(input(page, "phone")).toHaveValue("+216 55 123 456");
    await expect(input(page, "terms")).toBeChecked();
    await expect(input(page, "password")).toBeFocused();
    await submit(page).click();
    await expect(page).toHaveURL(new RegExp(`/fr/code${query.replace("?", "\\?")}$`));

    // the form had the choice too: the account created is a merchant, who lands in the pro space
    await page.locator('main input[autocomplete="one-time-code"]').fill(FIRST_CODE);
    await submit(page).click();
    await expect(page).toHaveURL(/\/fr\/pro$/);
  });

  test(`password ${label}: a phone typed before the scripts load is kept`, async ({ page }) => {
    const loadScripts = await openBeforeScripts(page, `/fr/mot-de-passe${query}`);
    await input(page, "phone").fill("+216 98 000 001");
    await loadScripts();

    await expect(input(page, "phone")).toHaveValue("+216 98 000 001");
    await expect(input(page, "phone")).toBeFocused();
    await submit(page).click();
    await expect(page).toHaveURL(new RegExp(`/fr/code${query.replace("?", "\\?")}$`));
  });
}

test("sign-in: a submit at the very moment React has the form still goes to ?next=", async ({
  page,
}) => {
  const loadScripts = await openBeforeScripts(page, `/fr/connexion${WITH_NEXT}`);
  await input(page, "identifier").fill("+216 98 000 001");
  await input(page, "password").fill("fastgo-demo-2026");
  // Submit events until React handles one (it calls preventDefault, so dispatchEvent is false).
  await page.evaluate(() => {
    const form = document.querySelector("main form")!;
    const timer = setInterval(() => {
      if (!form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })))
        clearInterval(timer);
    }, 1);
  });
  await loadScripts();
  await expect(page).toHaveURL(new RegExp(`/fr${NEXT}$`));
});

test("code and Google phone: the server HTML has no field, so nothing can be typed early", async ({
  request,
}) => {
  for (const path of ["/fr/code", "/fr/google-telephone"]) {
    const html = await (await request.get(path)).text();
    const main = html.slice(html.indexOf("<main"), html.indexOf("</main>"));
    expect(main, path).toContain("<h1");
    expect(main, path).not.toContain("<input");
  }
});
