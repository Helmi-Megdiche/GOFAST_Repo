import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { DRIVER_PIN_LENGTH } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n/locales";
import type frMessages from "../../../packages/i18n/src/messages/fr.json";
import { SAMI } from "../src/lib/data/fixtures/drivers";

export const SHOTS = path.join(process.cwd(), "test-results", "shots");

export const LOCALES = [
  { code: "fr", dir: "ltr" },
  { code: "ar", dir: "rtl" },
] as const satisfies readonly { code: Locale; dir: "ltr" | "rtl" }[];

export type LocaleCase = (typeof LOCALES)[number];

type DriverText = (typeof frMessages)["driverApp"];

// The catalogs are read from the file: Playwright's loader cannot import the JSON files of @fastgo/i18n as ES modules.
const catalogs = new Map<Locale, DriverText>();

/** The catalog text of a locale, so a test never copies a string. */
export function text(locale: Locale): DriverText {
  let found = catalogs.get(locale);
  if (!found) {
    const file = path.resolve(
      import.meta.dirname,
      "../../../packages/i18n/src/messages",
      `${locale}.json`,
    );
    found = (JSON.parse(readFileSync(file, "utf8")) as { driverApp: DriverText }).driverApp;
    catalogs.set(locale, found);
  }
  return found;
}

/** The business placeholder of a locale, such as [TÉLÉPHONE] in fr. */
export function phonePlaceholder(locale: Locale): string {
  const file = path.resolve(
    import.meta.dirname,
    "../../../packages/i18n/src/messages",
    `${locale}.json`,
  );
  return (JSON.parse(readFileSync(file, "utf8")) as { placeholders: { phone: string } })
    .placeholders.phone;
}

/** Fills the {name} placeholders of a catalog message (simple messages only). */
export function fill(message: string, params: Record<string, string>): string {
  return message.replace(/\{(\w+)\}/g, (_match, key: string) => params[key] ?? `{${key}}`);
}

export const noOverflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

export async function axe(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  return results.violations.map((violation) => ({
    id: violation.id,
    impact: violation.impact,
    nodes: violation.nodes.map((node) => node.target.join(" ")).slice(0, 5),
  }));
}

export async function shot(page: Page, name: string) {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

/** lang, dir, no horizontal scroll, axe: the checks every screen goes through. Call it when the screen is loaded. */
export async function checkScreen(page: Page, locale: LocaleCase, name: string) {
  await expect(page.locator("html")).toHaveAttribute("lang", locale.code);
  await expect(page.locator("html")).toHaveAttribute("dir", locale.dir);
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
  expect(await axe(page)).toEqual([]);
  await shot(page, `${name}-${locale.code}-${page.viewportSize()?.width ?? 0}`);
}

/** Marks this device as known through the dev-only screen (the build of the e2e has VITE_FG_DEV=1). */
export async function knowDevice(page: Page, locale: Locale = "fr") {
  await page.goto(`/${locale}/dev`);
  await page.getByRole("button", { name: text(locale).dev.enrol }).click();
  await expect(page.getByText(text(locale).dev.done)).toBeVisible();
}

/** Types a PIN on the keypad with the mouse (the buttons are found by their name). */
export async function typePin(page: Page, pin: string) {
  for (const digit of pin) await page.getByRole("button", { name: digit, exact: true }).click();
}

export const GOOD_PIN = SAMI.pin;
/** A PIN that is not Sami's. */
export const BAD_PIN = SAMI.pin === "0000" ? "1111" : "0000";
export { DRIVER_PIN_LENGTH, SAMI };

/** Known device, sign in with the keypad, wait for the home screen. One sign-in per page (RV-41). */
export async function signIn(page: Page, locale: Locale = "fr") {
  await knowDevice(page, locale);
  await page.goto(`/${locale}/connexion`);
  await expect(page.getByRole("heading", { level: 1 })).toContainText(SAMI.firstName);
  await typePin(page, GOOD_PIN);
  await expect(page).toHaveURL(new RegExp(`/${locale}/missions$`));
  await expect(page.getByRole("heading", { level: 1 })).toContainText(SAMI.firstName);
}

/** Goes on duty from the Missions tab and waits for the AL04 header. */
export async function goOnDuty(page: Page, locale: Locale = "fr") {
  await page.getByRole("button", { name: text(locale).home.goOn }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(text(locale).missions.header);
}

/** Replaces the mock missions table (a stored `{}` is an empty table, the fixtures are not brought back). Run it after sign-in. */
export async function putMissions(page: Page, table: Record<string, unknown>) {
  await page.evaluate(
    ([key, value]) => localStorage.setItem(key as string, value as string),
    ["fg.driver.mock.missions", JSON.stringify(table)],
  );
}
