import { type Dialog, type Page, type Route } from "@playwright/test";
import { expect, test } from "./contract";
import { NOTIFICATIONS, apiError, uuid } from "./contract-fixtures";
import { LOCALES, VIEWPORTS, axe, checkPage, noOverflow } from "./helpers";

/**
 * PRO-07 (P08, EX13): the API keys page and its documentation on the API adapter. Every /v1 call is
 * answered here with page.route: no API runs. Fake names and keys.
 */

type Row = Record<string, unknown>;
type Call = { method: string; path: string; body: Row | null };
type Reply = { status: number; body?: unknown } | "cut";

const COMPANY = uuid(1);
const USER_ID = uuid(11);
const SECRET = `fg_test_${"0123456789abcdef".repeat(3)}0123456789ab7e57`;

const key = (over: Row = {}): Row => ({
  id: uuid(701),
  name: "Boutique en ligne",
  mode: "live",
  last4: "3f9a",
  created_at: "2026-10-12T09:00:00Z",
  last_used_at: "2026-11-03T16:20:00Z",
  revoked_at: null,
  ...over,
});
const REVOKED = key({
  id: uuid(702),
  name: "Ancien site",
  mode: "test",
  last4: "b07c",
  last_used_at: null,
  revoked_at: "2026-11-20T10:00:00Z",
});
const TEST_ORDER = {
  id: uuid(801),
  test: true,
  tracking_number: "TEST-9QK2M4XA",
  status: "received",
  service: "standard",
  payment_mode: "cashPickup",
  total_millimes: 8000,
  surcharges: [],
  announced_fees: { retry_fee_millimes: 0, return_fee_millimes: 5000, travel_fee_millimes: 5000 },
  cod_total_millimes: 0,
  recipient_name: "Amel Ben Salah",
  created_at: "2026-11-03T14:05:00Z",
  eta_at: null,
  // A test order: no public tracking page, never weighed.
  reference: null,
  tracking_url: null,
  weight_price: null,
  parcels: [
    { index: 1, barcode: "TEST-9QK2M4XA-1", weight_g: 1500, status: "to_collect", cod_millimes: 0 },
  ],
};

async function fakeApi(
  page: Page,
  opts: { role?: "admin" | "user"; keys?: Row[]; orders?: Row[] } = {},
) {
  const state = {
    role: opts.role ?? "admin",
    keys: opts.keys ?? [key(), { ...REVOKED }],
    orders: opts.orders ?? [TEST_ORDER],
    calls: [] as Call[],
    next: new Map<string, Reply>(),
  };
  await page.addInitScript(
    ({ accountId, userId, role }) => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem(
        "fg.mock.session",
        JSON.stringify({
          accountId,
          userId,
          role,
          kind: "merchant",
          contract: "validated",
          phoneVerified: true,
          maskedPhone: "+216 20 ••• 011",
        }),
      );
    },
    { accountId: COMPANY, userId: USER_ID, role: state.role },
  );

  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const raw = request.postData();
    const body = raw ? (JSON.parse(raw) as Row) : null;
    const method = request.method();
    state.calls.push({ method, path, body });
    const planned = state.next.get(`${method} ${path}`);
    state.next.delete(`${method} ${path}`);
    const reply = planned ?? answer(method, path, body);
    if (reply === "cut") return route.abort("connectionreset");
    return route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
    });
  });

  function answer(method: string, path: string, body: Row | null): Exclude<Reply, "cut"> {
    if (method === "GET" && path === "/v1/me") {
      return {
        status: 200,
        body: {
          account_id: COMPANY,
          user_id: USER_ID,
          kind: "merchant",
          role: state.role,
          contract: "validated",
          phone_verified: true,
          email_verified: false,
          password_set: true,
          name: "Boutique Test",
          phone: "+21620000011",
          email: null,
          google: false,
          locale: "fr",
          notifications: NOTIFICATIONS,
          suspended: false,
        },
      };
    }
    if (path === "/v1/me/test-orders") return { status: 200, body: state.orders };
    // The webhooks have their own spec (merchant-webhooks-api).
    if (method === "GET" && path === "/v1/me/webhooks") return { status: 200, body: [] };
    if (path === "/v1/me/api-keys") {
      if (method === "GET") return { status: 200, body: state.keys };
      const made = key({
        ...body,
        id: uuid(703),
        last4: SECRET.slice(-4),
        created_at: "2026-12-24T09:00:00Z",
        last_used_at: null,
      });
      state.keys.unshift(made);
      return { status: 201, body: { key: made, secret: SECRET } };
    }
    const item = /^\/v1\/me\/api-keys\/(.+)$/.exec(path);
    const found = item && state.keys.find((row) => row.id === item[1]);
    if (method === "DELETE" && found) {
      found.revoked_at = "2026-12-24T10:00:00Z";
      return { status: 204 };
    }
    // Not faked by this spec: the contract fixture fails the test on this 501.
    return { status: 501 };
  }

  return {
    state,
    calls: (method: string, path: string) =>
      state.calls.filter((c) => c.method === method && c.path === path),
    plan: (name: string, reply: Reply) => state.next.set(name, reply),
  };
}

const main = (page: Page) => page.locator("main");
/** The page column: `main` also holds the space nav and its sign-out button. */
const content = (page: Page) => page.locator("main h1").locator("xpath=ancestor::div[2]");
const dialog = (page: Page) => page.locator("dialog[open]");
const row = (page: Page, name: string) => main(page).getByRole("row").filter({ hasText: name });
const secretField = (page: Page) => main(page).getByRole("textbox", { name: "Clé secrète" });

async function open(page: Page, locale = "fr") {
  await page.goto(`/${locale}/pro/api`);
  await expect(row(page, "Boutique en ligne")).toBeVisible();
}

async function createKey(page: Page, name: string) {
  await main(page).getByRole("button", { name: "Créer une clé" }).click();
  await main(page).getByRole("textbox", { name: "Nom", exact: true }).fill(name);
  await main(page).getByRole("button", { name: "Créer la clé" }).click();
}

/** Everywhere a key could be left behind in the browser. */
const leftovers = (page: Page) =>
  page.evaluate(() =>
    JSON.stringify([
      location.href,
      history.state,
      { ...localStorage },
      { ...sessionStorage },
      document.cookie,
    ]),
  );

test("PRO-07 P08: the keys come from the API, masked; a revoked one is dated, without action", async ({
  page,
}) => {
  await fakeApi(page);
  await open(page);
  await expect(row(page, "Boutique en ligne")).toContainText("fg_live_••••••3f9a");
  await expect(row(page, "Boutique en ligne")).toContainText("Réelle");
  await expect(row(page, "Ancien site")).toContainText("Révoquée le");
  await expect(row(page, "Ancien site")).toContainText("Jamais utilisée");
  await expect(row(page, "Ancien site").getByRole("button")).toHaveCount(0);
  await expect(row(page, "TEST-9QK2M4XA")).toContainText("Amel Ben Salah");
  await expect(row(page, "TEST-9QK2M4XA")).toContainText(/8,000\sTND/);
  await expect(main(page).getByText("quand elle quitte l'entreprise")).toBeVisible();
});

test("PRO-07: the key is shown once, copied, and left nowhere", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const logs: string[] = [];
  page.on("console", (message) => logs.push(message.text()));
  const api = await fakeApi(page);
  await open(page);
  await main(page).getByRole("button", { name: "Créer une clé" }).click();
  await main(page).getByRole("button", { name: "Créer la clé" }).click();
  await expect(main(page).getByRole("textbox", { name: "Nom", exact: true })).toBeFocused();
  await main(page).getByRole("textbox", { name: "Nom", exact: true }).fill("Nouveau site");
  await expect(main(page).getByRole("radio", { name: /Test/ })).toBeChecked();
  await main(page).getByRole("button", { name: "Créer la clé" }).click();

  await expect(secretField(page)).toHaveValue(SECRET);
  await expect(secretField(page)).toHaveAttribute("readonly", "");
  await expect(secretField(page)).toHaveAttribute("dir", "ltr");
  await expect(row(page, "Nouveau site")).toContainText("fg_test_••••••7e57");
  await expect(main(page).getByRole("button", { name: "Créer une clé" })).toHaveCount(0);
  expect(api.calls("POST", "/v1/me/api-keys").map((c) => c.body)).toEqual([
    { name: "Nouveau site", mode: "test" },
  ]);
  await main(page).getByRole("button", { name: "Copier" }).click();
  await expect(main(page).getByText("Clé copiée.")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(SECRET);
  expect(await leftovers(page)).not.toContain(SECRET);

  await main(page).getByRole("button", { name: "J'ai copié la clé" }).click();
  await expect(secretField(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  expect(await page.content()).not.toContain(SECRET);
  await page.reload();
  await expect(row(page, "Nouveau site")).toBeVisible();
  await expect(secretField(page)).toHaveCount(0);
  expect(await leftovers(page)).not.toContain(SECRET);
  expect(logs.join("\n")).not.toContain(SECRET);
});

test("PRO-07: following a link while the key is shown asks first", async ({ page }) => {
  await fakeApi(page);
  await open(page);
  await createKey(page, "Nouveau site");
  await expect(secretField(page)).toHaveValue(SECRET);

  const asked: string[] = [];
  page.once("dialog", (box) => {
    asked.push(box.message());
    void box.dismiss();
  });
  await main(page).getByRole("link", { name: "Documentation" }).click();
  expect(asked).toEqual(["Quitter cette page ? La clé ne sera plus jamais affichée."]);
  await expect(secretField(page)).toHaveValue(SECRET);
  await expect(page).toHaveURL(/\/pro\/api$/);

  page.once("dialog", (box) => void box.accept());
  await main(page).getByRole("link", { name: "Documentation" }).click();
  await expect(page).toHaveURL(/\/pro\/api\/documentation$/);
  await main(page).getByRole("link", { name: "Retour aux clés" }).click();
  await expect(row(page, "Nouveau site")).toBeVisible();
  await expect(secretField(page)).toHaveCount(0);
});

test("PRO-07: going back while the key is shown asks first; a refused language link saves nothing", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await open(page);
  await main(page).getByRole("link", { name: "Documentation" }).click();
  await main(page).getByRole("link", { name: "Retour aux clés" }).click();
  await createKey(page, "Nouveau site");
  await expect(secretField(page)).toHaveValue(SECRET);

  // the skip link stays on the page, there and back: no question (an unexpected one would be dismissed, and counted)
  const wrong: string[] = [];
  const unexpected = (box: Dialog) => {
    wrong.push(box.message());
    void box.dismiss();
  };
  page.on("dialog", unexpected);
  await page.locator('a[href="#main"]').focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#main$/);
  await page.evaluate(() => window.history.back());
  await expect(page).toHaveURL(/\/pro\/api$/);
  await expect(secretField(page)).toHaveValue(SECRET);
  expect(wrong).toEqual([]);
  page.off("dialog", unexpected);

  const asked: string[] = [];
  for (let i = 1; i <= 2; i += 1) {
    page.once("dialog", (box) => {
      asked.push(box.message());
      void box.dismiss();
    });
    await page.evaluate(() => window.history.back());
    await expect.poll(() => asked.length).toBe(i);
    await expect(secretField(page)).toHaveValue(SECRET);
    await expect(page).toHaveURL(/\/pro\/api$/);
  }

  page.once("dialog", (box) => void box.dismiss());
  await page.locator('a[hreflang="en"], a[lang="en"]').first().click();
  await expect(secretField(page)).toHaveValue(SECRET);

  page.once("dialog", (box) => void box.accept());
  await page.evaluate(() => window.history.back());
  await expect(page).toHaveURL(/\/pro\/api\/documentation$/);
  expect(api.calls("PATCH", "/v1/me")).toEqual([]);
});

test("PRO-07: revoke asks first, then the row is dated", async ({ page }) => {
  const api = await fakeApi(page);
  await open(page);
  const revoke = main(page).getByRole("button", { name: "Révoquer Boutique en ligne" });
  await revoke.click();
  await expect(dialog(page)).toContainText("Cette action est définitive.");
  await dialog(page).getByRole("button", { name: "Non, garder" }).click();
  expect(api.calls("DELETE", `/v1/me/api-keys/${uuid(701)}`)).toHaveLength(0);
  await revoke.click();
  await dialog(page).getByRole("button", { name: "Oui, révoquer" }).click();
  await expect(row(page, "Boutique en ligne")).toContainText("Révoquée le");
  await expect(main(page).getByText("Clé révoquée.")).toBeVisible();
  await expect(revoke).toHaveCount(0);
  expect(api.calls("DELETE", `/v1/me/api-keys/${uuid(701)}`)).toHaveLength(1);
});

test("PRO-07 EX13: a user reads the keys and has no write button", async ({ page }) => {
  await fakeApi(page, { role: "user" });
  await open(page);
  await expect(main(page).getByText("gérées par un administrateur")).toBeVisible();
  await expect(main(page).getByRole("button", { name: "Créer une clé" })).toHaveCount(0);
  await expect(main(page).getByRole("button", { name: /Révoquer/ })).toHaveCount(0);
});

test("PRO-07: ten keys at most is said in the form, which stays filled", async ({ page }) => {
  const api = await fakeApi(page);
  await open(page);
  api.plan("POST /v1/me/api-keys", {
    status: 422,
    body: apiError(422, [{ name: "name", reason: "tooManyKeys" }]),
  });
  await createKey(page, "Onzième");
  await expect(content(page).getByRole("alert")).toContainText("10 clés actives au maximum");
  await expect(main(page).getByRole("textbox", { name: "Nom", exact: true })).toHaveValue(
    "Onzième",
  );
  await expect(secretField(page)).toHaveCount(0);
});

test("SEC3 R104 PRO-07: a live key refused for the contract says so, and the form stays filled", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await open(page);
  api.plan("POST /v1/me/api-keys", {
    status: 422,
    body: apiError(422, [{ name: "mode", reason: "contractRequired" }]),
  });
  await createKey(page, "Boutique réelle");
  await expect(content(page).getByRole("alert")).toContainText("seules les clés");
  await expect(main(page).getByRole("textbox", { name: "Nom", exact: true })).toHaveValue(
    "Boutique réelle",
  );
  await expect(secretField(page)).toHaveCount(0);
});

test("PRO-07: a lost answer is explained, the list reloaded, nothing sent again", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await open(page);
  // The server made the key, the answer never arrived.
  api.state.keys.unshift(key({ id: uuid(704), name: "Perdue", last4: "dead" }));
  api.plan("POST /v1/me/api-keys", "cut");
  await createKey(page, "Perdue");
  await expect(main(page).getByText("la clé a peut-être été créée")).toBeVisible();
  await expect(row(page, "Perdue")).toBeVisible();
  await expect(secretField(page)).toHaveCount(0);
  expect(api.calls("POST", "/v1/me/api-keys")).toHaveLength(1);
});

test("PRO-07 EX13: a 403 says so and removes the write buttons", async ({ page }) => {
  const api = await fakeApi(page);
  await open(page);
  api.plan("POST /v1/me/api-keys", { status: 403, body: apiError(403) });
  api.state.role = "user";
  await createKey(page, "Refusée");
  await expect(content(page).getByRole("alert")).toContainText("Vous n'avez pas le droit");
  await expect(main(page).getByRole("button", { name: "Créer une clé" })).toHaveCount(0);
  await expect(main(page).getByRole("button", { name: /Révoquer/ })).toHaveCount(0);
});

test("P08: empty lists tell what to do", async ({ page }) => {
  await fakeApi(page, { keys: [], orders: [] });
  await page.goto("/fr/pro/api");
  await expect(main(page).getByText("Aucune clé pour le moment.")).toBeVisible();
  await expect(main(page).getByText("Créez une clé de test")).toBeVisible();
});

test("PRO-07: the documentation gives the site's own address and reaches the samples by keyboard", async ({
  page,
}) => {
  await fakeApi(page);
  await page.goto("/fr/pro/api/documentation");
  const sample = main(page).getByRole("region", { name: "Exemple de création" });
  await expect(sample).toContainText(`${new URL(page.url()).origin}/v1/partner/orders`);
  await expect(sample).toHaveAttribute("dir", "ltr");
  await sample.focus();
  await expect(sample).toBeFocused();
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`PRO-07 P08: keys and documentation ${locale.code} ${viewport.width}px, axe, no overflow`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await fakeApi(page);
      await open(page, locale.code);
      await checkPage(page, locale, `P08-API-api-${locale.code}-${viewport.width}`);
      // The form and the shown key too.
      const fr = locale.code === "fr";
      await main(page)
        .getByRole("button", { name: fr ? "Créer une clé" : "إنشاء مفتاح" })
        .click();
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe, form").toEqual([]);
      await main(page).locator("form input[autocomplete=off]").fill("Nouveau site");
      await main(page)
        .getByRole("button", { name: fr ? "Créer la clé" : "أنشئ المفتاح" })
        .click();
      await expect(main(page).locator("input[readonly]")).toHaveValue(SECRET);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe, shown key").toEqual([]);

      await page.goto(`/${locale.code}/pro/api/documentation`);
      await expect(main(page).locator("pre").first()).toBeVisible();
      await checkPage(page, locale, `P08-Docs-api-${locale.code}-${viewport.width}`);
    });
  }
}

test("PRO-07 P08: the page in English", async ({ page }) => {
  await fakeApi(page);
  await page.goto("/en/pro/api");
  await expect(row(page, "Boutique en ligne")).toContainText("Live");
  await checkPage(page, { code: "en", dir: "ltr" }, "P08-API-api-en-1440");
  await page.goto("/en/pro/api/documentation");
  await expect(main(page).locator("pre").first()).toBeVisible();
  await checkPage(page, { code: "en", dir: "ltr" }, "P08-Docs-api-en-1440");
});
