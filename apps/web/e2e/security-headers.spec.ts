import type { Page } from "@playwright/test";
import { openForm, watchCspViolations } from "./helpers";
import { payAndAccept, start, toReview } from "./flow";
import { expect, test } from "./texts";

/**
 * GH-162: security headers on web pages. The Content-Security-Policy is ENFORCED: what it does not
 * allow is blocked. One test proves that it blocks; others prove that normal pages and the order flow
 * log no violation, so nothing the site needs is blocked.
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
const MERCHANT = "+216 71 000 011"; // fixture company admin

async function signIn(page: Page, phone: string) {
  await openForm(page, "/fr/connexion");
  await page.getByRole("textbox", { name: "Téléphone ou e-mail" }).fill(phone);
  await page.locator('input[name="password"]').fill(PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).not.toHaveURL(/\/connexion/);
}

function expectSecurityHeaders(headers: Record<string, string>) {
  expect(headers["content-security-policy"]).toBe(CSP);
  expect(headers["content-security-policy-report-only"]).toBeUndefined();
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  expect(headers["x-frame-options"]).toBe("DENY");
}

test("GH-162: a public page carries the enforced CSP and the other security headers", async ({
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

test("SEC5: the join page and the e-mail page of a company carry the same headers", async ({
  page,
}) => {
  const join = await page.goto("/fr/rejoindre");
  expect(join?.status()).toBe(200);
  expectSecurityHeaders(join!.headers());
  await signIn(page, MERCHANT);
  const email = await page.goto("/fr/pro/email");
  expect(email?.status()).toBe(200);
  expect(new URL(page.url()).pathname).toBe("/fr/pro/email");
  expectSecurityHeaders(email!.headers());
});

// SEC5: Caddy gives an answer without a policy one that loads nothing, so a page without its own would be blank.
for (const [what, path, status] of [
  ["the not-found page", "/fr/contact.", 404],
  ["the not-found page in Arabic", "/ar/x/y.z", 404],
  ["the recipient page", "/fr/d/abc.def", 200],
  ["the name of a file, under a language", "/fr/robots.txt", 404],
  ["an address outside a language", "/foo.bar", 404],
  ["the name of a file in another case", "/ROBOTS.TXT", 404],
  ["SEC9: the name of the push worker in another case", "/SW.js", 404],
  ["the name of the Shopify page in another case", "/fr/Shopify", 404],
  ["a file that does not exist", "/brand/no-such.svg", 404],
  ["an address of Next that does not exist", "/_next/no-such", 404],
] as const)
  test(`SEC5: ${what} at ${path} carries the page policy and breaks none of it`, async ({
    page,
  }) => {
    const violations = watchCspViolations(page);
    const response = await page.goto(path);
    expect(response!.status()).toBe(status);
    expect(response!.headers()["content-type"]).toContain("text/html");
    const headers = response!.headers();
    expect(headers["content-security-policy"]).toBe(CSP);
    expect(headers["x-frame-options"]).toBe("DENY");
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    expect(violations).toEqual([]);
  });

test("GH-162, SEC5: files are not given the page policy", async ({ request }) => {
  for (const path of [
    "/brand/logo-dark.svg",
    "/brand/icon-192.png",
    "/examples/facture-exemple.pdf",
    "/templates/modele-import-apex-delivery.xlsx",
    "/third-party-licenses.txt",
    "/downloads/apex-delivery-woocommerce.zip",
    "/robots.txt",
    "/sitemap.xml",
    "/fr/manifest.webmanifest",
  ]) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(200);
    expect(response.headers()["content-security-policy"], path).toBeUndefined();
  }
});

test("SEC5: a file that runs as a worker has a policy of its own", async ({ page, request }) => {
  await page.goto("/fr");
  const chunk = await page.locator('script[src^="/_next/static/"]').first().getAttribute("src");
  // The push worker alone shows a picture: the icon of its notification.
  for (const [url, images] of [
    [chunk!, ""],
    ["/sw.js", "; img-src 'self'"],
  ] as const) {
    const response = await request.get(url);
    expect(response.status(), url).toBe(200);
    expect(response.headers()["content-security-policy"], url).toBe(
      `default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'${images}`,
    );
  }
});

test("SEC5: the language cookie is Secure, from the server and from the language links", async ({
  page,
  context,
}) => {
  const language = async () =>
    (await context.cookies()).find((cookie) => cookie.name === "NEXT_LOCALE");
  await page.goto("/ar");
  expect(await language()).toMatchObject({ value: "ar", secure: true, sameSite: "Lax" });
  await expect(page.locator("html")).toHaveAttribute("lang", "ar");
  await context.clearCookies();
  await openForm(page, "/ar/contact");
  await context.clearCookies();
  await page.locator('a[hreflang="en"], a[lang="en"]').first().click();
  await expect(page).toHaveURL(/\/en\/contact/);
  await expect.poll(language).toMatchObject({ value: "en", secure: true });
});

test("GH-162: a script and a fetch to another origin are blocked by the policy", async ({
  page,
}) => {
  const violations = watchCspViolations(page);
  const script = "https://outside.example/outside.js";
  const data = "https://outside.example/data";
  // Both are answered here, CORS included: only the policy can stop them.
  let asked = 0;
  await page.route("https://outside.example/**", (route) => {
    asked += 1;
    return route.fulfill({
      headers: { "access-control-allow-origin": "*" },
      contentType: "text/javascript",
      body: "window.__outside = true;",
    });
  });
  await page.goto("/fr");
  const result = await page.evaluate(
    async ([script, data]) => {
      const loaded = await new Promise<boolean>((resolve) => {
        const tag = document.createElement("script");
        tag.src = script!;
        tag.onload = () => resolve(true);
        tag.onerror = () => resolve(false);
        document.head.appendChild(tag);
      });
      const fetched = await fetch(data!).then(
        () => true,
        () => false,
      );
      return { loaded, fetched, ran: "__outside" in window };
    },
    [script, data],
  );
  expect(result).toEqual({ loaded: false, fetched: false, ran: false });
  expect(asked).toBe(0);
  await expect.poll(() => violations.join("\n")).toContain(script);
  await expect.poll(() => violations.join("\n")).toContain(data);
});

// One page, one test (CI8): the fifteen in one test took 12 s of its 30.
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
  "/fr/fermer-mon-compte",
  "/fr/legal/cgv",
  "/fr/connexion",
  "/fr/inscription",
  "/fr/rejoindre",
]) {
  test(`GH-162: ${url} logs no CSP violation`, async ({ page }) => {
    const violations = watchCspViolations(page);
    await page.goto(url);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForLoadState("networkidle");
    expect(violations).toEqual([]);
  });
}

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
    "/fr/compte/commandes/recurrentes",
    "/fr/compte/commandes/recurrentes/nouvelle?commande=FG-5A1D-0008",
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
