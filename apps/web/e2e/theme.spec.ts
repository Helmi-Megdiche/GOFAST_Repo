import type { Page } from "@playwright/test";
import { LOCALES, axe, checkPage, openForm } from "./helpers";
import { expect, test } from "./texts";

// T35 (ESP-07): light and dark. The page follows the device, the choice stays, and the contrasts hold in both modes. Every other spec
// reads the contrasts of its pages in both modes too (packages/config/e2e/axe.ts).

const html = (page: Page) => page.locator("html");
const toggle = (page: Page) => page.locator("[data-theme-button]:visible");
const ground = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
const LIGHT = "rgb(244, 245, 247)";
const DARK = "rgb(18, 22, 29)";

test("T35 the page follows the device, before any script of the app and while it is open", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark" });
  // Without the app's own files only the first script of the page runs: the first paint is already dark.
  await page.route("**/_next/static/**/*.js", (route) => route.abort());
  await page.goto("/fr");
  await expect(html(page)).toHaveAttribute("data-theme", "dark");
  expect(await ground(page)).toBe(DARK);
  await page.unroute("**/_next/static/**/*.js");

  await page.goto("/fr");
  await expect(toggle(page)).toHaveAccessibleName("Passer en mode clair");
  // The browser bar takes the colour of the header.
  const bar = await page.locator('meta[name="theme-color"]').getAttribute("content");
  const header = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--fg-inverse").trim(),
  );
  expect(bar).toBe(header);
  await page.emulateMedia({ colorScheme: "light" });
  await expect(html(page)).toHaveAttribute("data-theme", "light");
  expect(await ground(page)).toBe(LIGHT);
});

test("T35 the choice of the header stays: reload, other page, other language, other device setting", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/fr");
  await toggle(page).click();
  await expect(html(page)).toHaveAttribute("data-theme", "dark");
  await page.reload();
  await expect(html(page)).toHaveAttribute("data-theme", "dark");
  await page.getByRole("link", { name: "Aide", exact: true }).first().click();
  await expect(page).toHaveURL(/\/fr\/aide/);
  await expect(html(page)).toHaveAttribute("data-theme", "dark");
  // Next writes the tag of the browser bar again at each page change.
  const bar = page.locator('meta[name="theme-color"]');
  const headerColour = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--fg-inverse").trim(),
  );
  await expect(bar).toHaveAttribute("content", headerColour);
  await page.getByRole("link", { name: "عربي" }).first().click();
  await expect(html(page)).toHaveAttribute("lang", "ar");
  await expect(bar).toHaveAttribute("content", headerColour);
  await expect(html(page)).toHaveAttribute("data-theme", "dark");
  await expect(toggle(page)).toHaveAccessibleName("التبديل إلى الوضع الفاتح");
  await toggle(page).click();
  await expect(html(page)).toHaveAttribute("data-theme", "light");
});

test("T35 a printed page is light", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/fr/aide");
  expect(await ground(page)).toBe(DARK);
  await page.emulateMedia({ colorScheme: "dark", media: "print" });
  expect(await ground(page)).toBe(LIGHT);
});

for (const locale of [...LOCALES, { code: "en", dir: "ltr" }] as const)
  test(`T35 C09 the setting of the profile, in ${locale.code}`, async ({ page }) => {
    const names = {
      fr: ["Apparence", "Automatique", "Clair", "Sombre"],
      en: ["Appearance", "Automatic", "Light", "Dark"],
      ar: ["المظهر", "تلقائي", "فاتح", "داكن"],
    }[locale.code];
    await page.emulateMedia({ colorScheme: "light" });
    await openForm(page, `/${locale.code}/connexion`);
    await page.locator('main input[name="identifier"]').fill("+216 98 000 001");
    await page.locator('main input[name="password"]').fill("fastgo-demo-2026");
    await page.locator('main button[type="submit"]').last().click();
    await expect(page).not.toHaveURL(/\/connexion/);
    await page.goto(`/${locale.code}/compte/profil`);
    const setting = page.getByRole("group", { name: names[0] });
    const chip = (name: string) => setting.getByRole("button", { name, exact: true });
    await expect(chip(names[1]!)).toHaveAttribute("aria-pressed", "true");
    await chip(names[3]!).click();
    await page.reload();
    await expect(html(page)).toHaveAttribute("data-theme", "dark");
    await expect(chip(names[3]!)).toHaveAttribute("aria-pressed", "true");
    await page.setViewportSize({ width: 360, height: 800 });
    await checkPage(page, locale, `c09-dark-${locale.code}-360`);
    await chip(names[1]!).click();
    await expect(html(page)).toHaveAttribute("data-theme", "light");
  });

test("T34 T35 the axe check reads both modes and gives the page back in its own", async ({
  page,
}) => {
  const open = (light: string, dark: string) =>
    page.setContent(`<!doctype html><html lang="fr" data-theme="light"><head><title>T</title><style>
      html { background: rgb(255, 255, 255); color: ${light}; transition: color 2s, background 2s }
      html[data-theme="dark"] { background: rgb(17, 17, 17); color: ${dark} }
      </style></head><body><main><h1>GOFAST</h1></main></body></html>`);
  await open("rgb(34, 34, 34)", "rgb(51, 51, 51)");
  expect((await axe(page)).map((finding) => finding.id)).toEqual(["color-contrast (other mode)"]);
  await expect(html(page)).toHaveAttribute("data-theme", "light");
  await open("rgb(34, 34, 34)", "rgb(17, 17, 17)");
  expect((await axe(page)).map((finding) => finding.id)).toEqual([
    "color-contrast-1-to-1 (other mode)",
  ]);
  await open("rgb(34, 34, 34)", "rgb(238, 238, 238)");
  expect(await axe(page)).toEqual([]);
});
