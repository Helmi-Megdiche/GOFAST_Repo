import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import { COMPANY, REQUEST, TICKET, approved, quote, quotesApi } from "./quotes-fixtures";

// GES-10 (YB3, A25 "Devis"), against a stateful fake /v1.

type Role = Parameters<typeof me>[0] & string;
type Api = ReturnType<typeof quotesApi>;

async function signIn(page: Page, api: Api, role: Role) {
  api.state.actor = `acc-${role}`;
  return fakeApi(page, { me: me(role), handlers: [api.handler] });
}
type Fake = Awaited<ReturnType<typeof signIn>>;
const as = (api: Api, fake: Fake, role: Role) => {
  api.state.actor = `acc-${role}`;
  fake.me = me(role);
};
const main = (page: Page) => page.locator("main");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const link = (page: Page, name: string) => page.getByRole("link", { name, exact: true });
const field = (page: Page, name: string) => page.getByRole("textbox", { name, exact: true });
const dialog = (page: Page) => page.getByRole("dialog");
const posts = (fake: Fake) => fake.calls.filter((c) => c.method === "POST");
const quoteCalls = (fake: Fake) =>
  fake.calls.filter((c) => c.path.startsWith("/v1/merchant-quotes"));
const fill = async (page: Page) => {
  await page.getByLabel("Valable jusqu'au").fill("2099-03-31");
  await field(page, "Plafond d'encours (TND)").fill("500");
  await field(page, "Délai de paiement (jours)").fill("30");
};

test("GES-10 from the request to the contract, each step with its role", async ({ page }) => {
  const api = quotesApi();
  const fake = await signIn(page, api, "operations");
  await page.goto(`/fr/reclamations/${TICKET}`);
  await expect(main(page)).toContainText("Aucun devis pour l'instant.");
  await link(page, "Préparer un devis").click();

  await expect(page).toHaveURL(new RegExp(`demande=${TICKET}$`));
  await expect(field(page, "Boutique ou société")).toHaveValue("Maison Rim");
  await expect(field(page, "Téléphone")).toHaveValue("+21624123456");
  await expect(field(page, "E-mail (facultatif)")).toHaveValue("rim@fastgo.example");
  await expect(page.getByRole("complementary", { name: "Demande du commerçant" })).toContainText(
    "40 colis par semaine",
  );
  // The general grid in force fills the lines, and no validity or term is proposed.
  await expect(page.locator("main [data-line]")).toHaveCount(4);
  await expect(page.getByLabel("Valable jusqu'au")).toHaveValue("");
  await expect(field(page, "Plafond d'encours (TND)")).toHaveValue("");
  await fill(page);
  await button(page, "Préparer le devis").click();

  await expect(page).toHaveURL(/\/contrats\/devis\/d0/);
  const made = api.state.quotes[0]!;
  expect(posts(fake)[0]!.body).toMatchObject({
    ticket_ref: TICKET,
    company_id: null,
    shop: "Maison Rim",
    phone: "+21624123456",
    valid_until: "2099-03-31",
    terms: { credit_limit_millimes: 500000, payment_terms_days: 30, cod_cycle: "weekly" },
  });
  await expect(main(page)).toContainText("[TVA]");
  await expect(main(page)).toContainText("[TIMBRE]");
  await expect(main(page)).not.toContainText(/\b(HT|TTC)\b/);
  await expect(main(page)).toContainText("En attente de la validation de la Direction.");
  await expect(button(page, "Valider le devis")).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Télécharger le PDF" })).toHaveCount(0);

  as(api, fake, "management");
  await page.goto(`/fr/contrats/devis/${made.id}`);
  await button(page, "Valider le devis").click();
  await dialog(page).getByRole("button", { name: "Valider", exact: true }).click();
  await expect(main(page)).toContainText("Devis validé.");
  await expect(main(page)).toContainText("Leila M.");
  await expect(button(page, "Noter « accepté »")).toHaveCount(0);

  as(api, fake, "operations");
  await page.goto(`/fr/contrats/devis/${made.id}`);
  await button(page, "Noter « accepté »").click();
  await dialog(page).getByRole("button", { name: "Enregistrer « accepté »" }).click();
  await expect(main(page)).toContainText("Accepté par le commerçant");

  await button(page, "Préparer le contrat").click();
  await dialog(page).getByRole("button", { name: "Préparer le contrat" }).click();
  await expect(field(page, "Société")).toBeFocused();
  await field(page, "Société").fill("Rim");
  await dialog(page)
    .getByRole("button", { name: /Maison Rim SARL/ })
    .click();
  await dialog(page).getByLabel("Date de départ").fill("2099-04-01");
  await dialog(page).getByRole("button", { name: "Préparer le contrat" }).click();
  await expect(main(page)).toContainText("Contrat et grille préparés.");
  await expect(main(page)).toContainText(
    "Le contrat est à valider par les Opérations et sa grille de prix par la Direction.",
  );
  await expect(link(page, "Voir les contrats clients")).toHaveAttribute(
    "href",
    "/fr/contrats?onglet=contrats",
  );
  await expect(link(page, "Voir la grille de prix")).toHaveAttribute(
    "href",
    `/fr/contrats?onglet=grilles&portee=contrat&grille=${made.price_list_id}`,
  );
  expect(posts(fake).at(-1)!.body).toEqual({
    company_id: COMPANY.id,
    effective_on: "2099-04-01",
  });
  expect(fake.unexpected).toEqual([]);
});

test("GES-10 the list: states, expired, the filter in the address, the pager", async ({ page }) => {
  const api = quotesApi({
    pageSize: 2,
    quotes: [
      quote({ shop: "Atelier Nour", expired: true, valid_until: "2020-01-31" }),
      quote({ shop: "Maison Rim", ...approved }),
      quote({ shop: "Épices Sfax", status: "refused" }),
    ],
  });
  const fake = await signIn(page, api, "operations");
  await page.goto("/fr/contrats?onglet=devis");
  const row = (shop: string) => page.locator("main tr", { hasText: shop });
  await expect(row("Atelier Nour")).toContainText("Brouillon");
  await expect(row("Atelier Nour")).toContainText("Expiré");
  await expect(row("Maison Rim")).toContainText("Validé");
  await expect(row("Maison Rim")).toContainText("Sami T.");
  await expect(row("Épices Sfax")).toHaveCount(0);
  await main(page).getByRole("button", { name: /plus/i }).click();
  await expect(row("Épices Sfax")).toContainText("Refusé");
  await button(page, "Validés").click();
  await expect(page).toHaveURL(/onglet=devis&etat=valides/);
  await expect(row("Maison Rim")).toBeVisible();
  await expect(row("Atelier Nour")).toHaveCount(0);
  await button(page, "Retirés").click();
  await expect(main(page)).toContainText("Aucun devis.");
  await expect(link(page, "Nouveau devis")).toBeVisible();
  expect(fake.unexpected).toEqual([]);
});

test("GES-10 the author cannot approve; an accountant reads only", async ({ page }) => {
  const api = quotesApi({ quotes: [quote({ created_by: "acc-management" })] });
  const fake = await signIn(page, api, "management");
  const id = api.state.quotes[0]!.id;
  await page.goto(`/fr/contrats/devis/${id}`);
  await expect(main(page)).toContainText(
    "Vous avez préparé ce devis : une autre personne doit le valider.",
  );
  await expect(button(page, "Valider le devis")).toHaveCount(0);

  Object.assign(api.state.quotes[0]!, approved);
  as(api, fake, "accountant");
  await page.goto(`/fr/contrats/devis/${id}`);
  await expect(page.getByRole("group", { name: "Télécharger le PDF" })).toBeVisible();
  for (const name of ["Valider le devis", "Noter « accepté »", "Noter « refusé »"])
    await expect(button(page, name)).toHaveCount(0);
  await expect(button(page, "Retirer le devis")).toHaveCount(0);
  await expect(link(page, "Refaire un devis")).toHaveCount(0);
  await page.goto("/fr/contrats?onglet=devis");
  await expect(main(page)).toContainText("DV-");
  await expect(link(page, "Nouveau devis")).toHaveCount(0);
  await page.goto("/fr/contrats/devis/nouveau");
  await expect(main(page).locator("h1")).toHaveText("Accès refusé");
  expect(posts(fake)).toEqual([]);
});

test("GES-10 an agent gets no quote card, no call and no access", async ({ page }) => {
  const api = quotesApi({ quotes: [quote()] });
  api.tickets.state.role = "agent";
  const fake = await signIn(page, api, "customer_service");
  await page.goto(`/fr/reclamations/${TICKET}`);
  await expect(main(page)).toContainText("rim@fastgo.example");
  await expect(main(page)).not.toContainText("Devis de cette demande");
  expect(quoteCalls(fake)).toEqual([]);
  await expect(main(page).getByRole("alert")).toHaveCount(0);
  as(api, fake, "agent");
  for (const path of [
    "contrats?onglet=devis",
    "contrats/devis/nouveau",
    `contrats/devis/${api.state.quotes[0]!.id}`,
  ]) {
    await page.goto(`/fr/${path}`);
    await expect(main(page).locator("h1")).toHaveText("Accès refusé");
  }
  expect(quoteCalls(fake)).toEqual([]);
});

test("GES-10 the ticket card lists the quotes of the request", async ({ page }) => {
  const api = quotesApi({
    quotes: [quote({ ...approved }), quote({ ticket_ref: "T-9999", shop: "Autre" })],
  });
  const fake = await signIn(page, api, "accountant");
  api.tickets.state.role = "operations";
  as(api, fake, "management");
  await page.goto(`/fr/reclamations/${TICKET}`);
  const first = api.state.quotes[0]!;
  await expect(link(page, first.number)).toHaveAttribute("href", `/fr/contrats/devis/${first.id}`);
  await expect(link(page, api.state.quotes[1]!.number)).toHaveCount(0);
  await expect(link(page, "Préparer un devis")).toHaveCount(0);
});

test("GES-10 an expired quote can only be withdrawn or refused; a new one starts from it", async ({
  page,
}) => {
  const api = quotesApi({
    quotes: [quote({ ...approved, expired: true, valid_until: "2020-01-31" })],
  });
  const fake = await signIn(page, api, "operations");
  const old = api.state.quotes[0]!;
  await page.goto(`/fr/contrats/devis/${old.id}`);
  await expect(main(page)).toContainText("La date de validité est passée");
  await expect(button(page, "Noter « accepté »")).toHaveCount(0);
  await expect(button(page, "Noter « refusé »")).toBeVisible();
  await button(page, "Retirer le devis").click();
  await expect(dialog(page)).toContainText("C'est définitif.");
  await expect(dialog(page).getByRole("button", { name: "Retirer", exact: true })).toHaveClass(
    /border-danger/,
  );
  await dialog(page).getByRole("button", { name: "Retirer", exact: true }).click();
  await expect(main(page)).toContainText("Devis retiré.");
  expect(posts(fake)[0]!.body).toEqual({ outcome: "withdrawn" });

  await link(page, "Refaire un devis").click();
  await expect(page).toHaveURL(new RegExp(`modele=${old.id}`));
  await expect(field(page, "Plafond d'encours (TND)")).toHaveValue("500,000");
  await expect(field(page, "Délai de paiement (jours)")).toHaveValue("30");
  await expect(page.getByLabel("Valable jusqu'au")).toHaveValue("");
  await expect(page.locator("main [data-line]")).toHaveCount(2);
  await expect(page.getByRole("complementary")).toContainText(REQUEST.split("\n")[0]!);
});

test("GES-10 a form error focuses its field; a request that is not a quote is said", async ({
  page,
}) => {
  const api = quotesApi();
  const fake = await signIn(page, api, "admin");
  await page.goto("/fr/contrats/devis/nouveau?demande=T-2041");
  await expect(main(page)).toContainText("n'est pas une demande de devis ou ne peut pas être lue");
  await button(page, "Préparer le devis").click();
  await expect(field(page, "Boutique ou société")).toBeFocused();
  await field(page, "Boutique ou société").fill("Atelier Nour");
  await field(page, "Téléphone").fill("123");
  await button(page, "Préparer le devis").click();
  await expect(field(page, "Téléphone")).toBeFocused();
  await expect(main(page)).toContainText("Saisissez un numéro tunisien à 8 chiffres.");
  expect(posts(fake)).toEqual([]);
  await field(page, "Téléphone").fill("22 123 456");
  await fill(page);
  // Typed and not picked: Enter sends nothing, and the form says it instead of dropping the company.
  await field(page, "Société").fill("Rim");
  await field(page, "Société").press("Enter");
  await expect(main(page)).not.toContainText(messages.fr.backoffice.quotes.form.companyNotPicked);
  await button(page, "Préparer le devis").click();
  await expect(main(page)).toContainText(messages.fr.backoffice.quotes.form.companyNotPicked);
  await expect(field(page, "Société")).toBeFocused();
  expect(posts(fake)).toEqual([]);
  await main(page)
    .getByRole("button", { name: /Maison Rim SARL/ })
    .click();
  await button(page, "Préparer le devis").click();
  await expect(page).toHaveURL(/\/contrats\/devis\/d0/);
  expect(posts(fake)[0]!.body).toMatchObject({
    ticket_ref: null,
    company_id: COMPANY.id,
    email: null,
  });
  // The company is named on the quote: the contract cannot be for another one.
  Object.assign(api.state.quotes[0]!, { status: "accepted" });
  await page.reload();
  await button(page, "Préparer le contrat").click();
  await expect(dialog(page)).toContainText("Société nommée sur le devis.");
  await expect(dialog(page).getByRole("textbox", { name: "Société" })).toHaveCount(0);
});

test("GES-10 the button stays off until the new quote is on screen", async ({ page }) => {
  const api = quotesApi();
  await signIn(page, api, "operations");
  await page.goto(`/fr/contrats/devis/nouveau?demande=${TICKET}`);
  await fill(page);
  let open = () => {};
  const held = new Promise<void>((resolve) => (open = resolve));
  await page.route(/\/contrats\/devis\/d0[^?]*\?.*_rsc/, async (route) => {
    await held;
    await route.continue();
  });
  await button(page, "Préparer le devis").click();
  await expect.poll(() => api.state.quotes.length).toBe(1);
  await expect(main(page).locator('form button[type="submit"]')).toBeDisabled();
  open();
  await expect(page).toHaveURL(/\/contrats\/devis\/d0/);
  expect(api.state.quotes).toHaveLength(1);
});

test("GES-10 each refusal has its own text", async ({ page }) => {
  const api = quotesApi({ quotes: [quote({ ...approved })] });
  await signIn(page, api, "operations");
  await page.goto(`/fr/contrats/devis/${api.state.quotes[0]!.id}`);
  const { errors } = messages.fr.backoffice.quotes;
  for (const [status, code, reason, name, text] of [
    [409, "STATE_CONFLICT", "notApproved", "status", errors.notApproved],
    [409, "STATE_CONFLICT", "alreadyClosed", "status", errors.alreadyClosed],
    [409, "STATE_CONFLICT", "expired", "status", errors.expired],
    [409, "KEY_REUSED", "", "status", errors.keyReused],
    [404, "NOT_FOUND", "", "id", errors.notFound],
    [403, "FORBIDDEN", "", "id", errors.forbidden],
  ] as const) {
    api.state.refuse = {
      status,
      body: {
        error: {
          code,
          message: "SERVER TEXT, never shown",
          fields: reason ? [{ name, reason }] : [],
          trace_id: "tr-e2e",
        },
      },
    };
    await button(page, "Noter « refusé »").click();
    await dialog(page).getByRole("button", { name: "Enregistrer « refusé »" }).click();
    await expect(dialog(page).getByRole("alert")).toHaveText(text);
    await dialog(page).getByRole("button", { name: "Annuler" }).click();
  }
});

test("GES-10 a lost answer says so, keeps its key and the quote is made once", async ({ page }) => {
  const api = quotesApi();
  const fake = await signIn(page, api, "operations");
  await page.goto(`/fr/contrats/devis/nouveau?demande=${TICKET}`);
  await fill(page);
  api.state.loseNext = true;
  await button(page, "Préparer le devis").click();
  await expect(main(page)).toContainText(messages.fr.backoffice.fleet.errors.unsure);
  await button(page, "Préparer le devis").click();
  await expect(page).toHaveURL(/\/contrats\/devis\/d0/);
  const keys = posts(fake).map((c) => c.headers["idempotency-key"]);
  expect(keys[1]).toBe(keys[0]);
  expect(api.state.quotes).toHaveLength(1);
});

test("GES-10 the PDF is asked in the chosen language and saved under its number", async ({
  page,
}) => {
  const api = quotesApi({ quotes: [quote({ ...approved })] });
  const fake = await signIn(page, api, "operations");
  const q = api.state.quotes[0]!;
  const asked: string[] = [];
  await page.route("**/v1/merchant-quotes/*/pdf*", (route) => {
    asked.push(new URL(route.request().url()).search);
    return route.fulfill({
      contentType: "application/pdf",
      headers: { "content-disposition": `attachment; filename="${q.number}.pdf"` },
      body: "%PDF-1.4 quote",
    });
  });
  await page.goto(`/fr/contrats/devis/${q.id}`);
  const download = page.waitForEvent("download");
  await button(page, "العربية").click();
  const file = await download;
  expect(file.suggestedFilename()).toBe(`${q.number}.pdf`);
  expect(await readFile(await file.path(), "utf8")).toContain("%PDF");
  expect(asked).toEqual(["?lang=ar"]);
  expect(fake.unexpected).toEqual([]);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    for (const theme of ["light", "dark"] as const) {
      test(`GES-10 list, form, detail, dialog and ticket in ${locale.code}, ${theme}, at ${viewport.width}px: axe, no horizontal scroll`, async ({
        page,
      }) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize(viewport);
        const api = quotesApi({
          quotes: [quote({ ...approved, status: "accepted" }), quote({ expired: true })],
        });
        const fake = await signIn(page, api, "operations");
        const id = api.state.quotes[0]!.id;
        await page.goto(`/${locale.code}/contrats?onglet=devis`);
        await expect(page.locator("main [data-quote]")).toHaveCount(2);
        await checkPage(page, locale);
        await page.goto(`/${locale.code}/contrats/devis/nouveau?demande=${TICKET}`);
        const t = messages[locale.code].backoffice.quotes;
        await page.getByRole("button", { name: t.form.submit }).click();
        await expect(page.locator('main [aria-invalid="true"]').first()).toBeFocused();
        await checkPage(page, locale);
        await page.goto(`/${locale.code}/contrats/devis/${id}`);
        await expect(main(page)).toContainText("Maison Rim");
        await checkPage(page, locale);
        await page.getByRole("button", { name: t.actions.contract, exact: true }).click();
        await expect(dialog(page)).toBeVisible();
        await checkPage(page, locale);
        await page.goto(`/${locale.code}/reclamations/${TICKET}`);
        await expect(main(page)).toContainText(t.ticket.title);
        await checkPage(page, locale);
        expect(fake.unexpected).toEqual([]);
      });
    }
  }
}

test.describe("screenshots", () => {
  test.use({ deviceScaleFactor: 2, viewport: { width: 1440, height: 900 } });
  test.skip(!process.env.SHOTS, "only when screenshots are asked for");

  for (const [locale, theme] of [
    ["fr", "light"],
    ["ar", "light"],
    ["fr", "dark"],
  ] as const) {
    test(`GES-10 screenshots ${locale} ${theme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme });
      const api = quotesApi({
        quotes: [
          quote({ ...approved }),
          quote({ shop: "Atelier Nour", expired: true, valid_until: "2020-01-31" }),
          quote({ shop: "Épices Sfax", status: "accepted" }),
          quote({ shop: "Librairie El Amen", status: "refused" }),
        ],
      });
      await signIn(page, api, "operations");
      const t = messages[locale].backoffice.quotes;
      const shot = async (name: string, width: number, height: number) => {
        await page.setViewportSize({ width, height });
        await page.screenshot({
          path: `${process.env.SHOTS}/bo-quotes-${name}-${locale}-${theme}.png`,
          animations: "disabled",
        });
      };
      const [first, , accepted] = api.state.quotes;
      await page.goto(`/${locale}/contrats?onglet=devis`);
      await expect(page.locator("main [data-quote]")).toHaveCount(4);
      await shot("list", 1440, 900);
      await page.goto(`/${locale}/contrats/devis/${first!.id}`);
      await expect(main(page)).toContainText("[TVA]");
      await shot("detail", 1440, 1100);
      if (theme === "dark") return;
      await page.goto(`/${locale}/contrats/devis/nouveau?demande=${TICKET}`);
      await expect(page.locator("main [data-line]")).toHaveCount(4);
      await shot("form", 1440, 2000);
      await page.goto(`/${locale}/contrats/devis/${accepted!.id}`);
      await page.getByRole("button", { name: t.actions.contract, exact: true }).click();
      await expect(dialog(page)).toBeVisible();
      await shot("contract-dialog", 1440, 900);
      await page.goto(`/${locale}/reclamations/${TICKET}`);
      await expect(main(page)).toContainText(first!.number);
      await shot("ticket", 1440, 1100);
      if (locale !== "fr") return;
      await page.goto(`/${locale}/contrats/devis/nouveau?demande=${TICKET}`);
      await expect(page.locator("main [data-line]")).toHaveCount(4);
      await shot("form360", 360, 3200);
      await page.goto(`/${locale}/contrats/devis/${first!.id}`);
      await expect(main(page)).toContainText("[TVA]");
      await shot("detail360", 360, 2600);
    });
  }
});
