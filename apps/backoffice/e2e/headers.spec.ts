import { expect, test, type Response } from "@playwright/test";
import { NOW, claimsApi } from "./claims-fixtures";
import { DRIVERS, DRV_OK, queue } from "./dispatch-fixtures";
import { ZONES, dispatchMap } from "./dispatch-map-fixtures";
import { fakeApi, me, watchCsp } from "./helpers";
import { ITEMS } from "./orders-fixtures";
import { ZONE_MAP } from "./zones-fixtures";

// #438: the security headers of the back office. The policy is enforced, so every screen here is also watched for a violation.

const STATIC_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
};
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const ok = (body: unknown) => ({ status: 200, body });

/** The headers of a page, and every script of its HTML carries the nonce of its policy. Returns the nonce. */
async function checkDocument(response: Response | null): Promise<string> {
  const headers = response!.headers();
  expect(headers).toMatchObject(STATIC_HEADERS);
  const csp = headers["content-security-policy"] ?? "";
  const script = csp.split("; ").find((part) => part.startsWith("script-src ")) ?? "";
  expect(script).toMatch(/^script-src 'self' 'nonce-[A-Za-z0-9+/=_-]{20,}' 'strict-dynamic'$/);
  expect(csp).toContain("frame-ancestors 'none'");
  // CMD-02: the street map's own worker, and no other one.
  expect(csp.split("; ")).toContain("worker-src 'self'");
  const nonce = /'nonce-([^']+)'/.exec(script)![1]!;
  const tags = (await response!.text()).match(/<script\b[^>]*>/g) ?? [];
  expect(tags.length).toBeGreaterThan(0);
  expect(tags.filter((tag) => !tag.includes(`nonce="${nonce}"`))).toEqual([]);
  return nonce;
}

test("#438 the sign-in page has the headers, and a new nonce at each request", async ({ page }) => {
  const violations = await watchCsp(page);
  await fakeApi(page);
  const first = await checkDocument(await page.goto("/fr/connexion"));
  const second = await checkDocument(await page.reload());
  expect(second).not.toBe(first);
  await expect(page.getByRole("button", { name: "Se connecter" })).toBeVisible();
  expect(violations).toEqual([]);
});

test("#438 signing in, then a signed-in page: headers, live link, no violation", async ({
  page,
}) => {
  const violations = await watchCsp(page);
  await fakeApi(page, { signIn: { status: 201, body: me("agent") } });
  await page.goto("/fr/connexion");
  await page.getByLabel(/E-mail professionnel/).fill("nadia@fastgo.example");
  await page.getByLabel("Mot de passe", { exact: true }).fill("a long password");
  await page.getByLabel(/Code de l'application/).fill("417823");
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).toHaveURL(/\/fr\/tableau-de-bord$/);
  await checkDocument(await page.goto("/fr/commandes"));
  await expect(page.locator("main h1")).toBeVisible();
  expect(violations).toEqual([]);
});

for (const [saved, target] of [
  [null, "/fr"],
  ["ar", "/ar"],
] as const) {
  test(`#438 the redirect of / to ${target} and its target have the headers`, async ({
    page,
    context,
    baseURL,
  }) => {
    const violations = await watchCsp(page);
    await fakeApi(page);
    if (saved) await context.addCookies([{ name: "NEXT_LOCALE", value: saved, url: baseURL! }]);
    const response = await page.goto("/");
    const redirect = await response!.request().redirectedFrom()!.response();
    expect(redirect!.status()).toBe(307);
    expect(redirect!.headers()).toMatchObject(STATIC_HEADERS);
    expect(new URL(response!.url()).pathname).toBe(target);
    await checkDocument(response);
    await expect(page).toHaveURL(new RegExp(`${target}/connexion$`));
    expect(violations).toEqual([]);
  });
}

test("#438 a page with a dot in its address has the headers too", async ({ page }) => {
  await fakeApi(page, { me: me("admin") });
  for (const path of ["/fr/commandes/a.b", "/ar/livreurs/a.b"])
    await checkDocument(await page.goto(path));
});

// #650: an address outside the languages, with a dot or not, ends on the 404 page of a language: readable, under its nonce policy.
// Not `/favicon.ico`: Playwright aborts it when a test has routes.
for (const path of [
  "/robots.txt",
  "/a/b.c",
  "/api",
  "/api/x",
  "/trpc/x",
  "/_vercel/x",
  "/brandx",
  "/FR/x.y",
]) {
  test(`#650 ${path} ends on a readable 404 page with the headers`, async ({ page, request }) => {
    const violations = await watchCsp(page);
    await fakeApi(page, { me: me("admin") });
    // The first answer, a redirect, has them too.
    const first = await request.get(path, { maxRedirects: 0 });
    expect(first.headers()).toMatchObject(STATIC_HEADERS);
    expect(first.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
    const response = await page.goto(path);
    expect(response!.status()).toBe(404);
    await checkDocument(response);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    expect(violations).toEqual([]);
  });
}

test("#650 a brand picture still loads", async ({ request }) => {
  const response = await request.get("/brand/logo-dark.svg");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toBe("image/svg+xml");
});

// An unknown section, and a path no route matches.
for (const path of ["/fr/nimporte", "/ar/a/b/c", "/fr/x.y"]) {
  test(`#438 the 404 of ${path} has the headers and no violation`, async ({ page }) => {
    const violations = await watchCsp(page);
    await fakeApi(page, { me: me("admin") });
    const response = await page.goto(path);
    expect(response!.status()).toBe(404);
    await checkDocument(response);
    await page.waitForLoadState("networkidle");
    expect(violations).toEqual([]);
  });
}

test("#438 the dispatch map and the zones map: no violation", async ({ page }) => {
  const violations = await watchCsp(page);
  await fakeApi(page, {
    me: me("logistics"),
    queue: ok(queue()),
    drivers: ok(DRIVERS),
    map: ok(dispatchMap()),
    zones: ok(ZONES),
    handlers: [
      (call) =>
        call.method === "GET" && call.path === "/v1/zones/map"
          ? ok({ items: ZONE_MAP.items })
          : undefined,
    ],
  });
  await page.goto("/fr/dispatch");
  await page.locator(`button[data-driver="${DRV_OK}"]`).click();
  await expect(page.getByTestId("map-route")).toHaveCount(1);
  await page.goto("/fr/zones");
  await expect(page.locator("main svg path").first()).toBeAttached();
  expect(violations).toEqual([]);
});

test("#438 a photo, an attachment opened from a blob and its download: no violation", async ({
  page,
}) => {
  const violations = await watchCsp(page);
  await page.clock.setFixedTime(NOW);
  const api = claimsApi("customer_service");
  await fakeApi(page, { me: me("customer_service"), handlers: [api.handler] });
  await api.files(page);
  await page.goto("/fr/reclamations/T-2041");
  await page.getByRole("textbox", { name: "Réponse au client" }).fill("Voici la photo.");
  await page
    .locator('main input[type="file"]')
    .setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: PNG });
  await page.getByRole("button", { name: "Envoyer au client" }).click();
  await page
    .locator("main [data-message]")
    .getByRole("button", { name: /photo\.png/ })
    .click();
  const image = page.getByRole("dialog").getByRole("img", { name: "photo.png" });
  await expect(image).toHaveAttribute("src", /^blob:/);
  await expect.poll(() => image.evaluate((e: HTMLImageElement) => e.naturalWidth)).toBe(1);
  const download = page.waitForEvent("download");
  await page.getByRole("dialog").getByRole("button", { name: "Télécharger" }).click();
  expect((await download).suggestedFilename()).toBe("photo.png");
  expect(violations).toEqual([]);
});

test("#438 the CSV export: no violation", async ({ page }) => {
  const violations = await watchCsp(page);
  await fakeApi(page, { me: me("agent"), orders: ok({ items: ITEMS, next_cursor: null }) });
  await page.goto("/fr/commandes");
  await expect(page.getByText("FG-R9XT-4MLA").first()).toBeVisible();
  const download = page.waitForEvent("download");
  await page.locator("main").getByRole("button", { name: /CSV/ }).click();
  expect((await download).suggestedFilename()).toMatch(/\.csv$/);
  expect(violations).toEqual([]);
});

test("#438 the dark theme is set by the inline script itself, then survives a change of language", async ({
  page,
}) => {
  const violations = await watchCsp(page);
  await fakeApi(page, { me: me("admin") });
  await page.emulateMedia({ colorScheme: "dark" });
  // No bundle: only the script of the <head> can write data-theme.
  await page.route("**/_next/static/**/*.js*", (route) => route.abort());
  await page.goto("/fr/commandes");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.unroute("**/_next/static/**/*.js*");
  await page.goto("/fr/commandes");
  await page.getByRole("button", { name: "Nadia B." }).click();
  await page.getByRole("link", { name: "عربي" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "ar");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(violations).toEqual([]);
});

test("#438 an injected inline script or handler does not run", async ({ page }) => {
  const violations = await watchCsp(page);
  await fakeApi(page);
  // As an injection into the server's HTML would do: the page keeps its own headers.
  await page.route("**/fr/connexion", async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(
      "</body>",
      '<script>window.injected = "script"</script><img src="data:," onerror="window.injected = \'handler\'"></body>',
    );
    await route.fulfill({ response, body });
  });
  await page.goto("/fr/connexion");
  await expect.poll(() => violations.length).toBeGreaterThanOrEqual(2);
  expect(await page.evaluate(() => (window as { injected?: string }).injected)).toBeUndefined();
});

test("SEC5 a file that runs as a worker has a policy of its own, and the language cookie is Secure", async ({
  page,
  request,
  context,
}) => {
  await page.goto("/ar/connexion");
  const chunk = await page.locator('script[src^="/_next/static/"]').first().getAttribute("src");
  const response = await request.get(chunk!);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-security-policy"]).toBe(
    "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  );
  const language = (await context.cookies()).find((cookie) => cookie.name === "NEXT_LOCALE");
  expect(language).toMatchObject({ value: "ar", secure: true });
});
