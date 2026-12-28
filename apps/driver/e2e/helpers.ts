import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { brandText } from "@fastgo/i18n/brand";
import { axe } from "@fastgo/config/e2e/axe";
import { DRIVER_PIN_LENGTH } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n/locales";
import type frMessages from "../../../packages/i18n/src/messages/fr.json";
import { SAMI } from "../src/lib/data/fixtures/drivers";

export { axe };

export const SHOTS = path.join(process.cwd(), "test-results", "shots");

export const LOCALES = [
  { code: "fr", dir: "ltr" },
  { code: "ar", dir: "rtl" },
  { code: "en", dir: "ltr" },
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
    found = (JSON.parse(brandText(readFileSync(file, "utf8"))) as { driverApp: DriverText })
      .driverApp;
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
  return (JSON.parse(brandText(readFileSync(file, "utf8"))) as { placeholders: { phone: string } })
    .placeholders.phone;
}

/** The text a message shows: its `{name}` filled in and its rich tags (`<ltr>`, `<amount>`) removed. */
export function fill(message: string, params: Record<string, string>): string {
  return message
    .replace(/\{(\w+)\}/g, (_match, key: string) => params[key] ?? `{${key}}`)
    .replace(/<\/?\w+>/g, "");
}

export const noOverflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/**
 * Android's text size multiplies every font size and line height; px and rem lengths stay (as in
 * apps/client/e2e/phone-display.spec.ts). Twice is its largest. Once per page load. `inherit` names elements left without a size of
 * their own, so that they follow their parent, as a percentage does on a phone.
 */
export const scaleText = (page: Page, { times = 2, inherit = "" } = {}) =>
  page.evaluate(
    ({ times, skip }) => {
      const elements = [
        ...document.querySelectorAll<HTMLElement>(
          skip ? `body, body *:not(${skip})` : "body, body *",
        ),
      ];
      const read = elements.map((element) => {
        const style = getComputedStyle(element);
        return [parseFloat(style.fontSize), parseFloat(style.lineHeight)] as const;
      });
      elements.forEach((element, i) => {
        const [size, line] = read[i]!;
        element.style.fontSize = `${size * times}px`;
        // NaN is "normal", which follows the font size by itself.
        if (!Number.isNaN(line)) element.style.lineHeight = `${line * times}px`;
      });
    },
    { times, skip: inherit },
  );

/** As tall as the page, so that the tab bar hides no row from axe (a half-covered target reads as too small). */
export const wholePage = async (page: Page) =>
  page.setViewportSize({
    width: page.viewportSize()?.width ?? 360,
    height: await page.evaluate(() => document.documentElement.scrollHeight + 100),
  });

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

/**
 * Empties the mock chats (XC4; `chat.spec.ts` covers them): the seeded message's notice moves a link or a button half under the tab bar,
 * which axe reads as a target too small. Run it after sign-in.
 */
export const noChat = (page: Page) =>
  page.evaluate(() => localStorage.setItem("fg.driver.mock.chat", "{}"));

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

/**
 * Replaces the Web Audio API of the page with a fake that counts beeps in `window.__beeps` (an oscillator that was started).
 * "blocked": the context starts suspended and `resume()` waits until the test calls `window.__allowAudio()`, like a browser that wants a tap.
 * "running": the context is running at once. Run before the page loads.
 */
export async function stubAudio(page: Page, mode: "blocked" | "running") {
  await page.addInitScript((initial) => {
    const w = window as unknown as Record<string, unknown>;
    w.__beeps = 0;
    const contexts: { state: string; onstatechange: (() => void) | null }[] = [];
    w.__allowAudio = () => {
      for (const c of contexts) {
        c.state = "running";
        c.onstatechange?.();
      }
    };
    class FakeAudioContext {
      state = initial === "running" ? "running" : "suspended";
      onstatechange: (() => void) | null = null;
      destination = {};
      currentTime = 0;
      constructor() {
        contexts.push(this);
      }
      resume() {
        if (initial === "running") return Promise.resolve();
        // A browser that wants a user gesture: it only resumes when the user's tap makes the test allow it.
        return new Promise<void>((resolve) => {
          const timer = setInterval(() => {
            if (this.state === "running") {
              clearInterval(timer);
              resolve();
            }
          }, 20);
        });
      }
      createOscillator() {
        return {
          type: "",
          frequency: { value: 0 },
          connect() {},
          start() {
            (w.__beeps as number) += 1;
          },
          stop() {},
        };
      }
      createGain() {
        return { gain: { value: 0 }, connect() {} };
      }
    }
    w.AudioContext = FakeAudioContext;
  }, mode);
}

export const beeps = (page: Page) =>
  page.evaluate(() => (window as unknown as { __beeps: number }).__beeps);

/** Another tab of the same browser: it makes a new offer through the dev screen. The driver's page finds it through the storage event or its poll. */
export async function sendOffer(
  page: Page,
  locale: Locale = "fr",
  kind: "delay" | "noDelay" = "delay",
) {
  const other = await page.context().newPage();
  await other.goto(`/${locale}/dev`);
  const label = kind === "noDelay" ? text(locale).dev.sendOfferNoDelay : text(locale).dev.sendOffer;
  await other.getByRole("button", { name: label }).click();
  const result = other.getByTestId("offer-result");
  await expect(result).not.toBeEmpty();
  const message = (await result.innerText()).trim();
  await other.close();
  return message;
}

type StoredMission = {
  id: string;
  status: string;
  trackingCode: string;
  refusalReason?: string;
  expiresAt: string | null;
};
/** Dev switch of the mock: `"1"` and the server cannot be reached for what the phone's queue sends (LIV-10). */
export const setOffline = (page: Page, on: boolean) =>
  page.evaluate((value) => {
    if (value) localStorage.setItem("fg.driver.mock.offline", "1");
    else localStorage.removeItem("fg.driver.mock.offline");
  }, on);

/** LIV-10: what Sami's offline queue holds: the kinds that wait, and what was refused. */
export const queued = (page: Page) =>
  page.evaluate((key) => {
    const row = JSON.parse(localStorage.getItem(key) ?? "{}");
    return {
      items: ((row.items ?? []) as { kind: string }[]).map((i) => i.kind),
      refused: Object.keys(row.refused ?? {}),
      problems: Object.keys(row.problems ?? {}),
    };
  }, `fg.driver.queue.${SAMI.id}`);

/** LIV-10: the files of the photo store. The database is only opened once the app made it (opening it first would leave it without a table). */
export const photoCount = (page: Page) =>
  page.evaluate(async () => {
    const made = (await indexedDB.databases()).some((d) => d.name === "fg.driver.photos");
    if (!made) return 0;
    return new Promise<number>((resolve, reject) => {
      const request = indexedDB.open("fg.driver.photos");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const count = db.transaction("photos").objectStore("photos").count();
        count.onsuccess = () => {
          db.close();
          resolve(count.result);
        };
      };
    });
  });

export const missionRows = (page: Page) =>
  page.evaluate(() =>
    Object.values(
      JSON.parse(localStorage.getItem("fg.driver.mock.missions") ?? "{}") as Record<
        string,
        unknown
      >,
    ),
  ) as Promise<StoredMission[]>;
/** The missions of Sami in one state (the fixtures also hold one mission of Amine, who is accepted too). */
export async function samiRows(page: Page, status: string) {
  return (await missionRows(page)).filter((m) => m.status === status && m.id !== "mis-amine");
}

/** The catalog name of an offer (Express, Standard, Programmée), read from the shared `offers` namespace. */
export function offerName(locale: Locale, code: "express" | "standard" | "scheduled"): string {
  const file = path.resolve(
    import.meta.dirname,
    "../../../packages/i18n/src/messages",
    `${locale}.json`,
  );
  return (
    (
      JSON.parse(brandText(readFileSync(file, "utf8"))) as {
        offers: Record<string, { name: string }>;
      }
    ).offers[code]?.name ?? code
  );
}

/**
 * Plays the other people of the cash through the dev tool of the dev screen (`window.__fgDevCash`, mock only), in another tab of the same
 * browser: `count` is the cashier's count of the driver's declared session, `addLine` a collected mission on the open session.
 */
export async function devCash(
  page: Page,
  call:
    | { method: "count"; args: [number, string?] }
    | { method: "settleWithout"; args: [] }
    | { method: "addLine"; args: [number, ("delivery" | "pickup")?] },
): Promise<boolean> {
  const other = await page.context().newPage();
  await other.goto("/fr/dev");
  await other.waitForFunction(() => "__fgDevCash" in window);
  const ok = await other.evaluate(
    ([method, args]) =>
      (window as unknown as { __fgDevCash: Record<string, (...a: unknown[]) => boolean> })
        .__fgDevCash[method as string]!(...(args as unknown[])),
    [call.method, call.args] as const,
  );
  await other.close();
  return ok;
}
