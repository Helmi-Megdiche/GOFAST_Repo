import { expect, test, type Page } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import { pressBack } from "./back";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import { campaign, campaignApi, campaigns, TEXTS } from "./campaigns-fixtures";

// BO-18 (YB1, A34 "Campagnes"), against a stateful fake /v1. No test depends on the day or the hour it runs.

type Role = Parameters<typeof me>[0] & string;

async function signIn(page: Page, api: ReturnType<typeof campaignApi>, role: Role) {
  api.state.actor = `acc-${role}`;
  return fakeApi(page, { me: me(role), handlers: [api.handler] });
}
type Fake = Awaited<ReturnType<typeof signIn>>;
const row = (page: Page, name: string) => page.locator("main tr", { hasText: name });
const posts = (fake: Fake) => fake.calls.filter((c) => c.method === "POST");
const keys = (fake: Fake) => posts(fake).map((c) => c.headers["idempotency-key"]);
const field = (page: Page, name: string) => page.getByRole("textbox", { name, exact: true });
const FIRST = "2099-03-01";
const LAST = "2099-03-02";

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO-18 list, detail, approval and form in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = campaignApi();
      const fake = await signIn(page, api, "management");
      await page.goto(`/${locale.code}/campagnes`);
      await expect(row(page, "Semaine du printemps")).toBeVisible();
      await checkPage(page, locale);

      await row(page, "Semaine du printemps").getByRole("button").first().click();
      const detail = page.getByRole("dialog");
      await expect(detail.locator('[data-text="ar"]').first()).toHaveAttribute("dir", "rtl");
      await expect(detail).toContainText(TEXTS.sms.ar);
      await checkPage(page, locale);
      await detail.getByRole("button").click();

      await row(page, "Semaine du printemps").getByRole("button").nth(1).click();
      await expect(page.getByRole("dialog")).toContainText("240");
      await checkPage(page, locale);

      api.state.actor = "acc-operations";
      fake.me = me("operations");
      await page.goto(`/${locale.code}/campagnes/nouvelle`);
      await page.getByRole("checkbox").nth(1).check();
      const { submit } = messages[locale.code].backoffice.campaigns.form;
      await page.getByRole("button", { name: submit }).click();
      await expect(page.locator('main [aria-invalid="true"]').first()).toBeFocused();
      await checkPage(page, locale);
      expect(fake.unexpected).toEqual([]);
    });
  }
}

test("BO-18 the list: counts per channel, states, opt-outs and who did what", async ({ page }) => {
  const fake = await signIn(page, campaignApi(), "operations");
  await page.goto("/fr/campagnes");
  const sending = row(page, "Rentrée des commerçants");
  await expect(sending).toContainText("Commerçants");
  await expect(sending).toContainText("Envoi en cours");
  await expect(sending).toContainText("120 sur 131 envoyés");
  await expect(sending).toContainText("2 échecs · 1 non envoyé");
  await expect(sending.locator("td").nth(3)).toContainText("3");
  await expect(row(page, "Semaine du printemps")).toContainText("Rien d'envoyé");
  await expect(row(page, "Vœux")).toContainText("Arrêtée");
  await expect(page.getByRole("button", { name: /^Arrêter la campagne Vœux/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Valider la campagne/ })).toHaveCount(0);
  await page
    .getByRole("button", { name: "Voir les textes de la campagne Vœux de fin d'année" })
    .click();
  const detail = page.getByRole("dialog");
  await expect(detail).toContainText("Préparée par Sami T.");
  await expect(detail).toContainText("Validée par Leila M.");
  await expect(detail).toContainText("Arrêtée par Sami T.");
  await expect(detail).toContainText(TEXTS.email.en.subject);
  await expect(detail.getByText("Texte du SMS")).toHaveCount(0);
  expect(fake.unexpected).toEqual([]);
});

test("BO-18 operations prepares a campaign: errors, counters, reach, pace of the e-mails", async ({
  page,
}) => {
  const api = campaignApi({ items: [] });
  const fake = await signIn(page, api, "operations");
  await page.goto("/fr/campagnes");
  await expect(page.getByText("Aucune campagne.")).toBeVisible();
  await page.getByRole("link", { name: "Nouvelle campagne" }).click();
  const submit = page.getByRole("button", { name: "Préparer la campagne" });
  await submit.click();
  await expect(field(page, "Nom de la campagne")).toBeFocused();
  await expect(page.locator("main")).toContainText("Ce champ est obligatoire.");

  await page.getByRole("checkbox", { name: "Envoyer un SMS" }).uncheck();
  await field(page, "Nom de la campagne").fill("Printemps");
  await submit.click();
  await expect(page.locator("main")).toContainText("Choisissez au moins un canal");
  await expect(page.getByRole("checkbox", { name: "Envoyer un SMS" })).toBeFocused();
  expect(posts(fake)).toHaveLength(0);

  await page.getByRole("checkbox", { name: "Envoyer un SMS" }).check();
  await expect(page.locator("main")).toContainText(
    "Un lien pour ne plus recevoir les offres est ajouté de lui-même à chaque message.",
  );
  const counter = page.locator('[data-counter="fr"]');
  await expect(counter).toContainText("0 / 320 caractères");
  await field(page, "SMS en français").fill("a".repeat(60));
  await expect(counter).toContainText("60 / 320 caractères");
  // PUBLIC_WEB_URL is not set on this server: the link's length is a guess, and the screen says so
  await expect(counter).toContainText("Environ 1 SMS avec le lien d'arrêt");
  // The text alone is one SMS; with the way out after it, two.
  await field(page, "SMS en français").fill("a".repeat(150));
  await expect(counter).toContainText("2 SMS avec le lien d'arrêt");
  await field(page, "SMS en arabe").fill(TEXTS.sms.ar);
  await expect(field(page, "SMS en arabe")).toHaveAttribute("dir", "rtl");
  await field(page, "SMS en anglais").fill(TEXTS.sms.en);

  await page.getByRole("checkbox", { name: "Envoyer un e-mail" }).check();
  for (const [name, lang] of [
    ["français", "fr"],
    ["arabe", "ar"],
    ["anglais", "en"],
  ] as const) {
    await field(page, `Objet en ${name}`).fill(TEXTS.email[lang].subject);
    await field(page, `Message en ${name}`).fill(TEXTS.email[lang].body);
  }
  const reach = page.getByRole("region", { name: "Qui la recevra" });
  await expect(reach).toContainText("260");
  await expect(reach).toContainText("environ 4 jours");
  await page.getByLabel("Premier jour").fill(FIRST);
  await page.getByLabel("Dernier jour (inclus)").fill(LAST);
  await expect(reach).toContainText("plus long que les dates choisies (jours : 2)");
  await page.getByRole("radio", { name: "Commerçants" }).check();
  await expect
    .poll(() => fake.calls.filter((c) => c.path === "/v1/campaigns/audience").at(-1)?.search)
    .toBe("?audience=merchants");

  await submit.click();
  await expect(page.getByText("Campagne préparée. La direction doit la valider.")).toBeVisible();
  await expect(row(page, "Printemps")).toContainText("Brouillon");
  expect(posts(fake).map((c) => c.body)).toEqual([
    {
      name: "Printemps",
      audience: "merchants",
      sms: { fr: "a".repeat(150), ar: TEXTS.sms.ar, en: TEXTS.sms.en },
      email: TEXTS.email,
      starts_on: FIRST,
      ends_on: LAST,
    },
  ]);
  expect(keys(fake)[0]).toBeTruthy();
  expect(fake.unexpected).toEqual([]);
});

/** The least that makes the form valid. */
async function fillShort(page: Page) {
  await field(page, "Nom de la campagne").fill("Courte");
  await field(page, "SMS en français").fill("Bonjour");
  await field(page, "SMS en arabe").fill("مرحبا");
  await field(page, "SMS en anglais").fill("Hello");
  await page.getByLabel("Premier jour").fill(FIRST);
  await page.getByLabel("Dernier jour (inclus)").fill(LAST);
}

test("BO-18 a refusal of the last day lands on its field; a lost answer never prepares twice", async ({
  page,
}) => {
  const api = campaignApi({ items: [] });
  const fake = await signIn(page, api, "admin");
  await page.goto("/fr/campagnes/nouvelle");
  await fillShort(page);
  const submit = page.getByRole("button", { name: "Préparer la campagne" });

  api.state.refuse = { status: 422, code: "RULE_REFUSED", name: "ends_on", reason: "pastDate" };
  await submit.click();
  await expect(page.getByLabel("Dernier jour (inclus)")).toBeFocused();
  await expect(page.getByLabel("Dernier jour (inclus)")).toHaveAccessibleDescription(
    "Le dernier jour de la campagne est passé.",
  );

  api.state.loseNext = true;
  await submit.click();
  await expect(page.locator("main").getByRole("alert").last()).toContainText(
    "l'enregistrement n'est pas confirmé",
  );
  await submit.click();
  await expect(page.getByText("Campagne préparée.")).toBeVisible();
  expect(api.state.writes).toBe(1);
  const [, lost, again] = keys(fake);
  expect(again).toBe(lost);
  await expect(page.locator("main tbody tr")).toHaveCount(1);
  expect(fake.unexpected).toEqual([]);
});

test("BO-18 leaving a begun form asks first; an untouched one does not", async ({ page }) => {
  const fake = await signIn(page, campaignApi(), "operations");
  await page.goto("/fr/campagnes/nouvelle");
  await page.getByRole("link", { name: "Retour aux campagnes" }).click();
  await expect(row(page, "Semaine du printemps")).toBeVisible();
  await page.getByRole("link", { name: "Nouvelle campagne" }).click();
  await field(page, "Nom de la campagne").fill("Brouillon perdu");
  await page.getByRole("link", { name: "Retour aux campagnes" }).click();
  const ask = page.getByRole("dialog", { name: "Quitter sans enregistrer ?" });
  await ask.getByRole("button", { name: "Continuer la rédaction" }).click();
  await expect(field(page, "Nom de la campagne")).toHaveValue("Brouillon perdu");
  await page.getByRole("link", { name: "Retour aux campagnes" }).click();
  await ask.getByRole("button", { name: "Quitter" }).click();
  await expect(row(page, "Semaine du printemps")).toBeVisible();
  expect(posts(fake)).toHaveLength(0);
});

test("BO-18 #668 the Back button pressed twice on a begun form keeps it and asks", async ({
  page,
}) => {
  await signIn(page, campaignApi(), "operations");
  await page.goto("/fr/campagnes");
  await page.getByRole("link", { name: "Nouvelle campagne" }).click();
  await field(page, "Nom de la campagne").fill("Brouillon gardé");
  await pressBack(page, 2);
  const ask = page.getByRole("dialog", { name: "Quitter sans enregistrer ?" });
  await ask.getByRole("button", { name: "Continuer la rédaction" }).click();
  await expect(field(page, "Nom de la campagne")).toHaveValue("Brouillon gardé");
  await expect(page).toHaveURL(/\/fr\/campagnes\/nouvelle$/);
});

test("BO-18 management approves, not its own, knowing how many get it; a lost answer approves once", async ({
  page,
}) => {
  const api = campaignApi({
    items: [...campaigns(), campaign({ name: "La mienne", created_by: "acc-management" })],
  });
  const fake = await signIn(page, api, "management");
  await page.goto("/fr/campagnes");
  await expect(page.getByRole("link", { name: "Nouvelle campagne" })).toHaveCount(0);
  await expect(row(page, "La mienne")).toContainText(
    "Votre campagne : une autre personne la valide.",
  );
  await expect(page.getByRole("button", { name: "Valider la campagne La mienne" })).toHaveCount(0);

  await page.getByRole("button", { name: "Valider la campagne Semaine du printemps" }).click();
  const dialog = page.getByRole("dialog", { name: "Valider et envoyer la campagne" });
  await expect(dialog).toContainText("240 personnes recevront un SMS.");
  await expect(dialog).toContainText("180 personnes recevront un e-mail.");
  await expect(dialog).toContainText("ne peut pas être rappelé");
  api.state.loseNext = true;
  await dialog.getByRole("button", { name: "Valider la campagne" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Pas de réponse");
  await dialog.getByRole("button", { name: "Valider la campagne" }).dblclick();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Campagne validée.")).toBeVisible();
  await expect(row(page, "Semaine du printemps")).toContainText("Programmée");
  expect(api.state.writes).toBe(1);
  expect(new Set(keys(fake)).size).toBe(1);
  expect(fake.unexpected).toEqual([]);
});

test("BO-18 no approval while the people cannot be counted", async ({ page }) => {
  const api = campaignApi();
  api.state.reachStatus = 500;
  await signIn(page, api, "management");
  await page.goto("/fr/campagnes");
  await page.getByRole("button", { name: "Valider la campagne Semaine du printemps" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Impossible de compter les personnes.");
  await expect(dialog.getByRole("button", { name: "Valider la campagne" })).toBeDisabled();
  api.state.reachStatus = 200;
  await dialog.getByRole("button", { name: "Réessayer" }).click();
  await expect(dialog.getByRole("button", { name: "Valider la campagne" })).toBeEnabled();
});

test("BO-18 stop is confirmed; refusals are said in clear words", async ({ page }) => {
  const api = campaignApi();
  const fake = await signIn(page, api, "management");
  await page.goto("/fr/campagnes");
  const approve = page.getByRole("button", { name: "Valider la campagne Semaine du printemps" });
  const dialog = page.getByRole("dialog");
  for (const [refuse, words] of [
    [
      { status: 403, code: "SAME_ACTOR", name: "", reason: "preparedBySelf" },
      "Vous avez préparé cette campagne",
    ],
    [
      { status: 409, code: "STATE_CONFLICT", name: "status", reason: "notDraft" },
      "n'est plus un brouillon",
    ],
    [
      { status: 422, code: "RULE_REFUSED", name: "ends_on", reason: "pastDate" },
      "Le dernier jour de la campagne est passé.",
    ],
  ] as const) {
    api.state.refuse = refuse;
    await approve.click();
    await dialog.getByRole("button", { name: "Valider la campagne" }).click();
    await expect(dialog.getByRole("alert")).toContainText(words);
    await dialog.getByRole("button", { name: "Annuler" }).click();
  }
  const stopName = "Arrêter la campagne Rentrée des commerçants";
  await page.getByRole("button", { name: stopName }).click();
  await expect(dialog).toContainText("pour de bon");
  await dialog.getByRole("button", { name: "Annuler" }).click();
  expect(posts(fake)).toHaveLength(3);
  api.state.refuse = {
    status: 409,
    code: "STATE_CONFLICT",
    name: "status",
    reason: "alreadyStopped",
  };
  await page.getByRole("button", { name: stopName }).click();
  await expect(dialog.getByRole("button", { name: "Arrêter la campagne" })).toHaveClass(
    /border-danger/,
  );
  await dialog.getByRole("button", { name: "Arrêter la campagne" }).click();
  await expect(dialog.getByRole("alert")).toContainText("déjà arrêtée");
  await dialog.getByRole("button", { name: "Arrêter la campagne" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Campagne arrêtée.")).toBeVisible();
  await expect(row(page, "Rentrée des commerçants")).toContainText("Arrêtée");
});

test("BO-18 load more, a failed read with retry, and no access for another role", async ({
  page,
}) => {
  const api = campaignApi();
  api.state.pageSize = 2;
  api.state.listStatus = 500;
  const fake = await signIn(page, api, "admin");
  await page.goto("/fr/campagnes");
  await expect(page.locator("main")).toContainText("Impossible de charger les campagnes.");
  api.state.listStatus = 200;
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.locator("main tbody tr")).toHaveCount(2);
  await page.getByRole("button", { name: "Afficher plus" }).click();
  await expect(page.locator("main tbody tr")).toHaveCount(3);

  fake.me = me("agent");
  for (const path of ["campagnes", "campagnes/nouvelle"]) {
    await page.goto(`/fr/${path}`);
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
  }
  fake.me = me("management");
  await page.goto("/fr/campagnes/nouvelle");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
});

test.describe("screenshots", () => {
  test.use({ deviceScaleFactor: 2, viewport: { width: 1440, height: 900 } });
  test.skip(!process.env.SHOTS, "only when screenshots are asked for");

  for (const [locale, theme] of [
    ["fr", "light"],
    ["ar", "light"],
    ["fr", "dark"],
  ] as const) {
    test(`BO-18 screenshots ${locale} ${theme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme });
      const fake = await signIn(page, campaignApi(), "management");
      // A tall window, not `fullPage`: the sidebar and the summary stick to the window.
      const shot = async (name: string, height = 900) => {
        await page.setViewportSize({ width: 1440, height });
        await page.screenshot({
          path: `${process.env.SHOTS}/bo-${name}-${locale}-${theme}.png`,
          animations: "disabled",
        });
      };
      await page.goto(`/${locale}/campagnes`);
      await expect(row(page, "Semaine du printemps")).toBeVisible();
      await shot("list");
      await row(page, "Semaine du printemps").getByRole("button").first().click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await shot("detail");
      await page.getByRole("dialog").getByRole("button").click();
      await row(page, "Semaine du printemps").getByRole("button").nth(1).click();
      await expect(page.getByRole("dialog")).toContainText("240");
      await expect(page.getByRole("dialog").getByRole("button").last()).toBeEnabled();
      await shot("approve");
      fake.me = me("operations");
      await page.goto(`/${locale}/campagnes/nouvelle`);
      await page.getByRole("checkbox").nth(1).check();
      await page.locator("main textarea").first().fill(TEXTS.sms.fr);
      await page.locator("main textarea").nth(1).fill(TEXTS.sms.ar);
      await page.locator('main input[type="date"]').first().fill(FIRST);
      await page.locator('main input[type="date"]').last().fill(LAST);
      await shot("form", 2200);
      await page.setViewportSize({ width: 360, height: 1400 });
      await page.goto(`/${locale}/campagnes`);
      await expect(row(page, "Semaine du printemps")).toBeVisible();
      await page.screenshot({ path: `${process.env.SHOTS}/bo-list360-${locale}-${theme}.png` });
    });
  }
});
