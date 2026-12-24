import { expect, test, type Page } from "@playwright/test";
import { openForm, watchCspViolations } from "./helpers";
import { payAndAccept, start, toReview } from "./flow";

/**
 * GH-162: security headers on web pages. The Content-Security-Policy is REPORT-ONLY: the browser
 * logs what it would block and blocks nothing. The policy must be right before it is enforced, so
 * the second half proves that normal pages and the order flow log no violation.
 * The suite runs on a production build (`next start`), so script-src has no 'unsafe-eval'.
 */

// Same string as next.config.ts. Kept literal here so a change to the policy is a change to the test.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const PASSWORD = "fastgo-demo-2026"; // fixture password, mock only
const CUSTOMER = "+216 98 000 001"; // fixture account Sami T.

async function signIn(page: Page, phone: string) {
  await openForm(page, "/fr/connexion");
  await page.getByRole("textbox", { name: "Téléphone ou e-mail" }).fill(phone);
  await page.locator('input[name="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).not.toHaveURL(/\/connexion/);
}

function expectSecurityHeaders(headers: Record<string, string>) {
  expect(headers["content-security-policy-report-only"]).toBe(CSP);
  // Report-only: the enforcing header must stay absent until the policy is proven.
  expect(headers["content-security-policy"]).toBeUndefined();
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  expect(headers["x-frame-options"]).toBe("DENY");
}

test("GH-162: a public page carries the report-only CSP and the other security headers", async ({
  page,
}) => {
  for (const url of ["/fr", "/ar/services", "/en/contact"]) {
    const response = await page.goto(url);
    expect(response?.status(), url).toBe(200);
    expectSecurityHeaders(response!.headers());
  }
  // A 404 page is a page too.
  const missing = await page.goto("/fr/no-such-page");
  expect(missing?.status()).toBe(404);
  expectSecurityHeaders(missing!.headers());
});

test("GH-162: an account page carries the same headers", async ({ page }) => {
  await signIn(page, CUSTOMER);
  const response = await page.goto("/fr/compte");
  expect(response?.status()).toBe(200);
  expectSecurityHeaders(response!.headers());
});

test("GH-162: static files are not given the page policy", async ({ request }) => {
  const response = await request.get("/brand/logo-dark.png");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-security-policy-report-only"]).toBeUndefined();
});

test("GH-162: public pages log no CSP violation", async ({ page }) => {
  const violations = watchCspViolations(page);
  for (const url of [
    "/fr",
    "/ar",
    "/en",
    "/fr/services",
    "/fr/commercants",
    "/fr/suivi?n=FG-4B2D-0007",
    "/fr/zones",
    "/fr/aide",
    "/fr/contact",
    "/fr/livreur",
    "/fr/installer",
    "/fr/legal/cgv",
    "/fr/connexion",
    "/fr/inscription",
  ]) {
    await page.goto(url);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForLoadState("networkidle");
  }
  expect(violations).toEqual([]);
});

test("GH-162: the order flow and the account pages log no CSP violation", async ({ page }) => {
  const violations = watchCspViolations(page);
  await start(page);
  await toReview(page);
  await payAndAccept(page);
  await page.getByRole("button", { name: "Valider la commande" }).click();
  await expect(page).toHaveURL(/\/commander\/code$/);
  await page.getByRole("textbox", { name: "Code à 6 chiffres" }).fill("482615");
  await page.getByRole("button", { name: "Vérifier" }).click();
  await expect(page).toHaveURL(/\/commander\/confirmation\?n=FG-/);
  await page.waitForLoadState("networkidle");
  for (const url of [
    "/fr/compte",
    "/fr/compte/commandes",
    "/fr/compte/adresses",
    "/fr/compte/profil",
  ]) {
    await page.goto(url);
    await page.waitForLoadState("networkidle");
  }
  expect(violations).toEqual([]);
});

test("IP02: /sw.js loads under this policy and is never kept by a cache", async ({ request }) => {
  const response = await request.get("/sw.js");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("javascript");
  expect(response.headers()["cache-control"]).toBe("no-cache");
});
