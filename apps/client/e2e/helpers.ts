import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, type Page, type Request, type Route } from "@playwright/test";
import { brandText } from "@fastgo/i18n/brand";
import { axe } from "@fastgo/config/e2e/axe";
import type { components, ErrorBody } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n/locales";
import type frMessages from "../../../packages/i18n/src/messages/fr.json";

export { axe };

export type Messages = typeof frMessages;
export type Me = components["schemas"]["Me"];

export const LOCALES = [
  { code: "fr", dir: "ltr" },
  { code: "ar", dir: "rtl" },
  { code: "en", dir: "ltr" },
] as const satisfies readonly { code: Locale; dir: "ltr" | "rtl" }[];

export type LocaleCase = (typeof LOCALES)[number];

// The catalogs are read from the file: Playwright's loader cannot import the JSON files of @fastgo/i18n as ES modules.
const catalogs = new Map<Locale, Messages>();

/** The catalog of a locale, so a test never copies a string. */
export function text(locale: Locale): Messages {
  let found = catalogs.get(locale);
  if (!found) {
    const file = path.resolve(
      import.meta.dirname,
      "../../../packages/i18n/src/messages",
      `${locale}.json`,
    );
    found = JSON.parse(brandText(readFileSync(file, "utf8"))) as Messages;
    catalogs.set(locale, found);
  }
  return found;
}

/** A message with its `{name}` filled in. */
export const fill = (message: string, params: Record<string, string>): string =>
  message.replace(/\{(\w+)\}/g, (_match, key: string) => params[key] ?? `{${key}}`);

/** Fake person. */
export const PHONE = "+21650000000";
export const TYPED = "50 000 000";
export const me = (locale: Locale = "fr"): Me => ({
  account_id: "a1",
  user_id: "a1",
  kind: "customer",
  role: "individual",
  suspended: false,
  contract: null,
  name: "Amel B.",
  phone: PHONE,
  email: null,
  google: false,
  phone_verified: true,
  email_verified: false,
  password_set: true,
  locale,
  notifications: { sms: true, email: true, offers: false },
});

export type Answer = { status: number; body?: unknown; headers?: Record<string, string> } | "lost";
export type Call = {
  method: string;
  path: string;
  query: URLSearchParams;
  authorization?: string;
  cookie?: string;
  idempotencyKey?: string;
  body: unknown;
};

export const refusal = (
  status: number,
  reason: string,
  name: string,
  code: ErrorBody["error"]["code"] = "RULE_REFUSED",
  details?: Record<string, number>,
): Answer => ({
  status,
  body: {
    error: { code, message: "refused", trace_id: "e2e", fields: [{ name, reason, details }] },
  },
});

/** The JSON body, or the raw text of a multipart one. */
function bodyOf(request: Request): unknown {
  try {
    return request.postDataJSON() as unknown;
  } catch {
    return request.postData();
  }
}

/**
 * `/v1` answered in the page, typed on the contract. A test changes `answers` to make a case; `calls` is what the app sent.
 * A route with no answer is a 404, so a call nobody expected shows.
 */
export async function fakeApi(page: Page) {
  const soon = () => new Date(Date.now() + 600_000).toISOString();
  let tokens = 0;
  const calls: Call[] = [];
  const urls: string[] = [];
  let account = me();
  const answers: Record<string, (call: Call) => Answer | Promise<Answer>> = {
    "POST /v1/phone-checks": () => ({
      status: 202,
      body: { expires_at: soon(), resend_at: new Date(Date.now() + 60_000).toISOString() },
    }),
    "POST /v1/phone-checks/verify": () => ({ status: 200, body: { phone_check_id: "check-1" } }),
    "POST /v1/app/sessions": () => {
      const body: components["schemas"]["AppSignedIn"] = {
        session_token: `tok-secret-${++tokens}`,
        me: account,
      };
      return { status: 201, body };
    },
    "GET /v1/me": () => ({ status: 200, body: account }),
    "PATCH /v1/me": () => ({ status: 200, body: account }),
    "DELETE /v1/sessions": () => ({ status: 204 }),
  };
  page.on("request", (request) => urls.push(request.url()));
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const key = `${request.method()} ${new URL(request.url()).pathname}`;
    const headers = await request.allHeaders();
    const url = new URL(request.url());
    const call: Call = {
      method: request.method(),
      path: url.pathname,
      query: url.searchParams,
      authorization: headers.authorization,
      cookie: headers.cookie,
      idempotencyKey: headers["idempotency-key"],
      body: bodyOf(request),
    };
    calls.push(call);
    const answer = await (answers[key]?.(call) ?? { status: 404 });
    if (answer === "lost") return route.abort("connectionreset");
    await route.fulfill({
      status: answer.status,
      headers: answer.headers,
      contentType: "application/json",
      body: answer.body === undefined ? "" : JSON.stringify(answer.body),
    });
  });
  return {
    answers,
    calls,
    urls,
    sent: (key: string) => calls.filter((call) => `${call.method} ${call.path}` === key),
    setAccount: (next: Me) => void (account = next),
  };
}

export const h1 = (page: Page) => page.getByRole("heading", { level: 1 });

export const tab = (page: Page, locale: Locale, name: "home" | "account") =>
  page.getByRole("navigation", { name: text(locale).driverApp.tabs.label }).getByRole("link", {
    name: name === "home" ? text(locale).common.home : text(locale).clientApp.tabs.account,
  });

export const phoneField = (page: Page) => page.locator('input[name="phone"]');
export const codeField = (page: Page, locale: Locale = "fr") =>
  page.getByLabel(fill(text(locale).auth.code.label, { length: "6" }));

/** AC03: the number and the terms, then "send the code". The screen is already open. */
export async function askCode(page: Page, locale: Locale = "fr", phone = TYPED) {
  await phoneField(page).fill(phone);
  await page.locator("#app-terms").check();
  await page.getByRole("button", { name: text(locale).auth.googlePhone.submit }).click();
  await expect(h1(page)).toHaveText(text(locale).auth.code.title);
}

export async function typeCode(page: Page, code: string, locale: Locale = "fr") {
  await codeField(page, locale).fill(code);
  await page.getByRole("button", { name: text(locale).auth.code.verify }).click();
}

export async function signIn(page: Page, locale: Locale = "fr") {
  await page.goto(`/${locale}/connexion`);
  await askCode(page, locale);
  await typeCode(page, "123456", locale);
  await expect(h1(page)).toHaveText(
    fill(text(locale).clientApp.home.greetingName, { name: "Amel" }),
  );
}

export const noOverflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/** lang, dir, no horizontal scroll, axe (light and dark): the checks every screen goes through. */
export async function checkScreen(page: Page, locale: LocaleCase) {
  await expect(page.locator("html")).toHaveAttribute("lang", locale.code);
  await expect(page.locator("html")).toHaveAttribute("dir", locale.dir);
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
  expect(await axe(page)).toEqual([]);
}
