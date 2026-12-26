import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, type Page, type Request } from "@playwright/test";
import { axe } from "@fastgo/config/e2e/axe";

export { axe };

/** Shared by order-flow.spec.ts and auth.spec.ts (same checks as public-site.spec.ts). */
export const SHOTS = path.join(process.cwd(), "test-results", "shots");

export const LOCALES = [
  { code: "fr", dir: "ltr" },
  { code: "ar", dir: "rtl" },
] as const;

export const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 360, height: 800 },
] as const;

export const noOverflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

export const shot = async (page: Page, name: string) => {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
};

/** lang, dir, one h1, no horizontal scroll, screenshot, axe. */
export async function checkPage(page: Page, locale: { code: string; dir: string }, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator("html")).toHaveAttribute("lang", locale.code);
  await expect(page.locator("html")).toHaveAttribute("dir", locale.dir);
  await expect(page.locator("h1")).toHaveCount(1);
  expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
  await shot(page, name);
  expect(await axe(page), "axe violations").toEqual([]);
}

/** A page load of sign-in, not the guard's move to it inside the app, nor the frame of the Google button. */
export const loadsSignIn = (request: Request) =>
  request.isNavigationRequest() && /\/connexion\?next=/.test(request.url());

/**
 * A write of a guarded page answered 401: `act` leads to sign-in by the account guard, inside the app. A page load of sign-in on top
 * of it is a second leave, which wipes what the person already types there.
 */
export async function leavesOnce(page: Page, act: () => Promise<void>, url: RegExp) {
  const loads: string[] = [];
  const seen = (request: Request) => {
    if (loadsSignIn(request)) loads.push(request.url());
  };
  page.on("request", seen);
  await act();
  await expect(page).toHaveURL(url);
  await expect(page.getByRole("button", { name: "Se connecter", exact: true })).toBeVisible();
  page.off("request", seen);
  expect(loads, "page loads of sign-in after the guard").toEqual([]);
}

/** 4 November 2026, 09:30 in Tunis: every example pickup slot from 11:00 is still ahead. */
export { MORNING } from "./morning";

/** Fixture code of the mock (lib/data/fixtures/accounts.ts): the first code sent to a phone. */
export const FIRST_CODE = "482615";
export const SECOND_CODE = "731904";

/**
 * goto, then wait until React has attached to the first form of `main` (RV-10). A click before
 * that submits the form natively (a full POST), so the sign-in or sign-up never happens.
 * `networkidle` is only a proxy for this; the form's own React props are the signal.
 */
export async function openForm(page: Page, url: string) {
  await page.goto(url);
  await formHydrated(page);
}

/** Runs in the browser: React has attached to the first form of `main`. */
const reactHasForm = () => {
  const form = document.querySelector("main form");
  return !!form && Object.keys(form).some((key) => key.startsWith("__reactProps"));
};

/** Wait for React on the first form of `main`, after a goto or a client-side navigation. */
export async function formHydrated(page: Page) {
  await page.waitForFunction(reactHasForm);
}

/** The same check, now: false while the page still shows the bare server HTML. */
export const isHydrated = (page: Page) => page.evaluate(reactHasForm);

/**
 * Open a page like a slow phone does: the scripts wait, so only the server HTML can be used.
 * Call the returned function to let them load; it resolves once React has the first form of `main`.
 */
export async function openBeforeScripts(page: Page, url: string) {
  let release = () => {};
  const scripts = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/_next/static/**/*.js*", async (route) => {
    await scripts;
    await route.continue();
  });
  await page.goto(url, { waitUntil: "commit" });
  return async () => {
    expect(await isHydrated(page), "used before React has the form").toBe(false);
    release();
    await formHydrated(page);
  };
}

/**
 * Content-Security-Policy violations (GH-162). The browser logs each blocked resource to the console;
 * returns the live list, to read after the page work is done.
 */
export function watchCspViolations(page: Page): string[] {
  const seen: string[] = [];
  page.on("console", (message) => {
    const text = message.text();
    if (/content security policy/i.test(text)) seen.push(text);
  });
  return seen;
}

/** When the mock order below ended, after an earlier entry of the same status that must not be shown. */
export const ENDED_AT = "2026-12-20T08:05:00.000Z";

/**
 * Ends the mock order FG-7K4M-2QXP: its status, its parcels (copies of its one parcel, one per status
 * given) and, unless `history` is false, the history entries. The page must have shown the order once
 * (the mock tables are then seeded); reload it after.
 */
export const endOrder = (
  page: Page,
  status: string,
  parcelStatuses: string[],
  { history = true } = {},
) =>
  page.evaluate(
    ({ status, parcelStatuses, history, at }) => {
      const table = (key: string) => JSON.parse(localStorage.getItem(key) ?? "{}");
      const save = (key: string, value: unknown) =>
        localStorage.setItem(key, JSON.stringify(value));
      const code = "FG-7K4M-2QXP";
      const orders = table("fg.mock.accountOrders");
      const parcels = table("fg.mock.parcels");
      const events = table("fg.mock.statusEvents");
      const [id, parcel] = Object.entries(parcels).find(
        ([, p]) => (p as { orderCode: string }).orderCode === code,
      ) as [string, { index: number }];
      delete parcels[id];
      parcelStatuses.forEach((parcelStatus, i) => {
        const copy = i === 0 ? id : `${id}-${i}`;
        parcels[copy] = { ...parcel, id: copy, index: i + 1, status: parcelStatus };
      });
      orders[code].status = status;
      if (history)
        for (const [key, occurredAt] of [
          ["earlier", "2026-12-19T07:00:00.000Z"],
          ["ended", at],
        ] as const)
          events[`e2e-${key}`] = {
            id: `e2e-${key}`,
            subjectType: "order",
            subjectId: code,
            toStatus: status,
            occurredAt,
          };
      save("fg.mock.accountOrders", orders);
      save("fg.mock.parcels", parcels);
      save("fg.mock.statusEvents", events);
    },
    { status, parcelStatuses, history, at: ENDED_AT },
  );

/** The five final states of an order, its one parcel then, and what the pages say of it. */
export const ENDED_STATES = [
  {
    status: "delivered",
    parcel: "handed_over",
    text: { fr: "Votre colis est livré", en: "Your parcel is delivered", ar: "تم تسليم طردك" },
  },
  {
    status: "partially_delivered",
    parcel: "handed_over",
    text: {
      fr: "Une partie de vos colis est livrée",
      en: "Some of your parcels are delivered",
      ar: "تم تسليم جزء من طرودك",
    },
  },
  {
    status: "returned",
    parcel: "returned",
    text: {
      fr: "Votre colis est rendu à l'expéditeur",
      en: "Your parcel was returned to the sender",
      ar: "تمت إعادة طردك إلى المرسل",
    },
  },
  {
    status: "lost",
    parcel: "lost",
    text: { fr: "Votre colis est perdu", en: "Your parcel is lost", ar: "فُقد طردك" },
  },
  {
    status: "canceled",
    parcel: "canceled",
    text: { fr: "Votre commande est annulée", en: "Your order is canceled", ar: "تم إلغاء طلبك" },
  },
] as const;
