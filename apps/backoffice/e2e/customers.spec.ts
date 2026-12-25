import { expect, test, type Page } from "@playwright/test";
import {
  AMEL_ID,
  NEW_ID,
  NOUR_ID,
  SALMA_ID,
  YASMINE_ID,
  customerRecord,
  customersApi,
} from "./customers-fixtures";
import { merchantApi } from "./merchant-fixtures";
import { LOCALES, VIEWPORTS, apiError, checkPage, fakeApi, me } from "./helpers";
import { ITEMS } from "./orders-fixtures";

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
  await field(page, "Matricule fiscal (facultatif)").fill("9998887/D");
  await dialog.getByRole("combobox", { name: "Langue des messages" }).selectOption("ar");
  await dialog.getByRole("button", { name: "Ajouter", exact: true }).click();
  await expect(page).toHaveURL(`/fr/clients/${NEW_ID}`);
  expect(fake.calls.find((c) => c.method === "POST")!.body).toEqual({
    kind: "merchant",
    name: "Épicerie Sana",
    contact_name: "Sana M.",
    phone: "+21655999888",
    email: null,
    tax_number: "9998887/D",
    locale: "ar",
  });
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
  await expect(dialog.getByRole("textbox", { name: "Matricule fiscal" })).toHaveCount(0);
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
  await expect(tabs).toHaveText(["Commandes", "Adresses et utilisateurs"]);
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
  await tabs.nth(1).click();
  await expect(page).toHaveURL(/onglet=adresses$/);
  await expect(page.getByRole("heading", { name: "Utilisateurs" })).toBeVisible();
  await expect(page.getByRole("link", { name: "+216 20 123 456" })).toBeVisible();
  await page.goBack();
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  await page.goForward();
  await page.reload();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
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
  // No DR03: the addresses are the only tab.
  await expect(page.getByRole("tab")).toHaveText(["Adresses"]);
  await expect(page.getByText("Lac 2, immeuble Omega")).toBeVisible();
});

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
      // A company: four tiles and four tabs.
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
