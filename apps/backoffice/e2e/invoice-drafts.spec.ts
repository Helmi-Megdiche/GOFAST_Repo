import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import { NOUR, RIM, RUNNING, YASMINE, draftApi, invoiceNumber } from "./invoice-drafts-fixtures";
import { onToday } from "./today";

// FIN-02 R601 R602 R603, T22, DR25 (A19 "Brouillons" and the draft), against a faked /v1 (invoice-drafts-fixtures.ts, typed on the contract).

type Role = Parameters<typeof me>[0] & string;
type Api = ReturnType<typeof draftApi>;
const signIn = async (page: Page, api: Api, role: Role = "accountant") => {
  await onToday(page);
  return fakeApi(page, { me: me(role), handlers: [api.handler] });
};

const issueAll = (page: Page) =>
  page.getByRole("button", { name: /^Émettre les factures mensuelles/ });
const posts = (fake: Awaited<ReturnType<typeof signIn>>) =>
  fake.calls.filter((c) => c.method === "POST" && c.path.endsWith("/issue"));
const idOf = (path: string) => path.split("/")[3]!;
const rows = (page: Page) => page.getByRole("row").filter({ has: page.getByRole("link") });

test("T22 FIN-02 R603: the accountant opens a merchant's month, checks lines and total, issues it, and lands on invoice FAC-...", async ({
  page,
}) => {
  const api = draftApi();
  const fake = await signIn(page, api);
  await page.goto("/fr/factures");
  await page.getByRole("button", { name: "Brouillons" }).click();
  await expect(page).toHaveURL(/vue=draft/);
  await expect(page.getByLabel("Numéro de facture")).toHaveCount(0);
  await expect(rows(page)).toHaveCount(4);
  await expect(rows(page).filter({ hasText: "Atelier Salma" })).toContainText("Mois en cours");
  await expect(rows(page).filter({ hasText: "Boutique Yasmine" })).toContainText("À émettre");
  await page.getByRole("link", { name: /Ouvrir le brouillon de Boutique Yasmine, / }).click();
  await expect(page.locator("main h1")).toHaveText("Boutique Yasmine");
  await expect(
    page.getByRole("navigation", { name: "Back-office" }).getByRole("link", { name: "Factures" }),
  ).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("row", { name: /Livraison Standard/ })).toContainText("938,000 TND");
  await expect(page.getByRole("row", { name: /Frais d'annulation/ })).toContainText("8,000 TND");
  const totals = page.locator("dl").filter({ hasText: "Total TTC" });
  await expect(totals).toContainText("946,000 TND");
  await expect(totals).toContainText("[TVA]");
  await expect(totals).toContainText("[TIMBRE]");
  await expect(totals).not.toContainText("Reste dû");
  await page.getByRole("button", { name: "Émettre la facture" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("946,000 TND");
  await expect(dialog).toContainText("on la corrige avec un avoir");
  await expect(dialog).toContainText("TVA et timbre non renseignés : [TVA], [TIMBRE].");
  await dialog.getByRole("button", { name: "Émettre", exact: true }).click();
  await expect(page.locator("main h1")).toHaveText(invoiceNumber(13));
  await expect(page).toHaveURL(new RegExp(`/factures/${api.state.invoices[0]!.id}$`));
  await expect(page.getByText("Mois facturé")).toBeVisible();
  await expect(page.getByText("Échéance")).toBeVisible();
  expect(posts(fake)).toHaveLength(1);
  expect(fake.unexpected).toEqual([]);
});

test("T22 FIN-02: issue all issues every draft whose month is over, consecutive numbers, leaves the current month", async ({
  page,
}) => {
  const api = draftApi({ pageSize: 2 });
  const fake = await signIn(page, api);
  await page.goto("/fr/factures?vue=draft");
  await expect(rows(page)).toHaveCount(2);
  await page.getByRole("button", { name: "Afficher plus" }).click();
  await expect(rows(page)).toHaveCount(4);
  await expect(issueAll(page)).toHaveText("Émettre les factures mensuelles (3)");
  await issueAll(page).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("listitem")).toHaveCount(3);
  await expect(dialog).not.toContainText("Atelier Salma");
  await expect(dialog).toContainText("1 014,000 TND");
  await expect(dialog).toContainText("[TVA], [TIMBRE]");
  await dialog.getByRole("button", { name: "Émettre", exact: true }).click();
  await expect(dialog).toContainText("Émises : 3");
  await expect(dialog).toContainText("Déjà émises : 0");
  await dialog.getByRole("button", { name: "Fermer" }).click();
  // The list and the count were read again.
  await expect(rows(page)).toHaveCount(1);
  await expect(issueAll(page)).toHaveText("Émettre les factures mensuelles (0)");
  await expect(issueAll(page)).toBeDisabled();
  expect(posts(fake).map((c) => idOf(c.path))).toEqual([YASMINE, NOUR, RIM]);
  expect(new Set(posts(fake).map((c) => c.headers["idempotency-key"])).size).toBe(3);
  await page.getByRole("button", { name: "Toutes" }).click();
  // Newest first, two per page: the three issued invoices follow each other (R603).
  const issued = (n: number) => page.getByRole("row").filter({ hasText: invoiceNumber(n) });
  await expect(issued(15)).toBeVisible();
  await page.getByRole("button", { name: "Afficher plus" }).click();
  for (const n of [13, 14, 15]) await expect(issued(n)).toBeVisible();
});

test("R202 FIN-02: a lost answer is retried with the same key, and a noContract refusal is shown while the others go through", async ({
  page,
}) => {
  const api = draftApi();
  const fake = await signIn(page, api);
  api.state.fault.set(YASMINE, "lost");
  api.state.fault.set(NOUR, "noContract");
  await page.goto("/fr/factures?vue=draft");
  await issueAll(page).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Émettre", exact: true }).click();
  await expect(dialog).toContainText("Émises : 1");
  await expect(dialog).toContainText("En échec : 2");
  await expect(dialog.getByRole("listitem").filter({ hasText: "Boutique Nour" })).toContainText(
    "Ce commerçant n'a jamais eu de contrat validé.",
  );
  await expect(dialog).toContainText("Le service ne répond pas.");
  await dialog.getByRole("button", { name: "Réessayer les échecs" }).click();
  await expect(dialog).toContainText("Émises : 3");
  await expect(dialog).not.toContainText("En échec");
  const keys = (id: string) =>
    posts(fake)
      .filter((c) => idOf(c.path) === id)
      .map((c) => c.headers["idempotency-key"]);
  expect(keys(YASMINE)).toHaveLength(2);
  expect(keys(YASMINE)[1]).toBe(keys(YASMINE)[0]);
  expect(keys(NOUR)).toHaveLength(2);
  expect(keys(NOUR)[1]).not.toBe(keys(NOUR)[0]);
  expect(keys(RIM)).toHaveLength(1);
  // The replayed answer made no second invoice.
  expect(api.state.invoices).toHaveLength(3);
});

test("FIN-02: Escape pressed twice while it runs does not lose the result", async ({ page }) => {
  const api = draftApi();
  await signIn(page, api);
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  await page.route("**/v1/invoice-drafts/*/issue", async (route) => {
    await held;
    await route.fallback();
  });
  await page.goto("/fr/factures?vue=draft");
  await issueAll(page).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Émettre", exact: true }).click();
  await expect(dialog).toContainText("Émission : 0 sur 3");
  for (let i = 0; i < 3; i += 1) await page.keyboard.press("Escape");
  await expect(dialog).toContainText("Émission");
  release();
  await expect(dialog).toContainText("Émises : 3");
  await dialog.getByRole("button", { name: "Fermer" }).click();
  await expect(dialog).toBeHidden();
});

test("FIN-02: the count cannot be read: the button stays, and the dialog shows the error", async ({
  page,
}) => {
  const api = draftApi();
  await onToday(page);
  await fakeApi(page, {
    me: me("accountant"),
    handlers: [
      (call) =>
        call.path === "/v1/invoice-drafts" && call.search.includes("limit=100")
          ? { status: 500, body: {} }
          : api.handler(call),
    ],
  });
  await page.goto("/fr/factures");
  await expect(issueAll(page)).toHaveText("Émettre les factures mensuelles");
  await issueAll(page).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
    "Impossible de charger la liste.",
  );
});

test("FIN-02: already issued is read again, an open month and an issued draft offer no button, unknown id, empty list", async ({
  page,
}) => {
  const api = draftApi();
  const fake = await signIn(page, api);
  await page.goto(`/fr/factures/brouillons/${YASMINE}`);
  await page.getByRole("button", { name: "Émettre la facture" }).click();
  // Someone else issues it while the dialog is open.
  const invoice = api.issue(api.state.drafts[0]!);
  await page.getByRole("dialog").getByRole("button", { name: "Émettre", exact: true }).click();
  await expect(page.locator("main").getByRole("alert")).toContainText(
    "Cette facture a déjà été émise.",
  );
  await expect(page.getByRole("button", { name: "Émettre la facture" })).toHaveCount(0);
  await page.getByRole("link", { name: "Voir la facture" }).click();
  await expect(page.locator("main h1")).toHaveText(invoice.number);

  await page.goto(`/fr/factures/brouillons/${RUNNING}`);
  await expect(page.getByText("une fois le mois terminé")).toBeVisible();
  await expect(page.getByText("Mois en cours")).toBeVisible();
  await expect(page.getByRole("button", { name: "Émettre la facture" })).toHaveCount(0);

  await page.goto("/fr/factures/brouillons/unknown");
  await expect(page.getByRole("heading", { name: "Brouillon introuvable" })).toBeVisible();
  await page.getByRole("link", { name: "Brouillons" }).click();
  await expect(page).toHaveURL(/\/factures\?vue=draft$/);

  for (const d of api.state.drafts) Object.assign(d, { status: "issued", invoice_id: invoice.id });
  await page.reload();
  await expect(page.getByText("Aucun brouillon à émettre.")).toBeVisible();
  expect(posts(fake)).toHaveLength(1);
});

test("FIN-02 R602: a draft that gained a line since it was read is not issued; the new amount is shown first", async ({
  page,
}) => {
  const api = draftApi();
  const fake = await signIn(page, api);
  await page.goto(`/fr/factures/brouillons/${YASMINE}`);
  await page.getByRole("button", { name: "Émettre la facture" }).click();
  api.grow(YASMINE, 500_000);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("946,000 TND");
  await dialog.getByRole("button", { name: "Émettre", exact: true }).click();
  await expect(page.locator("main").getByRole("alert")).toContainText("Le brouillon a changé");
  await expect(page.locator("dl").filter({ hasText: "Total TTC" })).toContainText("1 446,000 TND");
  expect(posts(fake)).toHaveLength(0);
  await page.getByRole("button", { name: "Émettre la facture" }).click();
  await expect(dialog).toContainText("1 446,000 TND");

  // The same from "issue all": the others go through (one on a retry), the changed one stays in the report and is not retried.
  await page.goto("/fr/factures");
  await issueAll(page).click();
  await expect(dialog.getByRole("listitem")).toHaveCount(3);
  api.grow(RIM, 1_000);
  api.state.fault.set(NOUR, "noContract");
  await dialog.getByRole("button", { name: "Émettre", exact: true }).click();
  await expect(dialog).toContainText("Émises : 1");
  await expect(dialog).toContainText("En échec : 2");
  await dialog.getByRole("button", { name: "Réessayer les échecs" }).click();
  await expect(dialog).toContainText("Émises : 2");
  await expect(dialog).toContainText("En échec : 1");
  await expect(dialog.getByRole("listitem")).toContainText("Maison Rim");
  await expect(dialog).toContainText("Le brouillon a changé");
  await expect(dialog.getByRole("button", { name: "Réessayer les échecs" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Fermer" })).toBeFocused();
  expect(posts(fake).map((c) => idOf(c.path))).not.toContain(RIM);
  await dialog.getByRole("button", { name: "Fermer" }).click();
  await expect(issueAll(page)).toHaveText("Émettre les factures mensuelles (1)");
  await issueAll(page).click();
  await expect(dialog.getByRole("listitem")).toContainText("56,500 TND");
});

test("DR25: the other readers see the drafts without any button, and no one else gets in", async ({
  browser,
}) => {
  const roles = [
    ["management", true],
    ["operations", true],
    ["customer_service", true],
    ["admin", true],
    ["agent", false],
    ["logistics", false],
    ["cashier", false],
  ] as const;
  for (const [role, reads] of roles) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const fake = await signIn(page, draftApi(), role);
    await page.goto("/fr/factures?vue=draft");
    await expect(page.locator("main h1")).toHaveText(reads ? "Factures" : "Accès refusé");
    if (reads) await expect(rows(page)).toHaveCount(4);
    await expect(issueAll(page)).toHaveCount(0);
    await page.goto(`/fr/factures/brouillons/${YASMINE}`);
    await expect(page.locator("main h1")).toHaveText(reads ? "Boutique Yasmine" : "Accès refusé");
    if (reads) await expect(page.getByRole("row", { name: /Livraison Standard/ })).toBeVisible();
    await expect(page.getByRole("button", { name: "Émettre la facture" })).toHaveCount(0);
    expect(posts(fake)).toEqual([]);
    if (!reads)
      expect(fake.calls.filter((c) => c.path.startsWith("/v1/invoice-drafts"))).toEqual([]);
    expect(fake.unexpected).toEqual([]);
    await context.close();
  }
});

for (const [screen, path] of [
  ["drafts", "/factures?vue=draft"],
  ["draft", `/factures/brouillons/${YASMINE}`],
] as const) {
  for (const locale of LOCALES) {
    for (const viewport of VIEWPORTS) {
      test(`DR25 FIN-02 ${screen} in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        await signIn(page, draftApi());
        await page.goto(`/${locale.code}${path}`);
        await expect(page.locator("main").getByText("Boutique Yasmine").first()).toBeVisible();
        await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
        await checkPage(page, locale);
      });
    }
  }
}

for (const [locale, issue] of [
  [LOCALES[1], /^إصدار الفواتير الشهرية/],
  [LOCALES[2], /^Issue the monthly invoices/],
] as const) {
  test(`FIN-02 the issue dialog in ${locale.code} at 360 px: no horizontal scroll, axe`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await signIn(page, draftApi());
    await page.goto(`/${locale.code}/factures?vue=draft`);
    await page.getByRole("button", { name: issue }).click();
    await expect(page.getByRole("dialog").getByRole("listitem")).toHaveCount(3);
    await checkPage(page, locale);
    const shots = process.env.SHOTS_DIR ?? "test-results/shots";
    await page.screenshot({ path: `${shots}/A19-issue-dialog-${locale.code}-360.png` });
  });
}

test("FIN-02 screenshots of the drafts and a draft at 1440 px in fr and ar and 360 px in ar", async ({
  page,
}) => {
  await signIn(page, draftApi());
  const shots = process.env.SHOTS_DIR ?? "test-results/shots";
  for (const [code, viewport, suffix] of [
    ["fr", VIEWPORTS[0], "fr"],
    ["ar", VIEWPORTS[0], "ar"],
    ["ar", VIEWPORTS[1], "ar-360"],
  ] as const) {
    await page.setViewportSize(viewport);
    for (const [name, path] of [
      ["A19-drafts", "/factures?vue=draft"],
      ["A19-draft", `/factures/brouillons/${YASMINE}`],
    ] as const) {
      await page.goto(`/${code}${path}`);
      await expect(page.locator("main").getByText("Boutique Yasmine").first()).toBeVisible();
      await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
      await page.screenshot({ path: `${shots}/${name}-${suffix}.png`, fullPage: true });
    }
  }
});
