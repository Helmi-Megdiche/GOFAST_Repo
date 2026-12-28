import { expect, test, type Page } from "@playwright/test";
import {
  AGREED,
  AMEL_ID,
  BY_LINK,
  BY_ONE_CLICK,
  NEVER,
  UNDATED,
  NEW_ID,
  NOUR_ID,
  RECURRING_ORDER_ID,
  SALMA_ID,
  YASMINE_ID,
  customerRecord,
  customersApi,
  past,
  recurring,
  recurringOfYasmine,
} from "./customers-fixtures";
import { merchantApi } from "./merchant-fixtures";
import { LOCALES, VIEWPORTS, apiError, checkPage, cutAfterWrite, fakeApi, me } from "./helpers";
import { ITEMS } from "./orders-fixtures";
import { onToday } from "./today";
import frCatalog from "@fastgo/i18n/fr";

// BOR7 BO-10, DR12 DR13 (A10 Clients, A11 Fiche client), against a stateful fake /v1 (customers-fixtures.ts).

const SHOTS = process.env.SHOTS_DIR;
test.use({ deviceScaleFactor: SHOTS ? 2 : 1 });

type Api = ReturnType<typeof customersApi>;
const orders = { status: 200, body: { items: ITEMS, next_cursor: null } };
async function signIn(
  page: Page,
  role: string,
  api: Api = customersApi(),
  more: Api["handler"][] = [],
) {
  api.state.money = !["agent", "customer_service"].includes(role);
  api.state.admin = role === "admin";
  await onToday(page);
  const fake = await fakeApi(page, { me: me(role), handlers: [api.handler, ...more], orders });
  return { api, fake };
}
const rows = (page: Page) => page.locator("main tr[data-customer]");
const row = (page: Page, name: string) => rows(page).filter({ hasText: name });
const chip = (page: Page, name: string | RegExp) =>
  page.getByRole("group", { name: "Filtrer les clients" }).getByRole("button", { name });
const field = (page: Page, name: string) =>
  page.getByRole("dialog").getByRole("textbox", { name, exact: true });
const settled = (page: Page) => expect(page.locator('[aria-busy="true"]')).toHaveCount(0);

test("DR12 A10: what each role sees, and no access for the others", async ({ browser }) => {
  const cases = [
    { role: "management", read: true, money: true, add: false, approve: false },
    { role: "operations", read: true, money: true, add: true, approve: true },
    { role: "agent", read: true, money: false, add: true, approve: false },
    { role: "customer_service", read: true, money: false, add: false, approve: false },
    { role: "accountant", read: true, money: true, add: false, approve: false },
    { role: "admin", read: true, money: true, add: true, approve: false },
    { role: "logistics", read: false, money: false, add: false, approve: false },
    { role: "cashier", read: false, money: false, add: false, approve: false },
  ];
  for (const c of cases) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const { fake } = await signIn(page, c.role);
    await page.goto("/fr/clients");
    await expect(page.locator("main h1")).toHaveText(c.read ? "Clients" : "Accès refusé");
    await expect(rows(page)).toHaveCount(c.read ? 5 : 0);
    await expect(page.getByRole("button", { name: "Ajouter un client" })).toHaveCount(
      c.add ? 1 : 0,
    );
    await expect(page.getByRole("columnheader", { name: "Encours" })).toHaveCount(c.money ? 1 : 0);
    if (c.read) {
      await expect(chip(page, /Avec impayé/)).toHaveCount(c.money ? 1 : 0);
      await expect(chip(page, /À valider/)).toHaveCount(c.money ? 1 : 0);
      await expect(page.getByRole("link", { name: /^Valider le contrat de/ })).toHaveCount(
        c.approve ? 1 : 0,
      );
    } else expect(fake.calls.filter((x) => x.path.includes("customer"))).toEqual([]);
    expect(fake.unexpected, c.role).toEqual([]);
    await context.close();
  }
});

test("DR12 A10: the columns of each row", async ({ page }) => {
  await signIn(page, "operations");
  await page.goto("/fr/clients");
  await expect(row(page, "Boutique Yasmine")).toContainText("Commerçant, contrat");
  await expect(row(page, "Boutique Yasmine")).toContainText("182");
  await expect(row(page, "Boutique Yasmine")).toContainText("12 %");
  await expect(row(page, "Boutique Yasmine")).toContainText("386,400");
  await expect(row(page, "Boutique Yasmine")).toContainText("Actif");
  await expect(row(page, "Maison Rim")).toContainText("Proche du plafond");
  await expect(row(page, "Boutique Nour")).toContainText("Facture en retard");
  await expect(row(page, "Amel B.")).toContainText("Particulier");
  await expect(row(page, "Atelier Salma")).toContainText("À valider");
  await expect(row(page, "Atelier Salma")).toContainText("–");
  await page.getByRole("link", { name: "Valider le contrat de Atelier Salma" }).click();
  await expect(page).toHaveURL(`/fr/clients/${SALMA_ID}?onglet=conditions`);
});

test("DR12 A10: the chip and the search live in the address", async ({ page }) => {
  const { fake } = await signIn(page, "operations");
  await page.goto("/fr/clients");
  await expect(chip(page, "Avec impayé (1)")).toBeVisible();
  await chip(page, "Commerçants").click();
  await expect(page).toHaveURL("/fr/clients?vue=merchant");
  await expect(rows(page)).toHaveCount(4);
  const search = page.getByRole("searchbox", { name: "Rechercher un client" });
  await search.pressSequentially("rim", { delay: 30 });
  await expect(page).toHaveURL("/fr/clients?vue=merchant&q=rim");
  await expect(rows(page)).toHaveCount(1);
  await expect(search).toHaveValue("rim");
  await expect(search).toBeFocused();
  await page.reload();
  await expect(search).toHaveValue("rim");
  await expect(chip(page, "Commerçants")).toHaveAttribute("aria-pressed", "true");
  await search.fill("22 333 444");
  await chip(page, "Tous").click();
  await expect(row(page, "Amel B.")).toBeVisible();
  const last = fake.calls.filter((c) => c.path === "/v1/customer-records").at(-1)!;
  expect(new URLSearchParams(last.search).get("q")).toBe("22 333 444");
  await search.fill("zzz");
  await expect(page.getByText("Aucun client.")).toBeVisible();
  await page.goBack();
  await expect(page).not.toHaveURL(/q=zzz/);
});

for (const role of ["agent", "accountant"])
  test(`DR12 A10: the Suspendus chip (${role})`, async ({ page }) => {
    const api = customersApi();
    api.state.records.find((r) => r.id === NOUR_ID)!.suspension = {
      reason: "Motif fictif",
      suspended_at: "2026-12-20T10:00:00Z",
    };
    await signIn(page, role, api);
    await page.goto("/fr/clients");
    await expect(rows(page)).toHaveCount(5);
    await chip(page, "Suspendus").click();
    await expect(page).toHaveURL("/fr/clients?vue=suspended");
    await expect(chip(page, "Suspendus")).toHaveAttribute("aria-pressed", "true");
    await expect(rows(page)).toHaveCount(1);
    await expect(row(page, "Boutique Nour")).toContainText("Suspendu");
    await page.goBack();
    await expect(page).toHaveURL("/fr/clients");
    await expect(rows(page)).toHaveCount(5);

    await page.goto("/fr/clients?vue=suspended");
    await expect(chip(page, "Suspendus")).toHaveAttribute("aria-pressed", "true");
    await expect(rows(page)).toHaveCount(1);
    await page.getByRole("searchbox", { name: "Rechercher un client" }).fill("Amel");
    await expect(page.getByText("Aucun client.")).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
  });

test("DR12 A10: an agent with a money chip in the address gets every client; load more", async ({
  page,
}) => {
  const { fake } = await signIn(page, "agent", customersApi({ pageSize: 3 }));
  await page.goto("/fr/clients?vue=overdue");
  await expect(chip(page, "Tous")).toHaveAttribute("aria-pressed", "true");
  await expect(rows(page)).toHaveCount(3);
  await page.getByRole("button", { name: "Afficher plus" }).click();
  await expect(rows(page)).toHaveCount(5);
  expect(fake.calls.some((c) => c.search.includes("view="))).toBe(false);
});

test("DR12 A10: unavailable offers a retry, a 403 is no access", async ({ page }) => {
  let status: 500 | 403 | null = 500;
  const api = customersApi();
  await fakeApi(page, {
    me: me("operations"),
    handlers: [(call) => (status ? apiError(status, "INTERNAL_ERROR") : api.handler(call))],
  });
  await page.goto("/fr/clients");
  await expect(page.getByText("Impossible de charger les clients.")).toBeVisible();
  status = null;
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(rows(page)).toHaveCount(5);
  status = 403;
  await page.reload();
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
});

test("DR13 an agent adds a private customer: errors on their fields, then the new record", async ({
  page,
}) => {
  const { fake } = await signIn(page, "agent");
  await page.goto("/fr/clients");
  await page.getByRole("button", { name: "Ajouter un client" }).click();
  const dialog = page.getByRole("dialog", { name: "Ajouter un client" });
  await expect(dialog).toContainText("Rien n'est envoyé au client.");
  const add = dialog.getByRole("button", { name: "Ajouter", exact: true });
  await add.click();
  await expect(dialog.getByText("Indiquez le nom.")).toBeVisible();
  await expect(field(page, "Nom")).toBeFocused();
  await field(page, "Nom").fill("Karim S.");
  await field(page, "Téléphone").fill("22 333 444");
  await add.click();
  await expect(field(page, "Téléphone")).toHaveAccessibleDescription(
    /Un compte utilise déjà ce numéro\./,
  );
  await expect(field(page, "Téléphone")).toBeFocused();
  await field(page, "Téléphone").fill("55 111 222");
  await expect(dialog.getByText("Un compte utilise déjà ce numéro.")).toHaveCount(0);
  await field(page, "E-mail (facultatif)").fill("amel.b@example.tn");
  await add.click();
  await expect(field(page, "E-mail (facultatif)")).toHaveAccessibleDescription(
    /Un compte utilise déjà cet e-mail\./,
  );
  await field(page, "E-mail (facultatif)").fill("");
  await add.dblclick();
  await expect(page).toHaveURL(`/fr/clients/${NEW_ID}`);
  await expect(page.locator("main h1")).toHaveText("Karim S.");
  const posts = fake.calls.filter((c) => c.method === "POST");
  expect(posts).toHaveLength(3);
  expect(posts[2]!.body).toEqual({
    kind: "individual",
    name: "Karim S.",
    phone: "+21655111222",
    email: null,
    locale: "fr",
  });
});

test("DR13 R101: a lost answer says that the customer may be saved, and the list is read again once closed", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "agent");
  await cutAfterWrite(page, api, /\/v1\/customer-records$/);
  await page.goto("/fr/clients");
  await expect(rows(page)).toHaveCount(5);
  await page.getByRole("button", { name: "Ajouter un client" }).click();
  const dialog = page.getByRole("dialog", { name: "Ajouter un client" });
  await field(page, "Nom").fill("Karim S.");
  await field(page, "Téléphone").fill("55 111 222");
  await dialog.getByRole("button", { name: "Ajouter", exact: true }).click();
  await expect(dialog.getByRole("alert").last()).toHaveText(
    frCatalog.backoffice.hr.failures.unsure,
  );
  const reads = () =>
    fake.calls.filter((c) => c.method === "GET" && c.path === "/v1/customer-records").length;
  const before = reads();
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await expect.poll(reads).toBe(before + 1);
});

test("DR13 an admin adds a merchant with its contact", async ({ page }) => {
  const { fake } = await signIn(page, "admin");
  await page.goto("/fr/clients");
  await page.getByRole("button", { name: "Ajouter un client" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox", { name: "Type de client" }).selectOption("merchant");
  await field(page, "Raison sociale").fill("Épicerie Sana");
  await field(page, "Téléphone").fill("+216 55 999 888");
  await dialog.getByRole("button", { name: "Ajouter", exact: true }).click();
  await expect(dialog.getByText("Indiquez le nom du contact.")).toBeVisible();
  await field(page, "Nom du contact").fill("Sana M.");
  await field(page, "Matricule fiscal (facultatif)").fill("sans numéro");
  await field(page, "Adresse de facturation (facultatif)").fill(" 9 rue de Rome, 1001 Tunis ");
  await dialog.getByRole("combobox", { name: "Langue des messages" }).selectOption("ar");
  await dialog.getByRole("button", { name: "Ajouter", exact: true }).click();
  await expect(field(page, "Matricule fiscal (facultatif)")).toHaveAccessibleDescription(
    /au moins un chiffre/,
  );
  await expect(field(page, "Matricule fiscal (facultatif)")).toBeFocused();
  expect(fake.calls.filter((c) => c.method === "POST")).toEqual([]);
  await field(page, "Matricule fiscal (facultatif)").fill("9998887/D");
  await dialog.getByRole("button", { name: "Ajouter", exact: true }).click();
  await expect(page).toHaveURL(`/fr/clients/${NEW_ID}`);
  expect(fake.calls.find((c) => c.method === "POST")!.body).toEqual({
    kind: "merchant",
    name: "Épicerie Sana",
    contact_name: "Sana M.",
    phone: "+21655999888",
    email: null,
    tax_number: "9998887/D",
    billing_address: "9 rue de Rome, 1001 Tunis",
    locale: "ar",
  });
});

test("DR13 an operator adds a merchant with no tax number and no billing address", async ({
  page,
}) => {
  const { fake } = await signIn(page, "operations");
  await page.goto("/fr/clients");
  await page.getByRole("button", { name: "Ajouter un client" }).click();
  const dialog = page.getByRole("dialog");
  // A private customer has neither field.
  await expect(dialog.getByRole("textbox", { name: /Adresse de facturation/ })).toHaveCount(0);
  await dialog.getByRole("combobox", { name: "Type de client" }).selectOption("merchant");
  await field(page, "Raison sociale").fill("Épicerie Sana");
  await field(page, "Nom du contact").fill("Sana M.");
  await field(page, "Téléphone").fill("55 999 888");
  await dialog.getByRole("button", { name: "Ajouter", exact: true }).click();
  await expect(page).toHaveURL(`/fr/clients/${NEW_ID}`);
  expect(fake.calls.find((c) => c.method === "POST")!.body).toMatchObject({
    tax_number: null,
    billing_address: null,
  });
});

test("DR13 FIN-01 A11: an agent changes the billing address alone, clears it, and a bad tax number is not sent", async ({
  page,
}) => {
  const { fake } = await signIn(page, "agent");
  await page.goto(`/fr/clients/${YASMINE_ID}?onglet=adresses`);
  const billing = page.getByRole("region", { name: "Facturation" });
  await expect(billing).toContainText("1234567/A");
  await expect(billing).toContainText("45 avenue Habib Bourguiba, 1001 Tunis");
  const patches = () => fake.calls.filter((c) => c.method === "PATCH");
  const dialog = page.getByRole("dialog", { name: "Modifier le client" });
  const save = dialog.getByRole("button", { name: "Enregistrer" });
  const address = field(page, "Adresse de facturation (facultatif)");

  await page.getByRole("button", { name: "Modifier" }).click();
  await expect(address).toHaveValue("45 avenue Habib Bourguiba, 1001 Tunis");
  await expect(address).toHaveAccessibleDescription(/factures déjà émises ne changent pas/);
  await address.fill("2 rue du Lac, 1053 Tunis");
  await save.click();
  await expect(dialog).toBeHidden();
  await expect(billing).toContainText("2 rue du Lac, 1053 Tunis");
  expect(patches().map((c) => c.body)).toEqual([{ billing_address: "2 rue du Lac, 1053 Tunis" }]);

  await page.getByRole("button", { name: "Modifier" }).click();
  await address.fill("");
  await save.click();
  await expect(dialog).toBeHidden();
  await expect(billing).toContainText("Non renseigné");
  expect(patches().at(-1)!.body).toEqual({ billing_address: null });

  await page.getByRole("button", { name: "Modifier" }).click();
  await field(page, "Matricule fiscal (facultatif)").fill("MF_12");
  await save.click();
  await expect(field(page, "Matricule fiscal (facultatif)")).toHaveAccessibleDescription(
    /au moins un chiffre/,
  );
  await expect(field(page, "Matricule fiscal (facultatif)")).toBeFocused();
  expect(patches()).toHaveLength(2);
  expect(fake.unexpected).toEqual([]);
});

test("FIN-01 A11: a company with neither says so, a private customer has no billing block", async ({
  page,
}) => {
  const { fake } = await signIn(page, "customer_service");
  await page.goto(`/fr/clients/${NOUR_ID}?onglet=adresses`);
  const billing = page.getByRole("region", { name: "Facturation" });
  await expect(billing.getByText("Non renseigné")).toHaveCount(2);
  await page.goto(`/fr/clients/${AMEL_ID}?onglet=adresses`);
  await expect(page.getByRole("region", { name: "Adresses" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Facturation" })).toHaveCount(0);
  expect(fake.unexpected).toEqual([]);
});

test("DR13 A11: the head, and Modifier sends only what changed", async ({ page }) => {
  const { fake } = await signIn(page, "operations");
  await page.goto(`/fr/clients/${AMEL_ID}`);
  await expect(page.locator("main h1")).toHaveText("Amel B.");
  await expect(page.getByText(/Particulier · client depuis septembre 2026/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Appeler" })).toHaveAttribute(
    "href",
    "tel:+21622333444",
  );
  await page.getByRole("button", { name: "Modifier" }).click();
  const dialog = page.getByRole("dialog", { name: "Modifier le client" });
  await expect(field(page, "Téléphone")).toHaveValue("+216 22 333 444");
  await expect(dialog.getByRole("textbox", { name: /Matricule fiscal/ })).toHaveCount(0);
  await expect(dialog.getByRole("textbox", { name: /Adresse de facturation/ })).toHaveCount(0);
  await field(page, "Nom").fill("Amel Ben S.");
  await field(page, "Téléphone").fill("20 123 456");
  await dialog.getByRole("button", { name: "Enregistrer" }).click();
  await expect(field(page, "Téléphone")).toHaveAccessibleDescription(
    /Un compte utilise déjà ce numéro\./,
  );
  await field(page, "Téléphone").fill("22 333 444");
  await dialog.getByRole("button", { name: "Enregistrer" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Client mis à jour.")).toBeVisible();
  await expect(page.locator("main h1")).toHaveText("Amel Ben S.");
  expect(fake.calls.filter((c) => c.method === "PATCH").at(-1)!.body).toEqual({
    name: "Amel Ben S.",
  });
  // Nothing changed: no call.
  await page.getByRole("button", { name: "Modifier" }).click();
  await dialog.getByRole("button", { name: "Enregistrer" }).click();
  await expect(dialog).toBeHidden();
  expect(fake.calls.filter((c) => c.method === "PATCH")).toHaveLength(2);
});

test("DR13 A11: a phone in use stays locked, and a 409 rereads the record", async ({ page }) => {
  const locked = customerRecord({
    id: YASMINE_ID,
    name: "Boutique Yasmine",
    contact_locked: true,
    email_locked: true,
  });
  const free = customerRecord({ id: NOUR_ID, name: "Boutique Nour", phone: "+21650123112" });
  const api = customersApi({ records: [locked, free] });
  await signIn(page, "operations", api);
  await page.goto(`/fr/clients/${YASMINE_ID}`);
  await page.getByRole("button", { name: "Modifier" }).click();
  await expect(field(page, "Téléphone")).toBeDisabled();
  await expect(field(page, "Nom du contact")).toBeDisabled();
  await expect(field(page, "Téléphone")).toHaveAccessibleDescription(
    /Le client utilise son compte/,
  );
  await expect(field(page, "E-mail (facultatif)")).toBeDisabled();
  await expect(field(page, "E-mail (facultatif)")).toHaveAccessibleDescription(
    /sert à la connexion/,
  );
  await expect(field(page, "Raison sociale")).toBeEnabled();

  await page.goto(`/fr/clients/${NOUR_ID}`);
  await page.getByRole("button", { name: "Modifier" }).click();
  await field(page, "Téléphone").fill("55 000 111");
  // The person signed up meanwhile.
  free.contact_locked = true;
  api.state.refuse = {
    status: 409,
    body: {
      error: { code: "STATE_CONFLICT", fields: [{ name: "phone", reason: "accountActive" }] },
    },
  };
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Enregistrer" }).click();
  await expect(dialog.getByRole("alert")).toContainText("ce champ ne peut plus être modifié");
  await expect(field(page, "Téléphone")).toBeDisabled();
  await expect(field(page, "Téléphone")).toHaveValue("+216 50 123 112");
});

test("DR12 DR13 A11: a reader has no button, a closed record no Modifier, an unknown id", async ({
  page,
}) => {
  const api = customersApi({
    records: [
      customerRecord({
        id: AMEL_ID,
        kind: "individual",
        name: null,
        phone: null,
        status: "closed",
      }),
      customerRecord({ id: YASMINE_ID, name: "Boutique Yasmine" }),
    ],
  });
  await signIn(page, "management", api);
  await page.goto(`/fr/clients/${YASMINE_ID}`);
  await expect(page.locator("main h1")).toHaveText("Boutique Yasmine");
  await expect(page.getByRole("button", { name: "Modifier" })).toHaveCount(0);
  await page.goto(`/fr/clients/${AMEL_ID}`);
  await expect(page.locator("main h1")).toHaveText("Client sans nom");
  await expect(page.getByRole("link", { name: "Appeler" })).toHaveCount(0);
  await expect(page.locator("main").getByText("Fermé", { exact: true })).toBeVisible();
  await page.goto("/fr/clients/aa1d7c1e-0a52-4c0e-9b6a-1c1a1f5b9999");
  await expect(page.locator("main h1")).toHaveText("Client introuvable");
});

test("DR03 DR12 A11: the tabs live in the address, the orders are the customer's", async ({
  page,
}) => {
  const { fake } = await signIn(page, "agent");
  await page.goto(`/fr/clients/${YASMINE_ID}`);
  const tabs = page.getByRole("tablist", { name: "Rubriques de la fiche" }).getByRole("tab");
  await expect(tabs).toHaveText([
    "Commandes",
    "Commandes récurrentes",
    "Réclamations (1)",
    "Adresses et utilisateurs",
  ]);
  const table = page.getByRole("table", { name: "Commandes du client" });
  await expect(table.getByRole("link", { name: "FG-R9XT-4MLA" })).toHaveAttribute(
    "href",
    `/fr/commandes/${ITEMS[0]!.id}`,
  );
  await expect(table).toContainText("Rim A.");
  const asked = fake.calls.find((c) => c.path === "/v1/orders")!;
  expect(new URLSearchParams(asked.search).get("customer_record_id")).toBe(YASMINE_ID);
  // An agent reads no money: no tile of it and no such read.
  await expect(page.locator("main").getByText("Encours", { exact: true })).toHaveCount(0);
  await expect(page.locator("main").getByText("Chiffre d'affaires 30 j")).toHaveCount(0);
  await tabs.nth(3).click();
  await expect(page).toHaveURL(/onglet=adresses$/);
  await expect(page.getByRole("heading", { name: "Utilisateurs" })).toBeVisible();
  await expect(page.getByRole("link", { name: "+216 20 123 456" })).toBeVisible();
  await page.goBack();
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  await page.goForward();
  await page.reload();
  await expect(tabs.nth(3)).toHaveAttribute("aria-selected", "true");
  expect(fake.calls.filter((c) => /contracts|credit-balance|cod-/.test(c.path))).toEqual([]);
  expect(fake.unexpected).toEqual([]);
});

test("DR12 A11: the figures of a private customer", async ({ page }) => {
  await signIn(page, "accountant");
  await page.goto(`/fr/clients/${AMEL_ID}`);
  const tiles = page.getByRole("region", { name: "Chiffres clés" });
  await expect(tiles).toContainText("Commandes 30 j");
  await expect(tiles).toContainText("58,310");
  await expect(tiles).toContainText("TTC, hors annulées");
  await expect(tiles).toContainText("Solde impayé des retours");
  await expect(tiles).not.toContainText("COD");
  // No DR03: no orders, the invoices come first.
  await expect(page.getByRole("tab")).toHaveText([
    "Factures et règlements",
    "Réclamations (1)",
    "Adresses",
  ]);
  await page.getByRole("tab", { name: "Adresses" }).click();
  await expect(page.getByText("Lac 2, immeuble Omega")).toBeVisible();
});

test("BO-18 DR12 A11: whether a private customer agrees to offers, and since when", async ({
  page,
}) => {
  const { api } = await signIn(page, "customer_service");
  const amel = api.state.records.find((r) => r.id === AMEL_ID)!;
  const line = page.locator("main [data-offers]");
  for (const [offers, text] of [
    [AGREED, "Offres : accepte depuis le 21 décembre 2026"],
    [BY_ONE_CLICK, "Offres : refuse depuis le 4 novembre 2026 par le bouton de sa messagerie"],
    [BY_LINK, "Offres : refuse depuis le 12 octobre 2026 par le lien d'un message"],
    [{ ...BY_LINK, source: "profile" }, "Offres : refuse depuis le 12 octobre 2026"],
    [UNDATED, "Offres : accepte, date non enregistrée"],
    [NEVER, "Offres : pas d'accord donné"],
  ] as const) {
    amel.offers = offers;
    await page.goto(`/fr/clients/${AMEL_ID}`);
    await expect(line).toHaveText(text);
  }
});

test("BO-18 DR12 A11: each person of a company has their own answer", async ({ page }) => {
  await signIn(page, "customer_service");
  await page.goto(`/fr/clients/${YASMINE_ID}?onglet=adresses`);
  const people = page.getByRole("region", { name: "Utilisateurs" }).getByRole("listitem");
  await expect(people.locator("[data-offers]")).toHaveText([
    "Offres : accepte depuis le 21 décembre 2026",
    "Offres : refuse depuis le 4 novembre 2026 par le bouton de sa messagerie",
    "Offres : refuse depuis le 12 octobre 2026 par le lien d'un message",
    "Offres : accepte, date non enregistrée",
    "Offres : pas d'accord donné",
  ]);
  // The company itself has no answer of its own.
  await expect(page.locator("main [data-offers]")).toHaveCount(5);
});

for (const locale of [LOCALES[0], LOCALES[1]]) {
  for (const viewport of VIEWPORTS) {
    const shot = async (page: Page, name: string) => {
      const wanted = viewport.width === (locale.code === "fr" ? 1440 : 360);
      if (SHOTS && wanted)
        await page.screenshot({
          path: `${SHOTS}/${name}-${locale.code}-${viewport.width}.png`,
          fullPage: true,
        });
    };
    // One state, one test (CI8): the six in one test took 11 s of their 30.
    for (const [name, offers] of [
      ["agreed", AGREED],
      ["one-click", BY_ONE_CLICK],
      ["message-link", BY_LINK],
      ["undated", UNDATED],
      ["never", NEVER],
    ] as const)
      test(`BO-18 the offers line "${name}" in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const { api } = await signIn(page, "operations", customersApi(), [merchantApi().handler]);
        api.state.records.find((r) => r.id === AMEL_ID)!.offers = offers;
        // The addresses tab: the head and a short list.
        await page.goto(`/${locale.code}/clients/${AMEL_ID}?onglet=adresses`);
        await expect(page.getByText("Lac 2, immeuble Omega")).toBeVisible();
        await expect(page.locator("main [data-offers]")).toBeVisible();
        await settled(page);
        await checkPage(page, locale);
        await shot(page, name);
      });

    test(`BO-18 the offers lines of a company in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await signIn(page, "operations", customersApi(), [merchantApi().handler]);
      await page.goto(`/${locale.code}/clients/${YASMINE_ID}?onglet=adresses`);
      await expect(page.locator("main [data-offers]")).toHaveCount(5);
      await settled(page);
      await checkPage(page, locale);
      await shot(page, "company");
    });
  }
}

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`DR12 A10 and A11 in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      // An operator, on the addresses tab for the record: the orders tab has its own list.
      const { fake } = await signIn(page, "operations", customersApi(), [merchantApi().handler]);
      const shot = async (name: string) => {
        const phone = viewport.width === 360 && locale.code === "fr" && name === "a10";
        const wide = viewport.width === 1440 && locale.code !== "en";
        if (SHOTS && (phone || wide))
          await page.screenshot({
            path: `${SHOTS}/${name}-${phone ? "phone" : locale.code}.png`,
            fullPage: true,
          });
      };
      await page.goto(`/${locale.code}/clients`);
      await expect(rows(page)).toHaveCount(5);
      await checkPage(page, locale);
      await shot("a10");
      await page.goto(`/${locale.code}/clients/${AMEL_ID}`);
      await expect(page.locator("main tbody tr")).toHaveCount(ITEMS.length);
      await settled(page);
      await checkPage(page, locale);
      // A company: four tiles and seven tabs.
      await page.goto(`/${locale.code}/clients/${YASMINE_ID}`);
      await expect(page.locator("main tbody tr")).toHaveCount(ITEMS.length);
      await settled(page);
      await checkPage(page, locale);
      await shot("a11");
      await page.goto(`/${locale.code}/clients/${AMEL_ID}?onglet=adresses`);
      await expect(page.getByText("Lac 2, immeuble Omega")).toBeVisible();
      await checkPage(page, locale);
      expect(fake.unexpected).toEqual([]);
    });
  }
}

for (const [locale, t] of [
  [
    LOCALES[1],
    {
      add: "إضافة عميل",
      create: "إضافة",
      missing: "أدخل الاسم.",
      edit: "تعديل",
      company: "الاسم الاجتماعي",
      save: "حفظ",
    },
  ],
  [
    LOCALES[2],
    {
      add: "Add a customer",
      create: "Add",
      missing: "Enter the name.",
      edit: "Edit",
      company: "Legal name",
      save: "Save",
    },
  ],
] as const) {
  test(`DR13 the two dialogs at 360 px in ${locale.code} with errors: no horizontal scroll, axe`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await signIn(page, "operations");
    await page.goto(`/${locale.code}/clients`);
    await page.getByRole("button", { name: t.add }).click();
    await page.getByRole("dialog").getByRole("button", { name: t.create, exact: true }).click();
    await expect(page.getByText(t.missing)).toBeVisible();
    await checkPage(page, locale);
    await page.goto(`/${locale.code}/clients/${YASMINE_ID}`);
    await page.getByRole("button", { name: t.edit }).click();
    await page.getByRole("dialog").getByRole("textbox", { name: t.company }).fill("");
    await page.getByRole("dialog").getByRole("button", { name: t.save }).click();
    await expect(page.getByText(t.missing)).toBeVisible();
    await checkPage(page, locale);
  });
}

const head = (page: Page) => page.locator("main");
const suspendButton = (page: Page) => page.getByRole("button", { name: "Suspendre", exact: true });
const reopenButton = (page: Page) => page.getByRole("button", { name: "Rouvrir", exact: true });
const steps = (calls: { method: string; path: string }[]) =>
  calls.filter((c) => c.method === "POST" && /\/(suspend|reopen)$/.test(c.path));

test("DR13 A11: suspend with a required reason, then reopen", async ({ page }) => {
  const { fake } = await signIn(page, "agent");
  await page.goto(`/fr/clients/${AMEL_ID}`);
  await expect(head(page).getByText("Actif", { exact: true })).toBeVisible();
  await suspendButton(page).click();
  const dialog = page.getByRole("dialog", { name: "Suspendre le client" });
  await expect(dialog).toContainText("ni sur le site, ni par téléphone, ni par fichier");
  await expect(dialog).toContainText("Les commandes déjà passées continuent");
  await expect(dialog).toContainText("Il n'est pas prévenu");
  await expect(field(page, "Motif")).toBeFocused();
  const reason = field(page, "Motif");
  await expect(reason).toHaveAttribute("maxlength", "500");
  await expect(reason).toHaveAccessibleDescription(/ni nom ni numéro de téléphone/);
  // Only spaces is blank: no call.
  await reason.fill("   ");
  await dialog.getByRole("button", { name: "Suspendre" }).click();
  await expect(reason).toHaveAccessibleDescription(/Indiquez le motif\./);
  expect(steps(fake.calls)).toEqual([]);

  await reason.fill("  Colis refusés à répétition ");
  await dialog.getByRole("button", { name: "Suspendre" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Client suspendu.")).toBeVisible();
  await expect(head(page).getByText("Suspendu", { exact: true })).toBeVisible();
  await expect(head(page).getByText("Actif", { exact: true })).toHaveCount(0);
  // 23:30 UTC is the next day in Tunis.
  await expect(head(page).getByText(/Suspendu le/)).toContainText("21");
  await expect(head(page).getByText("Colis refusés à répétition")).toBeVisible();
  expect(steps(fake.calls)[0]).toMatchObject({
    path: `/v1/customer-records/${AMEL_ID}/suspend`,
    body: { reason: "Colis refusés à répétition" },
  });

  await reopenButton(page).click();
  const reopen = page.getByRole("dialog", { name: "Rouvrir le client" });
  await expect(field(page, "Motif")).toHaveValue("");
  await field(page, "Motif").fill("Situation réglée");
  await reopen.getByRole("button", { name: "Rouvrir" }).click();
  await expect(reopen).toBeHidden();
  await expect(page.getByText("Client rouvert.")).toBeVisible();
  await expect(head(page).getByText("Actif", { exact: true })).toBeVisible();
  await expect(head(page).getByText(/Suspendu/)).toHaveCount(0);
  await expect(suspendButton(page)).toBeVisible();
  expect(steps(fake.calls)[1]).toMatchObject({
    path: `/v1/customer-records/${AMEL_ID}/reopen`,
    body: { reason: "Situation réglée" },
  });
  expect(fake.unexpected).toEqual([]);
});

test("DR13 A11: a failure keeps the dialog and the text, a 409 rereads the record", async ({
  page,
}) => {
  const api = customersApi();
  await signIn(page, "operations", api);
  await page.goto(`/fr/clients/${AMEL_ID}`);
  await suspendButton(page).click();
  const dialog = page.getByRole("dialog");
  await field(page, "Motif").fill("Impayés");
  api.state.refuse = { status: 500, body: {} };
  await dialog.getByRole("button", { name: "Suspendre" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Le service ne répond pas");
  await expect(field(page, "Motif")).toHaveValue("Impayés");

  // Someone else did it meanwhile.
  api.state.refuse = null;
  api.state.records.find((r) => r.id === AMEL_ID)!.suspension = {
    reason: "Autre motif",
    suspended_at: "2026-12-19T09:00:00Z",
  };
  await dialog.getByRole("button", { name: "Suspendre" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Ce client est déjà suspendu.")).toBeVisible();
  await expect(page.getByText("Autre motif")).toBeVisible();

  await reopenButton(page).click();
  await field(page, "Motif").fill("Réglé");
  api.state.records.find((r) => r.id === AMEL_ID)!.suspension = null;
  await dialog.getByRole("button", { name: "Rouvrir" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Ce client n'est plus suspendu.")).toBeVisible();
  await expect(suspendButton(page)).toBeVisible();
});

test("DR13 A11: a reader sees why, and has no button; a closed record has none", async ({
  page,
}) => {
  const api = customersApi({
    records: [
      customerRecord({
        id: YASMINE_ID,
        name: "Boutique Yasmine",
        suspension: { reason: "Impayés répétés", suspended_at: "2026-12-20T09:00:00Z" },
      }),
      customerRecord({ id: NOUR_ID, name: "Boutique Nour", status: "closed" }),
    ],
  });
  await signIn(page, "customer_service", api);
  await page.goto(`/fr/clients/${YASMINE_ID}`);
  await expect(head(page).getByText("Suspendu", { exact: true })).toBeVisible();
  await expect(page.getByText("Impayés répétés")).toBeVisible();
  await expect(reopenButton(page)).toHaveCount(0);
  await expect(suspendButton(page)).toHaveCount(0);

  const context = page.context();
  const admin = await context.newPage();
  await signIn(admin, "admin", api);
  await admin.goto(`/fr/clients/${NOUR_ID}`);
  await expect(admin.locator("main h1")).toHaveText("Boutique Nour");
  await expect(suspendButton(admin)).toHaveCount(0);
  await expect(reopenButton(admin)).toHaveCount(0);
});

test("DR13 A11: A10 says which customer is suspended", async ({ page }) => {
  const api = customersApi();
  api.state.records.find((r) => r.id === YASMINE_ID)!.suspension = {
    reason: "Impayés",
    suspended_at: "2026-12-20T09:00:00Z",
  };
  await signIn(page, "operations", api);
  await page.goto("/fr/clients");
  await expect(row(page, "Boutique Yasmine").getByText("Suspendu", { exact: true })).toBeVisible();
  await expect(row(page, "Maison Rim").getByText("Suspendu")).toHaveCount(0);
});

for (const [locale, t] of [
  [
    LOCALES[1],
    {
      suspend: "إيقاف",
      missing: "أدخل السبب.",
      reason: "السبب",
      done: "تم إيقاف العميل.",
      reopen: "إعادة التفعيل",
    },
  ],
  [
    LOCALES[2],
    {
      suspend: "Suspend",
      missing: "Enter the reason.",
      reason: "Reason",
      done: "Customer suspended.",
      reopen: "Reopen",
    },
  ],
] as const) {
  test(`DR13 A11: suspended record and its dialogs at 360 px in ${locale.code}: no horizontal scroll, axe`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await signIn(page, "operations", customersApi(), [merchantApi().handler]);
    await page.goto(`/${locale.code}/clients/${YASMINE_ID}`);
    await page.getByRole("button", { name: t.suspend, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: t.suspend, exact: true }).click();
    await expect(dialog.getByText(t.missing)).toBeVisible();
    await checkPage(page, locale);
    await dialog.getByRole("textbox", { name: t.reason }).fill("سبب تجريبي");
    await dialog.getByRole("button", { name: t.suspend, exact: true }).click();
    await expect(page.getByText(t.done)).toBeVisible();
    await settled(page);
    await checkPage(page, locale);
    await page.getByRole("button", { name: t.reopen, exact: true }).click();
    await expect(dialog).toBeVisible();
    await checkPage(page, locale);
  });
}

// QH2 (R105): an admin closes the account of a person removed from a company.
const FORMER = [
  {
    account_id: "bb2e8d2f-1b63-4d1f-8c7b-2d2b2a6c1b01",
    name: "Walid H.",
    phone: "+21620111222",
    email: "walid.h@example.tn",
    removed_at: "2026-12-20T23:30:00Z",
  },
  {
    account_id: "bb2e8d2f-1b63-4d1f-8c7b-2d2b2a6c1b02",
    name: null,
    phone: "+21620333444",
    email: null,
    removed_at: "2026-11-02T10:00:00Z",
  },
];
const PLACES = `/clients/${YASMINE_ID}?onglet=adresses`;
function withFormer() {
  const api = customersApi();
  api.state.records.find((r) => r.id === YASMINE_ID)!.former_members = structuredClone(FORMER);
  return api;
}
const closes = (calls: { method: string; path: string }[]) =>
  calls.filter((c) => c.method === "POST" && c.path.endsWith("/close"));
const reads = (calls: { method: string; path: string }[]) =>
  calls.filter((c) => c.method === "GET" && c.path === `/v1/customer-records/${YASMINE_ID}`).length;
const formerSection = (page: Page) => page.getByRole("region", { name: "Anciens membres" });
const openClose = (page: Page) =>
  page.getByRole("button", { name: "Fermer le compte de Walid H." }).click();

test("QH2 A11: an admin sees the former members and closes an account, the box required", async ({
  page,
}) => {
  const api = withFormer();
  const { fake } = await signIn(page, "admin", api, [merchantApi().handler]);
  await page.goto(`/fr${PLACES}`);
  const section = formerSection(page);
  await expect(section).toContainText("ils ne peuvent plus se connecter");
  await expect(section.getByRole("listitem")).toHaveCount(2);
  const first = section.getByRole("listitem").first();
  await expect(first).toContainText("Walid H.");
  await expect(first).toContainText("+216 20 111 222");
  await expect(first).toContainText("walid.h@example.tn");
  // 23:30 UTC is the next day in Tunis.
  await expect(first).toContainText(/retiré le\s+21/);
  await expect(section.getByRole("listitem").nth(1)).toContainText("–");

  await openClose(page);
  const dialog = page.getByRole("dialog", { name: "Fermer le compte de Walid H. ?" });
  await expect(dialog).toContainText("effacés définitivement");
  await expect(dialog).toContainText("Les commandes et les factures restent");
  await expect(dialog.getByRole("button", { name: "Annuler" })).toBeFocused();
  const box = dialog.getByRole("checkbox", {
    name: "La personne a demandé la fermeture de son compte.",
  });
  await expect(box).toHaveAttribute("required", "");
  await dialog.getByRole("button", { name: "Fermer définitivement" }).click();
  await expect(box).toHaveAttribute("aria-invalid", "true");
  await expect(box).toHaveAccessibleDescription(/Cochez cette case/);
  expect(closes(fake.calls)).toEqual([]);

  await box.check();
  await dialog.getByRole("button", { name: "Fermer définitivement" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Compte fermé.", { exact: true })).toBeVisible();
  await expect(section.getByRole("listitem")).toHaveCount(1);
  await expect(page.getByText("Walid H.")).toHaveCount(0);
  // The opening button left with the row: the focus is on what the step said, not on the page.
  await expect(page.locator(":focus")).toHaveText("Compte fermé.");
  expect(closes(fake.calls).map((c) => c.path)).toEqual([
    `/v1/customer-records/${YASMINE_ID}/former-members/${FORMER[0]!.account_id}/close`,
  ]);
  expect(fake.unexpected).toEqual([]);
});

test("QH2 A11: cancel sends nothing and the box starts unticked again", async ({ page }) => {
  const { fake } = await signIn(page, "admin", withFormer(), [merchantApi().handler]);
  await page.goto(`/fr${PLACES}`);
  await openClose(page);
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await expect(dialog).toBeHidden();
  await openClose(page);
  await expect(dialog.getByRole("checkbox")).not.toBeChecked();
  expect(closes(fake.calls)).toEqual([]);
  // Nothing was sent, so nothing to read again.
  expect(reads(fake.calls)).toBe(1);
});

test("QH2 A11: nothing for the other roles, nor with nobody removed", async ({ browser }) => {
  for (const role of ["operations", "agent", "accountant", "customer_service", "management"]) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await signIn(page, role, withFormer(), [merchantApi().handler]);
    await page.goto(`/fr${PLACES}`);
    await expect(page.getByRole("heading", { name: "Utilisateurs" })).toBeVisible();
    await expect(formerSection(page), role).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Fermer le compte/ }), role).toHaveCount(0);
    await context.close();
  }
  const page = await browser.newPage();
  await signIn(page, "admin", customersApi(), [merchantApi().handler]);
  await page.goto(`/fr${PLACES}`);
  await expect(page.getByRole("heading", { name: "Utilisateurs" })).toBeVisible();
  await expect(formerSection(page)).toHaveCount(0);
  await page.close();
});

const conflict = (field: string, reason: string) => ({
  status: 409,
  body: {
    error: {
      code: "STATE_CONFLICT",
      message: "SERVER TEXT, never shown",
      fields: [{ name: field, reason }],
      trace_id: "tr-e2e",
    },
  },
});
async function confirmClose(page: Page) {
  await openClose(page);
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Fermer définitivement" }).click();
  return dialog;
}

for (const [field, reason, text] of [
  ["orders", "activeOrder", "Une livraison commandée par cette personne est encore en cours."],
  ["amount_due", "amountDue", "Cette personne doit encore un montant."],
  ["claims", "openClaim", "Une réclamation ouverte par cette personne n'est pas résolue."],
] as const) {
  test(`QH2 A11: the ${reason} refusal keeps the dialog and says why`, async ({ page }) => {
    const api = withFormer();
    api.state.refuse = conflict(field, reason);
    await signIn(page, "admin", api, [merchantApi().handler]);
    await page.goto(`/fr${PLACES}`);
    const dialog = await confirmClose(page);
    await expect(dialog.getByRole("alert")).toContainText(text);
    await expect(dialog.getByRole("checkbox")).toBeChecked();
  });
}

for (const [reason, text] of [
  ["closed", "Ce compte est déjà fermé."],
  ["stillMember", "Cette personne est de nouveau membre d'une entreprise."],
] as const) {
  test(`QH2 A11: ${reason} closes the dialog with a warning and rereads`, async ({ page }) => {
    const api = withFormer();
    api.state.refuse = conflict("account_id", reason);
    const { fake } = await signIn(page, "admin", api, [merchantApi().handler]);
    await page.goto(`/fr${PLACES}`);
    const dialog = await confirmClose(page);
    await expect(dialog).toBeHidden();
    await expect(page.getByText(text)).toBeVisible();
    await expect(page.locator(":focus")).toContainText(text);
    // The record is read again.
    await expect.poll(() => reads(fake.calls)).toBe(2);
  });
}

test("QH2 A11: a lost answer keeps the dialog; the retry finds the account closed", async ({
  page,
}) => {
  const api = withFormer();
  api.state.refuse = "abort";
  const { fake } = await signIn(page, "admin", api, [merchantApi().handler]);
  await page.goto(`/fr${PLACES}`);
  const dialog = await confirmClose(page);
  await expect(dialog.getByRole("alert")).toContainText("Le service ne répond pas");
  await expect(dialog.getByRole("checkbox")).toBeChecked();
  api.state.refuse = conflict("account_id", "closed");
  await dialog.getByRole("button", { name: "Fermer définitivement" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Ce compte est déjà fermé.")).toBeVisible();
  expect(closes(fake.calls)).toHaveLength(2);
});

for (const dismiss of ["Annuler", "Escape"] as const) {
  test(`QH2 A11: dismissed with ${dismiss} after a lost answer, the record is read again, with no notice`, async ({
    page,
  }) => {
    const api = withFormer();
    api.state.refuse = "abort";
    const { fake } = await signIn(page, "admin", api, [merchantApi().handler]);
    await page.goto(`/fr${PLACES}`);
    const dialog = await confirmClose(page);
    await expect(dialog.getByRole("alert")).toContainText("Le service ne répond pas");
    expect(reads(fake.calls)).toBe(1);
    // The server had closed the account before the answer was lost.
    const record = api.state.records.find((r) => r.id === YASMINE_ID)!;
    record.former_members = record.former_members!.slice(1);
    if (dismiss === "Escape") await page.keyboard.press("Escape");
    else await dialog.getByRole("button", { name: dismiss }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => reads(fake.calls)).toBe(2);
    await expect(formerSection(page).getByRole("listitem")).toHaveCount(1);
    await expect(page.getByText("Walid H.")).toHaveCount(0);
    await expect(page.getByText("Compte fermé.")).toHaveCount(0);
  });
}

const CLOSING = {
  fr: {
    title: "Anciens membres",
    close: "Fermer le compte de Walid H.",
    confirm: "Fermer définitivement",
  },
  ar: { title: "الأعضاء السابقون", close: "إغلاق الحساب: Walid H.", confirm: "إغلاق نهائي" },
  en: {
    title: "Former members",
    close: "Close the account of Walid H.",
    confirm: "Close for good",
  },
};
for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`QH2 A11 in ${locale.code} at ${viewport.width}px: the section and the dialog, no horizontal scroll, axe`, async ({
      page,
    }) => {
      const t = CLOSING[locale.code];
      await page.setViewportSize(viewport);
      await signIn(page, "admin", withFormer(), [merchantApi().handler]);
      const shot = async (name: string) => {
        if (!SHOTS || locale.code === "en") return;
        for (const theme of locale.code === "fr" ? ["light", "dark"] : ["light"]) {
          await page.emulateMedia({ colorScheme: theme as "light" | "dark" });
          await page.screenshot({
            path: `${SHOTS}/a11-${name}-${locale.code}-${viewport.width}${theme === "dark" ? "-dark" : ""}.png`,
            fullPage: true,
          });
        }
        await page.emulateMedia({ colorScheme: "light" });
      };
      await page.goto(`/${locale.code}${PLACES}`);
      await expect(page.getByRole("region", { name: t.title })).toBeVisible();
      await settled(page);
      await checkPage(page, locale);
      await shot("tab");
      await page.getByRole("button", { name: t.close }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: t.confirm }).click();
      await checkPage(page, locale);
      await dialog.getByRole("checkbox").check();
      await checkPage(page, locale);
      await shot("dialog");
    });
  }
}

// BO-10: the tabs "Factures et règlements" and "Réclamations" of A11.
const NOW = new Date("2026-12-22T11:00:00Z");
const tabsOf = (page: Page) => page.getByRole("tablist").getByRole("tab");
const listReads = (calls: { path: string; search: string }[], path: string) =>
  calls.filter((c) => c.path === path).map((c) => new URLSearchParams(c.search));
const invoiceTable = (page: Page) => page.getByRole("table", { name: "Liste des factures" });
const paymentTable = (page: Page) => page.getByRole("table", { name: "Règlements du client" });
const claimRows = (page: Page) => page.locator("main tr[data-ticket]");
const claimChips = (page: Page) =>
  page.getByRole("group", { name: "Vues des réclamations" }).getByRole("button");

test("BO-10 DR25 DR26 A11: which tabs each role has, and which lists it reads", async ({
  browser,
}) => {
  const all = [
    "Commandes",
    "Commandes récurrentes",
    "Factures et règlements",
    "Réclamations (1)",
    "Adresses et utilisateurs",
    "Conditions",
    "Reversements",
  ];
  const cases = [
    { role: "management", tabs: all.slice(2), invoices: true, payments: false },
    { role: "operations", tabs: all, invoices: true, payments: false },
    {
      role: "agent",
      tabs: ["Commandes", "Commandes récurrentes", "Réclamations (1)", "Adresses et utilisateurs"],
      invoices: false,
      payments: false,
    },
    { role: "customer_service", tabs: all.slice(0, 5), invoices: true, payments: false },
    { role: "accountant", tabs: all.slice(2), invoices: true, payments: true },
    { role: "admin", tabs: all, invoices: true, payments: false },
  ];
  for (const c of cases) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const { fake } = await signIn(page, c.role, customersApi(), [merchantApi().handler]);
    await page.clock.setFixedTime(NOW);
    await page.goto(`/fr/clients/${YASMINE_ID}`);
    await expect(tabsOf(page).filter({ hasText: "Réclamations (1)" })).toHaveCount(1);
    await expect(tabsOf(page), c.role).toHaveText(c.tabs);
    await expect(tabsOf(page).filter({ hasText: "Factures" })).toHaveCount(c.invoices ? 1 : 0);
    // An asked tab the role does not have opens its first one.
    await page.goto(`/fr/clients/${YASMINE_ID}?onglet=factures`);
    if (c.invoices) {
      await expect(invoiceTable(page)).toContainText("FAC-2026-0000012");
      await expect(paymentTable(page)).toHaveCount(c.payments ? 1 : 0);
    } else await expect(tabsOf(page).first()).toHaveAttribute("aria-selected", "true");
    await settled(page);
    expect(listReads(fake.calls, "/v1/invoices").length > 0, c.role).toBe(c.invoices);
    expect(listReads(fake.calls, "/v1/payments").length > 0, c.role).toBe(c.payments);
    // The count: a read of one claim each time the page opens.
    expect(listReads(fake.calls, "/v1/tickets/queue").map(String), c.role).toEqual(
      Array(2).fill(`view=open&customer_record_id=${YASMINE_ID}&limit=1`),
    );
    for (const query of [
      ...listReads(fake.calls, "/v1/invoices"),
      ...listReads(fake.calls, "/v1/payments"),
    ])
      expect(query.get("customer_record_id")).toBe(YASMINE_ID);
    expect(fake.unexpected, c.role).toEqual([]);
    await context.close();
  }
});

test("BO-10 DR25 DR26 A11: the customer's invoices and payments, with their links, no total", async ({
  page,
}) => {
  const api = customersApi({ pageSize: 1 });
  await signIn(page, "accountant", api, [merchantApi().handler]);
  await page.goto(`/fr/clients/${YASMINE_ID}`);
  const invoices = page.getByRole("region", { name: "Factures", exact: true });
  await expect(invoices.locator("tbody tr")).toHaveCount(1);
  await expect(invoiceTable(page).getByRole("columnheader", { name: "Client" })).toHaveCount(0);
  await expect(invoices.getByRole("link", { name: /FAC-2026-0000012/ }).first()).toHaveAttribute(
    "href",
    `/fr/factures/${api.state.invoices[0]!.id}`,
  );
  await invoices.getByRole("button", { name: "Afficher plus" }).click();
  await expect(invoices.locator("tbody tr")).toHaveCount(2);
  await expect(invoices).not.toContainText("FAC-2026-0000011");

  const payments = page.getByRole("region", { name: "Règlements", exact: true });
  await payments.getByRole("button", { name: "Afficher plus" }).click();
  await expect(payments.locator("tbody tr")).toHaveCount(2);
  await expect(payments.getByRole("link", { name: /FAC-2026-0000010/ })).toHaveAttribute(
    "href",
    `/fr/factures/${api.state.payments[0]!.invoice_id}`,
  );
  await expect(payments).toContainText("Motif : Chèque impayé");
  await expect(payments).not.toContainText("ESP-1");
  await expect(payments.getByRole("button", { name: /Annuler/ })).toHaveCount(0);
  await expect(payments.getByRole("link", { name: "Tous les règlements" })).toHaveAttribute(
    "href",
    "/fr/reglements",
  );
  // DR02: no figure of the company.
  await expect(page.getByRole("tabpanel")).not.toContainText("Total des");
});

test("BO-10 DR21 A11: the claims views, their counts, the address, Back and reload", async ({
  page,
}) => {
  const { fake } = await signIn(page, "operations", customersApi(), [merchantApi().handler]);
  await page.clock.setFixedTime(NOW);
  await page.goto(`/fr/clients/${YASMINE_ID}`);
  await tabsOf(page).filter({ hasText: "Réclamations" }).click();
  await expect(page).toHaveURL(/\?onglet=reclamations$/);
  await expect(claimChips(page)).toHaveText(["Ouvertes (1)", "Résolues (1)", "Archivées"]);
  await expect(claimRows(page)).toHaveCount(1);
  await expect(claimRows(page)).toContainText("T-2041");
  await expect(claimRows(page)).toContainText("21 décembre 2026");
  await expect(page.getByRole("columnheader", { name: "Ouverte le" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Client" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /T-2041/ })).toHaveAttribute(
    "href",
    "/fr/reclamations/T-2041",
  );
  await claimChips(page).nth(1).click();
  await expect(page).toHaveURL(/\?onglet=reclamations&vue=resolved$/);
  await expect(claimRows(page)).toContainText("T-1990");
  await claimChips(page).nth(2).click();
  await expect(page).toHaveURL(/vue=archived$/);
  await expect(page.getByText("Aucune réclamation dans cette vue.")).toBeVisible();
  await expect(claimChips(page).nth(0)).toHaveText("Ouvertes (1)");
  await page.goBack();
  await expect(claimChips(page).nth(1)).toHaveAttribute("aria-pressed", "true");
  await expect(claimRows(page)).toContainText("T-1990");
  await page.reload();
  await expect(claimChips(page).nth(1)).toHaveAttribute("aria-pressed", "true");
  await expect(tabsOf(page).filter({ hasText: "Réclamations (1)" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  // Leaving the tab drops the view; the count stays.
  await page.getByRole("tab", { name: "Commandes", exact: true }).click();
  await expect(page).toHaveURL(/\?onglet=commandes$/);
  await expect(tabsOf(page).filter({ hasText: "Réclamations (1)" })).toBeVisible();
  // Opened on the claims tab: its own reads give the count, none of one claim.
  expect(listReads(fake.calls, "/v1/tickets/queue").filter((q) => q.has("limit"))).toHaveLength(1);
  for (const query of listReads(fake.calls, "/v1/tickets/queue"))
    expect(query.get("customer_record_id")).toBe(YASMINE_ID);
  expect(fake.unexpected).toEqual([]);
});

test("BO-10 A11: a list that fails or is refused offers a retry; empty lists say so", async ({
  page,
}) => {
  const api = customersApi();
  api.state.listReply = apiError(500, "INTERNAL_ERROR");
  await signIn(page, "accountant", api, [merchantApi().handler]);
  await page.goto(`/fr/clients/${YASMINE_ID}`);
  await expect(page.getByText("Impossible de charger les factures.")).toBeVisible();
  await expect(page.getByText("Impossible de charger les règlements.")).toBeVisible();
  // No count while the read failed.
  await expect(tabsOf(page).filter({ hasText: "Réclamations" })).toHaveText("Réclamations");
  api.state.listReply = apiError(403, "FORBIDDEN");
  await page.getByRole("button", { name: "Réessayer" }).first().click();
  await expect(page.getByText("Impossible de charger les factures.")).toBeVisible();
  await expect(page.locator("main h1")).toHaveText("Boutique Yasmine");
  await tabsOf(page).filter({ hasText: "Réclamations" }).click();
  await expect(page.getByText("Impossible de charger les réclamations.")).toBeVisible();
  api.state.listReply = null;
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(claimRows(page)).toHaveCount(1);
  await expect(tabsOf(page).filter({ hasText: "Réclamations" })).toHaveText("Réclamations (1)");

  api.state.invoices = [];
  api.state.payments = [];
  api.state.claims = [];
  await page.goto(`/fr/clients/${YASMINE_ID}?onglet=factures`);
  await expect(page.getByText("Aucune facture.")).toBeVisible();
  await expect(page.getByText("Aucun règlement.")).toBeVisible();
  await expect(tabsOf(page).filter({ hasText: "Réclamations" })).toHaveText("Réclamations (0)");
  await tabsOf(page).filter({ hasText: "Réclamations" }).click();
  await expect(page.getByText("Aucune réclamation dans cette vue.")).toBeVisible();
});

test("BO-10 A11: the claims tab left before it could count: the count is read then", async ({
  page,
}) => {
  const api = customersApi();
  api.state.listReply = apiError(500, "INTERNAL_ERROR");
  await signIn(page, "operations", api, [merchantApi().handler]);
  await page.goto(`/fr/clients/${YASMINE_ID}?onglet=reclamations`);
  await expect(page.getByText("Impossible de charger les réclamations.")).toBeVisible();
  api.state.listReply = null;
  await page.getByRole("tab", { name: "Commandes", exact: true }).click();
  await expect(tabsOf(page).filter({ hasText: "Réclamations" })).toHaveText("Réclamations (1)");
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    for (const tab of ["factures", "reclamations"]) {
      test(`BO-10 A11 ${tab} in ${locale.code} at ${viewport.width}px: no horizontal scroll, no cut column, axe`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        // The accountant sees both cards of the invoices tab.
        const role = tab === "factures" ? "accountant" : "operations";
        const { fake } = await signIn(page, role, customersApi(), [merchantApi().handler]);
        await page.clock.setFixedTime(NOW);
        await page.goto(`/${locale.code}/clients/${YASMINE_ID}?onglet=${tab}`);
        await expect(page.locator("main tbody tr").first()).toBeVisible();
        await settled(page);
        for (const theme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme: theme });
          await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
          await checkPage(page, locale);
          // No table is wider than its box.
          const cut = await page
            .locator("main table")
            .evaluateAll((tables) =>
              tables.map((table) => table.scrollWidth - table.parentElement!.clientWidth),
            );
          expect(Math.max(...cut), "table wider than its box, in px").toBeLessThanOrEqual(0);
          if (SHOTS)
            await page.screenshot({
              path: `${SHOTS}/zb2-${tab}-${locale.code}-${viewport.width}-${theme}.png`,
              fullPage: true,
            });
        }
        expect(fake.unexpected).toEqual([]);
      });
    }
  }
}

// CMD-11 BO-10 DR03: the recurring orders of a customer, read only.

const RECURRING = `/clients/${YASMINE_ID}?onglet=recurrentes`;
const recurringTable = (page: Page) =>
  page.getByRole("table", { name: "Commandes récurrentes du client" });
const recurringRows = (page: Page) => page.locator("main tr[data-recurring]");
const recurringCalls = (fake: Awaited<ReturnType<typeof signIn>>["fake"]) =>
  fake.calls.filter((c) => c.path === "/v1/recurring-orders");
const viewChip = (page: Page, name: string) =>
  page
    .getByRole("group", { name: "Filtrer les commandes récurrentes" })
    .getByRole("button", { name });

test("CMD-11 BO-10 DR03 A11: the tab is for the roles that read orders, and only for them", async ({
  browser,
}) => {
  const cases = [
    { role: "operations", tab: true },
    { role: "agent", tab: true },
    { role: "customer_service", tab: true },
    { role: "admin", tab: true },
    { role: "management", tab: false },
    { role: "accountant", tab: false },
  ];
  for (const c of cases) {
    for (const id of [YASMINE_ID, AMEL_ID]) {
      const context = await browser.newContext();
      const page = await context.newPage();
      const { fake } = await signIn(page, c.role, customersApi(), [merchantApi().handler]);
      await page.goto(`/fr/clients/${id}?onglet=recurrentes`);
      const tab = page.getByRole("tab", { name: "Commandes récurrentes" });
      await expect(page.getByRole("tab").first()).toBeVisible();
      await expect(tab, c.role).toHaveCount(c.tab ? 1 : 0);
      if (c.tab) {
        await expect(tab).toHaveAttribute("aria-selected", "true");
        await expect(page.getByRole("tab").nth(1)).toHaveText("Commandes récurrentes");
        await expect.poll(() => recurringCalls(fake).length).toBe(1);
        expect(new URLSearchParams(recurringCalls(fake)[0]!.search).get("customer_record_id")).toBe(
          id,
        );
      }
      await settled(page);
      if (!c.tab) expect(recurringCalls(fake), c.role).toEqual([]);
      expect(fake.unexpected, c.role).toEqual([]);
      await context.close();
    }
  }
});

test("CMD-11 BO-10 DR03 A11: the columns, the waiting days and their reasons, no write", async ({
  page,
}) => {
  const { fake } = await signIn(page, "operations", customersApi(), [merchantApi().handler]);
  await page.goto(`/fr${RECURRING}`);
  const table = recurringTable(page);
  await expect(table.getByRole("columnheader")).toHaveText([
    "Commande d'origine",
    "Rythme",
    "Prochain passage",
    "Dernière commande passée",
    "Prix convenu",
    "État",
  ]);
  await expect(recurringRows(page)).toHaveCount(3);
  const first = recurringRows(page).nth(0);
  await expect(first.getByRole("link", { name: "FG-R9XT-4MLA" })).toHaveAttribute(
    "href",
    `/fr/commandes/${recurringOfYasmine()[0]!.source_order_id}`,
  );
  await expect(first).toContainText("Rim A.");
  await expect(first).toContainText("Lundi, Mercredi");
  await expect(first).toContainText("De 09\u00a0h\u00a000 à 11\u00a0h\u00a000");
  await expect(first).toContainText("lundi 28 décembre");
  await expect(first).toContainText("09\u00a0h\u00a000");
  await expect(first.getByRole("link", { name: "FG-7K4M-2QXP" })).toHaveAttribute(
    "href",
    `/fr/commandes/${RECURRING_ORDER_ID}`,
  );
  await expect(first).toContainText("23 décembre 2026");
  await expect(first).toContainText("8,500");
  await expect(first).toContainText("Active");
  const second = recurringRows(page).nth(1);
  await expect(second).toContainText("Compte fermé");
  await expect(second).toContainText("Samedi, Dimanche");
  await expect(second).toContainText("Aucune pour l'instant");
  await expect(second).toContainText("Attend l'accord du client");
  await expect(second).toContainText("jeudi 24 décembre");
  await expect(second).toContainText("Le prix ou les frais ont changé");
  await expect(second).toContainText("vendredi 25 décembre");
  await expect(second).toContainText("Le paiement a été refusé");
  await expect(page.getByRole("tabpanel")).toContainText(
    "Le client gère ses commandes récurrentes depuis son espace",
  );
  await viewChip(page, "Arrêtées").click();
  await expect(recurringRows(page)).toHaveCount(1);
  await expect(recurringRows(page)).toContainText("Arrêtée");
  await expect(recurringRows(page)).toContainText("10 décembre 2026");
  await expect(recurringRows(page)).toContainText("Aucune sur les 10 derniers jours prévus");
  await expect(recurringRows(page).getByRole("cell").nth(2)).toContainText("–");
  // Read only: the chips are the only buttons, and nothing but reads leaves the page.
  await expect(page.getByRole("tabpanel").getByRole("button")).toHaveText([
    "Toutes",
    "En cours",
    "Attend le client",
    "Arrêtées",
  ]);
  expect(fake.calls.filter((c) => c.method !== "GET")).toEqual([]);
  expect(fake.unexpected).toEqual([]);
});

test("CMD-11 BO-10 DR03 A11: the chips live in the address, Back works, one read", async ({
  page,
}) => {
  const { fake } = await signIn(page, "agent");
  await page.goto(`/fr${RECURRING}`);
  await expect(viewChip(page, "Toutes")).toHaveAttribute("aria-pressed", "true");
  await expect(recurringRows(page)).toHaveCount(3);
  await viewChip(page, "En cours").click();
  await expect(page).toHaveURL(/\?onglet=recurrentes&vue=live$/);
  await expect(recurringRows(page)).toHaveCount(2);
  await viewChip(page, "Attend le client").click();
  await expect(page).toHaveURL(/\?onglet=recurrentes&vue=waiting$/);
  await expect(recurringRows(page)).toHaveCount(1);
  await viewChip(page, "Arrêtées").click();
  await expect(page).toHaveURL(/\?onglet=recurrentes&vue=stopped$/);
  await page.goBack();
  await expect(viewChip(page, "Attend le client")).toHaveAttribute("aria-pressed", "true");
  await page.goBack();
  await expect(recurringRows(page)).toHaveCount(2);
  await page.goBack();
  await expect(page).toHaveURL(/\?onglet=recurrentes$/);
  await expect(recurringRows(page)).toHaveCount(3);
  expect(recurringCalls(fake)).toHaveLength(1);
  await page.goForward();
  await expect(recurringRows(page)).toHaveCount(2);
  await page.goForward();
  await page.reload();
  await expect(viewChip(page, "Attend le client")).toHaveAttribute("aria-pressed", "true");
  await expect(recurringRows(page)).toHaveCount(1);
  expect(fake.unexpected).toEqual([]);
});

test("CMD-11 BO-10 A11: a failed read offers a retry, each empty view says so, 50 says so", async ({
  page,
}) => {
  const api = customersApi();
  api.state.recurringReply = apiError(500, "INTERNAL");
  await signIn(page, "operations", api, [merchantApi().handler]);
  await page.goto(`/fr${RECURRING}`);
  await expect(page.getByRole("tabpanel")).toContainText(
    "Impossible de charger les commandes récurrentes.",
  );
  api.state.recurringReply = null;
  api.state.recurring[YASMINE_ID] = [];
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByText("Aucune commande récurrente.", { exact: true })).toBeVisible();
  await viewChip(page, "En cours").click();
  await expect(page.getByText("Aucune commande récurrente en cours.")).toBeVisible();
  await viewChip(page, "Attend le client").click();
  await expect(page.getByText("Aucune commande récurrente n'attend le client.")).toBeVisible();
  await viewChip(page, "Arrêtées").click();
  await expect(page.getByText("Aucune commande récurrente arrêtée.")).toBeVisible();
  const only = "Seules les 50 plus récentes sont listées.";
  await expect(page.getByText(only)).toHaveCount(0);
  api.state.recurring[YASMINE_ID] = Array.from({ length: 50 }, (_, i) =>
    recurring({ id: `rec-${i}` }),
  );
  await page.reload();
  await expect(page.getByText(only)).toBeVisible();
});

test("CMD-11 BO-10 A11: a day missed since the last order is told with its reason", async ({
  page,
}) => {
  const api = customersApi();
  const missed = (day: string, reason: string) => ({ ...past(day, "missed"), reason });
  api.state.recurring[YASMINE_ID] = [
    recurring({
      id: "rec-1",
      recent_days: [missed("2026-12-23", "accountSuspended"), missed("2026-12-21", "late")],
    }),
    recurring({ id: "rec-2", recent_days: [missed("2026-12-23", "late")] }),
    recurring({
      id: "rec-3",
      recent_days: [
        past("2026-12-23", "ordered", RECURRING_ORDER_ID),
        missed("2026-12-21", "accountSuspended"),
      ],
    }),
  ];
  await signIn(page, "operations", api, [merchantApi().handler]);
  await page.goto(`/fr${RECURRING}`);
  await expect(recurringRows(page).nth(0)).toContainText("Jour manqué : mercredi 23 décembre");
  await expect(recurringRows(page).nth(0)).toContainText("Le compte du client est suspendu.");
  await expect(recurringRows(page).nth(1)).toContainText(
    "La commande n'a pas pu être passée à temps.",
  );
  await expect(recurringRows(page).nth(2)).toContainText("Active");
  await expect(recurringRows(page).nth(2)).not.toContainText("Jour manqué");
});

test("CMD-11 BO-10 A11: a closed customer has none running, although nobody stopped them", async ({
  page,
}) => {
  const api = customersApi();
  api.state.records.find((r) => r.id === YASMINE_ID)!.status = "closed";
  await signIn(page, "customer_service", api, [merchantApi().handler]);
  await page.goto(`/fr${RECURRING}`);
  // The mark of an order leads here: every one of them is in the first view.
  await expect(recurringRows(page)).toHaveCount(3);
  await expect(recurringRows(page).getByText("Arrêtée", { exact: true })).toHaveCount(3);
  await viewChip(page, "En cours").click();
  await expect(page.getByText("Aucune commande récurrente en cours.")).toBeVisible();
  await expect(page.getByRole("tabpanel")).not.toContainText("Attend l'accord du client");
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`CMD-11 A11 recurrentes in ${locale.code} at ${viewport.width}px: no horizontal scroll, no cut column, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { fake } = await signIn(page, "operations", customersApi(), [merchantApi().handler]);
      await page.goto(`/${locale.code}${RECURRING}`);
      await expect(recurringRows(page)).toHaveCount(3);
      await settled(page);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await checkPage(page, locale);
        const cut = await page
          .locator("main table")
          .evaluateAll((tables) =>
            tables.map((table) => table.scrollWidth - table.parentElement!.clientWidth),
          );
        expect(Math.max(...cut), "table wider than its box, in px").toBeLessThanOrEqual(0);
        if (SHOTS && locale.code !== "en" && (theme === "light" || viewport.width === 1440))
          await page.screenshot({
            path: `${SHOTS}/cmd11-a11-${locale.code}-${viewport.width}-${theme}.png`,
            fullPage: true,
          });
      }
      expect(fake.unexpected).toEqual([]);
    });
  }
}

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`FIN-01 A11 billing in ${locale.code} at ${viewport.width}px: the block and the edit dialog with its error, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { fake } = await signIn(page, "operations", customersApi(), [merchantApi().handler]);
      const shot = async (name: string) => {
        const wide = viewport.width === 1440 && locale.code !== "en";
        if (SHOTS && (wide || (viewport.width === 360 && locale.code === "fr")))
          await page.screenshot({
            path: `${SHOTS}/${name}-${locale.code}-${viewport.width}.png`,
            fullPage: name === "a11-billing",
          });
      };
      await page.goto(`/${locale.code}/clients/${YASMINE_ID}?onglet=adresses`);
      const billing = page.locator('section[aria-labelledby="billing-title"]');
      await expect(billing).toContainText("45 avenue Habib Bourguiba");
      await settled(page);
      await checkPage(page, locale);
      await shot("a11-billing");
      const edit = { fr: "Modifier", ar: "تعديل", en: "Edit" }[locale.code];
      await page.getByRole("button", { name: edit, exact: true }).click();
      const dialog = page.getByRole("dialog");
      await checkPage(page, locale);
      await shot("edit");
      await dialog.locator('input[maxlength="40"]').fill("ABC");
      await dialog.locator("button:not([type=submit])").last().click();
      await expect(dialog.locator('input[aria-invalid="true"]')).toBeFocused();
      await checkPage(page, locale);
      await shot("edit-error");
      expect(fake.unexpected).toEqual([]);
    });
  }
}
