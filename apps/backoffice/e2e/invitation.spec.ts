import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, alertOf, checkPage, fakeApi, type Call } from "./helpers";

// ADM7 T60: the page behind the invitation link, against a fake /v1. Fake names only.

const TOKEN = "tok_0123456789abcdefghijklmnopqrstuv";
const setup = {
  name: "Omar L.",
  email: "omar@fastgo.example",
  role: "customer_service",
  expires_at: "2026-12-25T09:00:00Z",
  otpauth_uri: "otpauth://totp/FastGo:omar@fastgo.example?secret=JBSWY3DPEHPK3PXP&issuer=FastGo",
  secret: "JBSWY3DPEHPK3PXP",
};
type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | "abort";
const refused = (name: string, reason: string): Reply => ({
  status: 422,
  body: { error: { code: "RULE_REFUSED", fields: [{ name, reason }], trace_id: "tr" } },
});

async function open(page: Page, options: { open?: Reply; accept?: Reply[]; path?: string } = {}) {
  const accept = [...(options.accept ?? [])];
  const api = await fakeApi(page, {
    handlers: [
      ({ path }: Call) => {
        if (path === "/v1/staff/invitations/open")
          return options.open ?? { status: 200, body: setup };
        if (path === "/v1/staff/invitations/accept") return accept.shift() ?? { status: 204 };
        return undefined;
      },
    ],
  });
  await page.goto(options.path ?? `/fr/invitation#${TOKEN}`);
  return api;
}
const password = (page: Page) => page.getByLabel("Mot de passe", { exact: true });
const code = (page: Page) => page.getByRole("textbox", { name: "Code à 6 chiffres" });
const submit = (page: Page) => page.getByRole("button", { name: "Activer mon compte" });
async function fill(page: Page) {
  await password(page).fill("un long mot de passe");
  await page.getByLabel("Confirmez le mot de passe").fill("un long mot de passe");
  await code(page).fill("123456");
}
const accepts = (api: { calls: Call[] }) => api.calls.filter((c) => c.path.endsWith("/accept"));

test("T60: the invitation shows the person, a QR code and the key, and activates the account", async ({
  page,
}) => {
  const api = await open(page);
  await expect(page.getByText("Bonjour Omar L.")).toBeVisible();
  await expect(page.getByText("omar@fastgo.example")).toBeVisible();
  await expect(page.getByText("Service client")).toBeVisible();
  await expect(page.getByRole("img", { name: /^Code QR/ })).toBeVisible();
  await expect(page.getByText("JBSW Y3DP EHPK 3PXP")).toBeVisible();
  await expect(password(page)).toHaveAttribute("autocomplete", "new-password");
  await page.getByRole("button", { name: "Afficher le mot de passe" }).first().click();
  await expect(password(page)).toHaveAttribute("type", "text");
  await fill(page);
  await submit(page).dblclick();
  await expect(page.getByRole("heading", { name: "Compte activé" })).toBeVisible();
  await expect(page.getByText("un code ne sert qu'une fois")).toBeVisible();
  await expect(page.getByRole("link", { name: "Aller à la connexion" })).toHaveAttribute(
    "href",
    "/fr/connexion",
  );
  await expect(page).toHaveURL(/\/fr\/invitation$/);
  expect(accepts(api).map((c) => c.body)).toEqual([
    { token: TOKEN, password: "un long mot de passe", code: "123456" },
  ]);
  // The token never goes into a URL.
  expect(api.calls.filter((c) => (c.path + c.search).includes(TOKEN))).toEqual([]);
});

test("T60: without a token the link message shows and nothing is called", async ({ page }) => {
  const api = await open(page, { path: "/fr/invitation" });
  await expect(alertOf(page)).toContainText("Ce lien ne fonctionne plus.");
  expect(api.calls.filter((c) => c.path.startsWith("/v1/staff/invitations"))).toEqual([]);
});

test("T60: a dead link says the same at open and at accept", async ({ page }) => {
  await open(page, { open: { status: 404 } });
  await expect(alertOf(page)).toContainText("Si vous venez de terminer, connectez-vous.");
  const other = await page.context().newPage();
  await open(other, { accept: [{ status: 404 }] });
  await fill(other);
  await submit(other).click();
  await expect(alertOf(other)).toContainText("Si vous venez de terminer, connectez-vous.");
});

test("T60: a new link opened in the same tab is read, after a dead one and over a loaded form", async ({
  page,
}) => {
  const options: { open?: Reply } = { open: { status: 404 } };
  const api = await open(page, options);
  await expect(alertOf(page)).toContainText("Ce lien ne fonctionne plus.");
  const go = (token: string) => page.evaluate((hash) => (window.location.hash = hash), token);
  options.open = undefined;
  await go("tok_second_0123456789abcdef");
  await expect(page.getByText("Bonjour Omar L.")).toBeVisible();
  await password(page).fill("un long mot de passe");
  options.open = { status: 200, body: { ...setup, name: "Rim K." } };
  await go("tok_third_0123456789abcdefg");
  await expect(page.getByText("Bonjour Rim K.")).toBeVisible();
  await expect(password(page)).toHaveValue("");
  expect(api.calls.filter((c) => c.path.endsWith("/open"))).toHaveLength(3);
});

test("T60: the skip link keeps the form and what was typed", async ({ page }) => {
  const api = await open(page);
  await password(page).fill("un long mot de passe");
  const skip = page.getByRole("link", { name: "Aller au contenu" });
  await skip.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#main$/);
  await expect(password(page)).toHaveValue("un long mot de passe");
  expect(api.calls.filter((c) => c.path.endsWith("/open"))).toHaveLength(1);
});

test("T60: a retry after the skip link still opens the invitation", async ({ page }) => {
  const options: { open?: Reply } = { open: { status: 500 } };
  await open(page, options);
  const retry = page.getByRole("button", { name: "Réessayer" });
  await expect(retry).toBeVisible();
  await page.getByRole("link", { name: "Aller au contenu" }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#main$/);
  options.open = undefined;
  await retry.click();
  await expect(page.getByText("Bonjour Omar L.")).toBeVisible();
});

test("T60: a short password and a wrong code are said on their field", async ({ page }) => {
  await open(page, {
    accept: [refused("password", "passwordTooShort"), refused("code", "invalid")],
  });
  await fill(page);
  await submit(page).click();
  await expect(page.getByText("Ce mot de passe est trop court.")).toBeVisible();
  await submit(page).click();
  await expect(page.getByText("Ce code n'est pas accepté.")).toBeVisible();
  await expect(code(page)).toHaveValue("");
  await expect(password(page)).toHaveValue("un long mot de passe");
});

test("SEC4 T60 R101: an easy password is refused before any call, and when only the API sees it", async ({
  page,
}) => {
  const api = await open(page, { accept: [refused("password", "passwordTooEasy")] });
  await fill(page);
  const both = page.locator('input[autocomplete="new-password"]');
  for (const field of await both.all()) await field.fill("1234567890");
  await submit(page).click();
  const said = page.getByText("Ce mot de passe est trop facile à deviner.");
  await expect(said).toBeVisible();
  expect(accepts(api)).toHaveLength(0);
  for (const field of await both.all()) await field.fill("un long mot de passe");
  await submit(page).click();
  await expect.poll(() => accepts(api).length).toBe(1);
  await expect(said).toBeVisible();
});

test("T60: a cut keeps the password and the retry sends it; 429 says to wait", async ({ page }) => {
  const api = await open(page, {
    accept: ["abort", { status: 429, headers: { "Retry-After": "30" } }],
  });
  await fill(page);
  await submit(page).click();
  await expect(alertOf(page)).toContainText("Le service ne répond pas.");
  await expect(password(page)).toHaveValue("un long mot de passe");
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(alertOf(page)).toContainText("Réessayez dans 30 s.");
  expect(accepts(api)).toHaveLength(2);
});

for (const locale of LOCALES)
  for (const viewport of VIEWPORTS)
    test(`T60: the invitation page passes checkPage in ${locale.code} at ${viewport.width}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await open(page, { path: `/${locale.code}/invitation#${TOKEN}` });
      await expect(page.locator("main svg[role=img]")).toBeVisible();
      await checkPage(page, locale);
    });
