import { type Page, type Route } from "@playwright/test";
import { expect, test } from "./contract";
import { NOTIFICATIONS, apiError, uuid } from "./contract-fixtures";
import { LOCALES, VIEWPORTS, axe, checkPage, noOverflow } from "./helpers";

/**
 * PRO-07 (P08, EX13): the webhooks of the API page on the API adapter. Every /v1 call is answered
 * here with page.route: no API runs. Fake names, addresses and secrets.
 */

type Row = Record<string, unknown>;
type Call = { method: string; path: string; body: Row | null };
type Reply = { status: number; body?: unknown } | "cut";

const COMPANY = uuid(1);
const USER_ID = uuid(11);
const SECRET = `whsec_${"AbCd1234+/".repeat(4)}xyz=`;
const KEY_SECRET = `fg_test_${"0123456789abcdef".repeat(4)}`;
const SHOP = "https://boutique.example/gofast";
const STOCK = "https://stock.boutique.example/api/notifications/gofast/commandes/statuts";
const TRIAL = "https://essai.boutique.example/gofast";

const webhook = (over: Row = {}): Row => ({
  id: uuid(901),
  mode: "live",
  url: SHOP,
  events: ["order.status_changed", "order.weight_price_changed"],
  created_at: "2026-10-12T09:00:00Z",
  last_delivery: { at: "2026-11-03T16:20:00Z", ok: true, status: 200 },
  ...over,
});
const LIST = () => [
  webhook(),
  webhook({
    id: uuid(902),
    url: STOCK,
    last_delivery: { at: "2026-11-02T11:45:00Z", ok: false, status: 500 },
  }),
  webhook({ id: uuid(903), mode: "test", url: TRIAL, last_delivery: null }),
];

async function fakeApi(page: Page, opts: { role?: "admin" | "user"; webhooks?: Row[] } = {}) {
  const state = {
    role: opts.role ?? "admin",
    webhooks: opts.webhooks ?? LIST(),
    keys: [] as Row[],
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
    if (method === "GET" && path === "/v1/me/test-orders") return { status: 200, body: [] };
    if (path === "/v1/me/api-keys") {
      if (method === "GET") return { status: 200, body: state.keys };
      const made = {
        id: uuid(703),
        ...body,
        last4: KEY_SECRET.slice(-4),
        created_at: "2026-12-24T09:00:00Z",
        last_used_at: null,
        revoked_at: null,
      };
      state.keys.unshift(made);
      return { status: 201, body: { key: made, secret: KEY_SECRET } };
    }
    if (path === "/v1/me/webhooks") {
      if (method === "GET") return { status: 200, body: state.webhooks };
      const made = webhook({ ...body, id: uuid(904), last_delivery: null });
      state.webhooks.unshift(made);
      return { status: 201, body: { webhook: made, secret: SECRET } };
    }
    const item = /^\/v1\/me\/webhooks\/(.+)$/.exec(path);
    if (method === "DELETE" && item) {
      state.webhooks = state.webhooks.filter((row) => row.id !== item[1]);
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
const card = (page: Page) => main(page).locator('section[aria-labelledby="webhooks-heading"]');
const row = (page: Page, url: string) => card(page).getByRole("row").filter({ hasText: url });
const address = (page: Page) => main(page).getByRole("textbox", { name: "Adresse", exact: true });
const secretField = (page: Page) =>
  main(page).getByRole("textbox", { name: "Secret de signature" });
const addButton = (page: Page) => main(page).getByRole("button", { name: "Ajouter un webhook" });
const submit = (page: Page) => main(page).getByRole("button", { name: "Ajouter le webhook" });

async function open(page: Page) {
  await page.goto("/fr/pro/api");
  await expect(row(page, SHOP)).toBeVisible();
}

async function add(page: Page, url: string) {
  await addButton(page).click();
  await address(page).fill(url);
  await submit(page).click();
}

/** Everywhere a secret could be left behind in the browser. */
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

test("PRO-07 EX13: the list says where, which mode, what and how the last send went", async ({
  page,
}) => {
  await fakeApi(page);
  await open(page);
  await expect(row(page, SHOP)).toContainText("Réelle");
  await expect(row(page, SHOP)).toContainText("Changement de statut d'une commande");
  await expect(row(page, SHOP)).toContainText("order.status_changed");
  await expect(row(page, SHOP)).toContainText("Changement de prix après la pesée");
  await expect(row(page, SHOP)).toContainText("order.weight_price_changed");
  await expect(row(page, SHOP)).toContainText("Reçu (200)");
  await expect(row(page, STOCK)).toContainText("Échec (500)");
  await expect(row(page, TRIAL)).toContainText("Test");
  await expect(row(page, TRIAL)).toContainText("Aucun envoi");
});

test("PRO-07 EX13: a send without an answer is said in words", async ({ page }) => {
  await fakeApi(page, {
    webhooks: [webhook({ last_delivery: { at: "2026-11-03T16:20:00Z", ok: false, status: null } })],
  });
  await open(page);
  await expect(row(page, SHOP)).toContainText("Pas de réponse");
});

test("PRO-07 EX13: the secret is shown once, copied, and left nowhere", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const logs: string[] = [];
  page.on("console", (message) => logs.push(message.text()));
  const api = await fakeApi(page);
  await open(page);
  await addButton(page).click();
  await expect(address(page)).toBeFocused();
  await expect(address(page)).toHaveAttribute("dir", "ltr");
  await expect(address(page)).toHaveAttribute("type", "url");
  await expect(main(page).getByRole("radio", { name: /Test/ })).toBeChecked();
  // One form at a time: the key's button is gone while this one is open.
  await expect(main(page).getByRole("button", { name: "Créer une clé" })).toHaveCount(0);
  await address(page).fill("  https://nouveau.example/gofast ");
  await submit(page).click();

  await expect(secretField(page)).toHaveValue(SECRET);
  await expect(secretField(page)).toHaveAttribute("readonly", "");
  await expect(secretField(page)).toHaveAttribute("dir", "ltr");
  await expect(row(page, "https://nouveau.example/gofast")).toContainText("Aucun envoi");
  // One secret at a time: nothing else can be made while it is shown.
  await expect(addButton(page)).toHaveCount(0);
  await expect(main(page).getByRole("button", { name: "Créer une clé" })).toHaveCount(0);
  expect(api.calls("POST", "/v1/me/webhooks").map((c) => c.body)).toEqual([
    { url: "https://nouveau.example/gofast", mode: "test" },
  ]);
  await main(page).getByRole("button", { name: "Copier" }).click();
  await expect(main(page).getByText("Secret copié.")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(SECRET);
  expect(await leftovers(page)).not.toContain(SECRET);

  page.once("dialog", (box) => {
    expect(box.message()).toBe("Quitter cette page ? Le secret ne sera plus jamais affiché.");
    void box.dismiss();
  });
  await main(page).getByRole("link", { name: "Documentation" }).click();
  await expect(secretField(page)).toHaveValue(SECRET);

  await main(page).getByRole("button", { name: "J'ai copié le secret" }).click();
  await expect(secretField(page)).toHaveCount(0);
  await expect(main(page).getByRole("heading", { name: "Webhooks" })).toBeFocused();
  expect(await page.content()).not.toContain(SECRET);
  await page.reload();
  await expect(row(page, "https://nouveau.example/gofast")).toBeVisible();
  await expect(secretField(page)).toHaveCount(0);
  expect(await leftovers(page)).not.toContain(SECRET);
  expect(logs.join("\n")).not.toContain(SECRET);
});

test("PRO-07 EX13: a shown API key keeps the webhook form closed", async ({ page }) => {
  await fakeApi(page);
  await open(page);
  await main(page).getByRole("button", { name: "Créer une clé" }).click();
  await expect(addButton(page)).toHaveCount(0);
  await main(page).getByRole("textbox", { name: "Nom", exact: true }).fill("Nouveau site");
  await main(page).getByRole("button", { name: "Créer la clé" }).click();
  await expect(main(page).getByRole("textbox", { name: "Clé secrète" })).toHaveValue(KEY_SECRET);
  await expect(addButton(page)).toHaveCount(0);
  await main(page).getByRole("button", { name: "J'ai copié la clé" }).click();
  await expect(addButton(page)).toBeVisible();
});

test("PRO-07 EX13: delete asks first; deleting takes the row and its shown secret", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await open(page);
  const remove = main(page).getByRole("button", { name: `Supprimer ${SHOP}`, exact: true });
  const dialog = page.locator("dialog[open]");
  await remove.click();
  await expect(dialog).toContainText("Cette action est définitive.");
  await expect(dialog).toContainText(SHOP);
  await dialog.getByRole("button", { name: "Non, garder" }).click();
  expect(api.calls("DELETE", `/v1/me/webhooks/${uuid(901)}`)).toHaveLength(0);
  await remove.click();
  await dialog.getByRole("button", { name: "Oui, supprimer" }).click();
  await expect(main(page).getByText("Webhook supprimé.")).toBeVisible();
  await expect(row(page, SHOP)).toHaveCount(0);
  expect(api.calls("DELETE", `/v1/me/webhooks/${uuid(901)}`)).toHaveLength(1);

  await add(page, "https://nouveau.example/gofast");
  await expect(secretField(page)).toHaveValue(SECRET);
  await main(page)
    .getByRole("button", { name: "Supprimer https://nouveau.example/gofast" })
    .click();
  await dialog.getByRole("button", { name: "Oui, supprimer" }).click();
  await expect(secretField(page)).toHaveCount(0);
});

test("PRO-07 EX13: a webhook already gone, and a deletion that is not confirmed", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await open(page);
  const confirm = async () => {
    await main(page)
      .getByRole("button", { name: `Supprimer ${SHOP}`, exact: true })
      .click();
    await page.locator("dialog[open]").getByRole("button", { name: "Oui, supprimer" }).click();
  };
  api.plan(`DELETE /v1/me/webhooks/${uuid(901)}`, "cut");
  await confirm();
  await expect(content(page).getByRole("alert")).toContainText("n'a pas été confirmée");
  api.plan(`DELETE /v1/me/webhooks/${uuid(901)}`, { status: 404, body: apiError(404) });
  await confirm();
  await expect(main(page).getByText("Ce webhook n'existe plus.")).toBeVisible();
});

test("PRO-07 EX13: the form asks for an https address before anything is sent", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await open(page);
  await addButton(page).click();
  await submit(page).click();
  await expect(main(page).getByText("Indiquez l'adresse.")).toBeVisible();
  await expect(address(page)).toBeFocused();
  await address(page).fill("http://boutique.example");
  await submit(page).click();
  await expect(main(page).getByText("L'adresse doit commencer par https://.")).toBeVisible();
  await expect(address(page)).toHaveAttribute("maxlength", "500");
  expect(api.calls("POST", "/v1/me/webhooks")).toHaveLength(0);
});

const refused = (reason: string) => ({
  status: 422,
  body: apiError(422, [{ name: "url", reason }]),
});
const REFUSALS = [
  [
    "urlNotAllowed",
    refused("urlNotAllowed"),
    "Donnez une adresse publique en https, avec un nom de domaine et sans numéro de port",
  ],
  ["alreadyExists", refused("alreadyExists"), "déjà dans la liste pour ce mode"],
  ["tooManyWebhooks", refused("tooManyWebhooks"), "5 webhooks au maximum."],
  [
    "400",
    { status: 400, body: apiError(400, [{ name: "url", reason: "invalid" }]) },
    "Cette adresse n'est pas valide.",
  ],
  ["503", { status: 503, body: apiError(503) }, "Réessayez plus tard."],
] as const;

for (const [name, reply, text] of REFUSALS) {
  test(`PRO-07 EX13: the refusal ${name} is said and the form stays filled`, async ({ page }) => {
    const api = await fakeApi(page);
    await open(page);
    api.plan("POST /v1/me/webhooks", reply);
    await add(page, "https://refusee.example/gofast");
    await expect(main(page).getByRole("form", { name: "Nouveau webhook" })).toContainText(text);
    await expect(address(page)).toHaveValue("https://refusee.example/gofast");
    await expect(submit(page)).toBeEnabled();
    await expect(secretField(page)).toHaveCount(0);
    expect(api.calls("POST", "/v1/me/webhooks")).toHaveLength(1);
  });
}

test("PRO-07 EX13: a lost answer is explained, the list reloaded, nothing sent again", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await open(page);
  // The server added it, the answer never arrived.
  api.state.webhooks.unshift(webhook({ id: uuid(905), url: "https://perdue.example/gofast" }));
  api.plan("POST /v1/me/webhooks", "cut");
  await add(page, "https://perdue.example/gofast");
  await expect(main(page).getByText("le webhook a peut-être été ajouté")).toBeVisible();
  await expect(row(page, "https://perdue.example/gofast")).toBeVisible();
  await expect(secretField(page)).toHaveCount(0);
  expect(api.calls("POST", "/v1/me/webhooks")).toHaveLength(1);
});

test("PRO-07 EX13: a user reads the webhooks and has no write button", async ({ page }) => {
  await fakeApi(page, { role: "user" });
  await open(page);
  await expect(card(page)).toContainText("gérés par un administrateur");
  await expect(addButton(page)).toHaveCount(0);
  await expect(card(page).getByRole("button", { name: /Supprimer/ })).toHaveCount(0);
});

test("PRO-07 EX13: an IP or localhost is refused in the form, nothing is sent", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await open(page);
  for (const url of ["https://127.0.0.1/x", "https://localhost/x"]) {
    await add(page, url);
    await expect(main(page).getByText("Cette adresse n'est pas acceptée.")).toBeVisible();
    await expect(address(page)).toHaveValue(url);
    await main(page).getByRole("button", { name: "Annuler" }).click();
  }
  expect(api.calls("POST", "/v1/me/webhooks")).toHaveLength(0);
});

test("PRO-07 EX13: a 403 says so and removes the write buttons", async ({ page }) => {
  const api = await fakeApi(page);
  await open(page);
  api.plan("POST /v1/me/webhooks", { status: 403, body: apiError(403) });
  api.state.role = "user";
  await add(page, "https://refusee.example/gofast");
  await expect(content(page).getByRole("alert")).toContainText("Vous n'avez pas le droit");
  await expect(addButton(page)).toHaveCount(0);
  await expect(card(page).getByRole("button", { name: /Supprimer/ })).toHaveCount(0);
});

test("PRO-07 EX13: an empty list, and a list that fails to load", async ({ page }) => {
  const api = await fakeApi(page, { webhooks: [] });
  api.plan("GET /v1/me/webhooks", { status: 500, body: apiError(500) });
  await page.goto("/fr/pro/api");
  await expect(card(page)).toContainText("Impossible de charger vos webhooks.");
  await expect(addButton(page)).toHaveCount(0);
  await card(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(card(page)).toContainText("Aucun webhook pour le moment.");
});

test("PRO-07 EX13: the documentation gives the headers, both checks and the key routes", async ({
  page,
}) => {
  await fakeApi(page);
  await page.goto("/fr/pro/api/documentation");
  const region = (name: string) => main(page).getByRole("region", { name });
  for (const header of ["webhook-id", "webhook-timestamp", "webhook-signature"]) {
    await expect(region("Exemple de message reçu")).toContainText(header);
  }
  await expect(region("Vérification en Node.js")).toContainText("timingSafeEqual");
  await expect(region("Vérification en PHP")).toContainText("hash_equals");
  await expect(region("Exemples de gestion des webhooks")).toContainText(
    `${new URL(page.url()).origin}/v1/partner/webhooks`,
  );
  await expect(main(page)).toContainText("DELETE /v1/partner/webhooks/{id}");
  for (const text of [
    "Enregistrez d'abord le message, répondez, puis faites les travaux longs.",
    "publique, avec un nom de domaine, en https:// et sans numéro de port",
    "« Pas de réponse » dans la liste peut vouloir dire",
    "aucune réponse en 7 secondes, un nom introuvable, un certificat non valide",
    "une adresse qui mène à un réseau privé",
    "Les délais sont des minimums",
    "essayés un par un, jusqu'à ce que l'un soit reçu",
  ]) {
    await expect(main(page)).toContainText(text);
  }
  const standard = main(page).getByRole("link", { name: "Standard Webhooks" });
  await expect(standard).toHaveAttribute("href", "https://www.standardwebhooks.com");
  await expect(standard).toHaveAttribute("target", "_blank");
  await expect(standard).toHaveAttribute("rel", "noreferrer");
});

const WORDS = {
  fr: { add: "Ajouter un webhook", submit: "Ajouter le webhook" },
  ar: { add: "إضافة webhook", submit: "أضف الـ webhook" },
  en: { add: "Add a webhook", submit: "Add the webhook" },
} as const;
const ALL = [...LOCALES, { code: "en", dir: "ltr" } as const];

for (const locale of ALL) {
  for (const viewport of VIEWPORTS) {
    test(`PRO-07 EX13: webhooks ${locale.code} ${viewport.width}px, axe, no overflow`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await fakeApi(page);
      await page.goto(`/${locale.code}/pro/api`);
      await expect(row(page, STOCK)).toBeVisible();
      await checkPage(page, locale, `P08-webhooks-${locale.code}-${viewport.width}`);
      const words = WORDS[locale.code];
      await main(page).getByRole("button", { name: words.add }).click();
      await main(page).getByRole("button", { name: words.submit }).click();
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe, form with an error").toEqual([]);
      await main(page).locator('input[type="url"]').fill(STOCK);
      await main(page).getByRole("button", { name: words.submit }).click();
      await expect(main(page).locator("input[readonly]")).toHaveValue(SECRET);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe, shown secret").toEqual([]);

      await page.goto(`/${locale.code}/pro/api/documentation`);
      await expect(main(page).locator("pre").first()).toBeVisible();
      await checkPage(page, locale, `P08-webhooks-docs-${locale.code}-${viewport.width}`);
    });
  }
}
