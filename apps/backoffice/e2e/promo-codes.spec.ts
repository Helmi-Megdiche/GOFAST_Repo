import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import { merchantApi } from "./merchant-fixtures";
import { pricingApi, promoCode, promoCodes } from "./pricing-fixtures";
import { onToday } from "./today";

// CMD-10 R204 (XA2, A25 "Codes promo"), against a stateful fake /v1.

type Role = Parameters<typeof me>[0] & string;

async function signIn(page: Page, api: ReturnType<typeof pricingApi>, role: Role) {
  api.state.actor = `acc-${role}`;
  await onToday(page);
  return fakeApi(page, { me: me(role), handlers: [api.handler, merchantApi().handler] });
}
const row = (page: Page, code: string) => page.locator("main tr", { hasText: code });
const posts = (fake: Awaited<ReturnType<typeof signIn>>) =>
  fake.calls.filter((c) => c.method === "POST");
const open = (page: Page, locale = "fr") => page.goto(`/${locale}/contrats?onglet=promos`);

/** Two days far enough ahead for the fake clock of the machine. */
const FIRST = "2099-01-01";
const LAST = "2099-01-31";

test("CMD-10 operations reads the list and prepares a code; the form shows the most it can cost", async ({
  page,
}) => {
  const api = pricingApi({ promos: promoCodes() });
  const fake = await signIn(page, api, "operations");
  await open(page);
  await expect(page.getByRole("tab", { name: "Codes promo" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(row(page, "BIENVENUE")).toContainText("20 %, 5,000 TND maximum");
  await expect(row(page, "BIENVENUE")).toContainText("12 / 100");
  await expect(row(page, "BIENVENUE")).toContainText("1 par client");
  await expect(row(page, "BIENVENUE")).toContainText(/Remise accordée : 42,500\sTND/);
  await expect(row(page, "BIENVENUE")).toContainText("Actif");
  await expect(row(page, "BIENVENUE")).toContainText("Préparé par Sami T.");
  await expect(row(page, "BIENVENUE")).toContainText("Validé par Leila M.");
  await expect(row(page, "PRINTEMPS")).toContainText("3,000 TND");
  await expect(row(page, "PRINTEMPS")).toContainText("Brouillon");
  await expect(row(page, "PRINTEMPS")).toContainText("Pas encore validé");
  await expect(row(page, "ETE-2026")).toContainText("Arrêté");
  await expect(page.getByRole("button", { name: /^Valider le code/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Arrêter le code ETE-2026" })).toHaveCount(0);

  await page.getByRole("button", { name: "Nouveau code" }).click();
  const dialog = page.getByRole("dialog", { name: "Nouveau code" });
  await expect(dialog).toContainText("transport seulement");
  await expect(dialog).toContainText(
    "Les sociétés avec un contrat ne peuvent pas utiliser de code.",
  );
  const field = (name: string) => dialog.getByRole("textbox", { name, exact: true });
  await dialog.getByRole("button", { name: "Préparer le code" }).click();
  await expect(field("Code")).toBeFocused();
  await expect(dialog).toContainText("Saisissez un nombre entier de 1 à 100.");
  expect(posts(fake)).toHaveLength(0);

  await field("Code").fill("hiver 10");
  await field("Pourcentage (%)").fill("10");
  await field("Remise maximale par commande (TND)").fill("4,500");
  await dialog.getByLabel("Premier jour").fill(FIRST);
  await dialog.getByLabel("Dernier jour (inclus)").fill(LAST);
  await field("Utilisations au total").fill("200");
  await expect(field("Utilisations par client")).toHaveValue("1");
  await expect(dialog.getByRole("status")).toHaveText(/Coût maximal du code : 900,000\sTND/);
  await dialog.getByRole("button", { name: "Préparer le code" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Code préparé. Il reste à le valider.")).toBeVisible();
  await expect(row(page, "HIVER10")).toContainText("Brouillon");
  expect(posts(fake).map((c) => c.body)).toEqual([
    {
      code: "HIVER10",
      kind: "percent",
      percent: 10,
      max_discount_millimes: 4500,
      starts_on: FIRST,
      ends_on: LAST,
      max_uses: 200,
      max_uses_per_customer: 1,
    },
  ]);
  expect(posts(fake)[0]!.headers["idempotency-key"]).toBeTruthy();
  expect(fake.unexpected).toEqual([]);
});

test("CMD-10 codeTaken and a past date from the server land on their field", async ({ page }) => {
  const api = pricingApi({ promos: promoCodes() });
  const fake = await signIn(page, api, "admin");
  await open(page);
  await page.getByRole("button", { name: "Nouveau code" }).click();
  const dialog = page.getByRole("dialog", { name: "Nouveau code" });
  const field = (name: string) => dialog.getByRole("textbox", { name, exact: true });
  await field("Code").fill("bienvenue");
  await dialog.getByRole("radio", { name: "Montant fixe" }).check();
  await field("Montant de la remise (TND)").fill("3");
  await dialog.getByLabel("Premier jour").fill(FIRST);
  await dialog.getByLabel("Dernier jour (inclus)").fill(LAST);
  await field("Utilisations au total").fill("50");
  await dialog.getByRole("button", { name: "Préparer le code" }).click();
  await expect(field("Code")).toHaveAccessibleDescription(
    /Ce code est déjà utilisé par un autre code promo\./,
  );
  await expect(field("Code")).toBeFocused();
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  api.state.pastDate = true;
  await field("Code").fill("HIVER");
  await dialog.getByRole("button", { name: "Préparer le code" }).click();
  await expect(dialog.getByLabel("Premier jour")).toHaveAccessibleDescription(
    "Cette date est passée.",
  );
  await checkPage(page, LOCALES[0]);
  expect(fake.unexpected).toEqual([]);
});

test("CMD-10 management approves, not its own code, and stops", async ({ page }) => {
  const api = pricingApi({
    promos: [
      ...promoCodes(),
      promoCode({ code: "MIEN", state: "draft", created_by: "acc-management" }),
    ],
  });
  const fake = await signIn(page, api, "management");
  await open(page);
  await expect(page.getByRole("button", { name: "Nouveau code" })).toHaveCount(0);
  await expect(row(page, "MIEN")).toContainText("Votre code : une autre personne le valide.");
  await expect(page.getByRole("button", { name: "Valider le code MIEN" })).toHaveCount(0);

  await page.getByRole("button", { name: "Valider le code PRINTEMPS" }).click();
  const approve = page.getByRole("dialog", { name: "Valider le code PRINTEMPS" });
  await expect(approve).toContainText("3,000 TND");
  await expect(approve).toContainText("Utilisations au total");
  await expect(approve).toContainText("150,000 TND");
  await approve.getByRole("button", { name: "Valider le code" }).click();
  await expect(approve).toBeHidden();
  await expect(page.getByText("Code validé.")).toBeVisible();
  await expect(row(page, "PRINTEMPS")).toContainText("Programmé");

  await page.getByRole("button", { name: "Arrêter le code BIENVENUE" }).click();
  const stop = page.getByRole("dialog", { name: "Arrêter le code BIENVENUE" });
  await expect(stop).toContainText("C'est définitif");
  await expect(stop).toContainText("gardent leur remise");
  await expect(stop.getByRole("button", { name: "Arrêter le code" })).toHaveClass(/border-danger/);
  await stop.getByRole("button", { name: "Arrêter le code" }).click();
  await expect(stop).toBeHidden();
  await expect(page.getByText("Code arrêté.")).toBeVisible();
  await expect(row(page, "BIENVENUE")).toContainText("Arrêté");
  expect(posts(fake).map((c) => c.path)).toEqual([
    `/v1/promo-codes/${promoCodes()[1]!.id}/approve`,
    `/v1/promo-codes/${promoCodes()[0]!.id}/stop`,
  ]);
  expect(fake.unexpected).toEqual([]);
});

test("CMD-10 CC4 a server SAME_ACTOR is said in the dialog", async ({ page }) => {
  const api = pricingApi({ promos: promoCodes() });
  api.state.forceSameActor = true;
  const fake = await signIn(page, api, "management");
  await open(page);
  await page.getByRole("button", { name: "Valider le code PRINTEMPS" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Valider le code" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "Vous avez préparé ce code : une autre personne doit le valider.",
  );
  expect(fake.unexpected).toEqual([]);
});

test("CMD-10 the accountant reads and may do nothing; the list loads more by cursor", async ({
  page,
}) => {
  const api = pricingApi({ promos: promoCodes(), pageSize: 2 });
  const fake = await signIn(page, api, "accountant");
  await open(page);
  await expect(row(page, "BIENVENUE")).toBeVisible();
  await expect(row(page, "ETE-2026")).toHaveCount(0);
  await page.getByRole("button", { name: "Afficher plus" }).click();
  await expect(row(page, "ETE-2026")).toBeVisible();
  for (const name of [/^Valider/, /^Arrêter/, /Nouveau code/])
    await expect(page.getByRole("button", { name })).toHaveCount(0);
  expect(fake.calls.filter((c) => c.path === "/v1/promo-codes").map((c) => c.search)).toContain(
    "?cursor=2",
  );
  expect(fake.unexpected).toEqual([]);
});

test("CMD-10 empty, failed then retried, and forbidden", async ({ page }) => {
  const api = pricingApi({ promos: [] });
  api.state.promoStatus = 503;
  await signIn(page, api, "operations");
  await open(page);
  await expect(page.getByText("Impossible de charger les codes promo.")).toBeVisible();
  api.state.promoStatus = 200;
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByText("Aucun code promo.")).toBeVisible();
  api.state.promoStatus = 403;
  await page.reload();
  await expect(page.getByRole("tablist")).toHaveCount(0);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`CMD-10 A25 codes promo in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = pricingApi({ promos: promoCodes() });
      const fake = await signIn(page, api, "operations");
      await open(page, locale.code);
      await expect(row(page, "BIENVENUE")).toBeVisible();
      await checkPage(page, locale);
      // The form and a confirmation on screen.
      await page.locator("main [role=tabpanel]:visible section button").first().click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await checkPage(page, locale);
      await page.keyboard.press("Escape");
      await row(page, "BIENVENUE").getByRole("button").click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await checkPage(page, locale);
      expect(fake.unexpected).toEqual([]);
    });
  }
}
