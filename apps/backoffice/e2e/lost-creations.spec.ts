import { expect, test, type Locator, type Page } from "@playwright/test";
import { campaignApi } from "./campaigns-fixtures";
import { claimsApi, NOW as CLAIMS_NOW } from "./claims-fixtures";
import { NOW, V_SAMI, costsFake } from "./fleet-costs-fixtures";
import { fleetFake } from "./fleet-fixtures";
import { answerLostToA503, axe, fakeApi, me, overflow } from "./helpers";
import { RIM, merchantApi } from "./merchant-fixtures";
import { pricingApi } from "./pricing-fixtures";
import { TICKET, quotesApi } from "./quotes-fixtures";
import { purchasesFake } from "./supplier-purchases-fixtures";
import { onToday } from "./today";

// R202 (#718): the answer to a creation is lost, but the API has done it. A field changed then would take a new key, and create a second one:
// the fields stay locked until an answer says what became of the first send, and the message tells to send the same again.

type Role = Parameters<typeof me>[0] & string;
type Handler = Parameters<typeof answerLostToA503>[1]["handler"];
type Case = {
  name: string;
  role: Role;
  path: string;
  /** The route of the creation. */
  route: RegExp;
  send: string;
  start: (page: Page) => Promise<{ handler: Handler; stored: () => number }>;
  /** Opens the form, fills it and gives it. */
  fill: (page: Page) => Promise<Locator>;
  /** What the page shows once the second send is answered. */
  done: (page: Page) => Promise<void>;
  /** A form that closes on the page of its list: how to open it, a field and its value when new, and the row the first send left. */
  close?: { open: string; field: string | RegExp; empty: string; row: (page: Page) => Locator };
};

const main = (page: Page) => page.locator("main");
const dialog = (page: Page) => page.getByRole("dialog");
const row = (text: string) => (page: Page) => page.locator("main tr", { hasText: text });
const click = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true }).first().click();
const gone = (page: Page) => expect(dialog(page)).toHaveCount(0);

const fleet =
  (list: "expenses" | "maintenance" | "equipment" | "readings") => async (page: Page) => {
    const costs = costsFake();
    await page.clock.setFixedTime(new Date(NOW));
    await fakeApi(page, { me: me("logistics"), handlers: [costs.handler, fleetFake().handler] });
    return { handler: costs.handler, stored: () => costs.state[list].length };
  };
const pricing =
  (role: Role, count: (api: ReturnType<typeof pricingApi>) => number) => async (page: Page) => {
    const merchants = merchantApi();
    const api = pricingApi({ contracts: () => merchants.state.contracts });
    api.state.actor = merchants.state.actor = `acc-${role}`;
    await onToday(page);
    await fakeApi(page, { me: me(role), handlers: [api.handler, merchants.handler] });
    return { handler: api.handler, stored: () => count(api) };
  };
const claims = (count: (api: ReturnType<typeof claimsApi>) => number) => async (page: Page) => {
  const api = claimsApi("admin");
  await page.clock.setFixedTime(CLAIMS_NOW);
  await fakeApi(page, { me: me("admin"), handlers: [api.handler] });
  await api.files(page);
  return { handler: api.handler, stored: () => count(api) };
};

const CASES: Case[] = [
  {
    name: "GES-07 A27 expense",
    role: "logistics",
    path: "/fr/flotte?vue=depenses",
    route: /\/v1\/fleet-expenses$/,
    send: "Ajouter",
    start: fleet("expenses"),
    fill: async (page) => {
      await click(page, "Ajouter une dépense");
      const form = dialog(page);
      await form.getByLabel(/^Catégorie/).selectOption("fuel");
      await form.getByLabel(/^Montant/).fill("72,300");
      await form.getByLabel(/^Mode de paiement/).selectOption("cash");
      await form.getByLabel(/^Véhicule/).selectOption(V_SAMI);
      return form;
    },
    done: gone,
    close: { open: "Ajouter une dépense", field: /^Montant/, empty: "", row: row("72,300") },
  },
  {
    name: "GES-10 A35 purchase",
    role: "accountant",
    path: "/fr/achats",
    route: /\/v1\/supplier-purchases$/,
    send: "Ajouter",
    start: async (page) => {
      const fake = purchasesFake();
      await onToday(page);
      await fakeApi(page, { me: me("accountant"), handlers: [fake.handler] });
      return { handler: fake.handler, stored: () => fake.state.purchases.length };
    },
    fill: async (page) => {
      await click(page, "Ajouter un achat");
      const form = dialog(page);
      await form.getByLabel(/^Fournisseur/).fill("Garage Ben Salah");
      await form.getByLabel(/^Montant/).fill("450,000");
      await form.getByRole("checkbox", { name: /320,000/ }).check();
      return form;
    },
    done: gone,
    close: {
      open: "Ajouter un achat",
      field: /^Montant/,
      empty: "",
      row: row("Garage Ben Salah"),
    },
  },
  {
    name: "GES-07 A27 maintenance",
    role: "logistics",
    path: "/fr/flotte?vue=entretiens",
    route: /\/v1\/vehicle-maintenance$/,
    send: "Ajouter",
    start: fleet("maintenance"),
    fill: async (page) => {
      await click(page, "Ajouter un entretien");
      const form = dialog(page);
      await form.getByLabel(/^Véhicule/).selectOption(V_SAMI);
      await form.getByLabel(/^Travail/).fill("Courroie");
      await form.getByLabel(/^Prévu le/).fill("2027-02-01");
      return form;
    },
    done: gone,
    close: { open: "Ajouter un entretien", field: /^Travail/, empty: "", row: row("Courroie") },
  },
  {
    name: "GES-07 A27 equipment",
    role: "logistics",
    path: "/fr/flotte?vue=materiel",
    route: /\/v1\/equipment$/,
    send: "Ajouter",
    start: fleet("equipment"),
    fill: async (page) => {
      await click(page, "Ajouter du matériel");
      await dialog(page).getByLabel(/^Nom/).fill("Diable");
      return dialog(page);
    },
    done: gone,
    close: { open: "Ajouter du matériel", field: /^Nom/, empty: "", row: row("Diable") },
  },
  {
    name: "GES-07 A27 mileage",
    role: "logistics",
    path: `/fr/flotte/${V_SAMI}`,
    route: /\/v1\/vehicles\/[^/]+\/mileage$/,
    send: "Ajouter",
    start: fleet("readings"),
    fill: async (page) => {
      await click(page, "Ajouter un relevé");
      await dialog(page)
        .getByLabel(/^Kilométrage/)
        .fill("18300");
      return dialog(page);
    },
    done: gone,
    close: {
      open: "Ajouter un relevé",
      field: /^Kilométrage/,
      empty: "",
      row: (page) => page.locator("main li", { hasText: "18 300" }),
    },
  },
  {
    name: "R104 A25 contract",
    role: "admin",
    path: "/fr/contrats?onglet=contrats",
    route: /\/v1\/contracts$/,
    send: "Préparer le contrat",
    start: async (page) => {
      const api = merchantApi();
      api.state.actor = "acc-admin";
      await onToday(page);
      await fakeApi(page, { me: me("admin"), handlers: [api.handler, pricingApi().handler] });
      return { handler: api.handler, stored: () => api.state.contracts.length };
    },
    fill: async (page) => {
      await click(page, "Nouveau contrat");
      const form = dialog(page);
      await form.getByRole("textbox", { name: "Société" }).fill("Maison");
      await form.getByRole("button", { name: /Maison Rim/ }).click();
      await form.getByLabel(/^Plafond/).fill("2 500");
      await form.getByLabel(/^Délai/).fill("45");
      return form;
    },
    done: gone,
    close: { open: "Nouveau contrat", field: /^Plafond/, empty: "", row: row("Maison Rim") },
  },
  {
    name: "R104 A11 contract on the client's page",
    role: "admin",
    path: `/fr/clients/${RIM}?onglet=conditions`,
    route: /\/v1\/contracts$/,
    send: "Préparer le contrat",
    start: async (page) => {
      const api = merchantApi();
      api.state.actor = "acc-admin";
      await onToday(page);
      await fakeApi(page, { me: me("admin"), handlers: [api.handler, pricingApi().handler] });
      return { handler: api.handler, stored: () => api.state.contracts.length };
    },
    fill: async (page) => {
      await click(page, "Nouveau contrat");
      await dialog(page)
        .getByLabel(/^Plafond/)
        .fill("2 500");
      await dialog(page)
        .getByLabel(/^Délai/)
        .fill("45");
      return dialog(page);
    },
    done: gone,
    close: { open: "Nouveau contrat", field: /^Plafond/, empty: "", row: row("À valider") },
  },
  {
    name: "CMD-10 A25 promo code",
    role: "admin",
    path: "/fr/contrats?onglet=promos",
    route: /\/v1\/promo-codes$/,
    send: "Préparer le code",
    start: pricing("admin", (api) => api.state.promos.length),
    fill: async (page) => {
      await click(page, "Nouveau code");
      const form = dialog(page);
      await form.getByRole("textbox", { name: "Code", exact: true }).fill("HIVER");
      await form.getByRole("radio", { name: "Montant fixe" }).check();
      await form.getByLabel("Montant de la remise (TND)").fill("3");
      await form.getByLabel("Premier jour").fill("2099-01-01");
      await form.getByLabel("Dernier jour (inclus)").fill("2099-01-31");
      await form.getByLabel("Utilisations au total").fill("50");
      return form;
    },
    done: gone,
    close: { open: "Nouveau code", field: /^Premier jour/, empty: "", row: row("HIVER") },
  },
  {
    name: "DR34 A33 change of a setting",
    role: "admin",
    path: "/fr/parametres",
    route: /\/v1\/setting-changes$/,
    send: "Envoyer la demande",
    start: pricing("admin", (api) => api.state.changes.length),
    fill: async (page) => {
      await page.locator('main li[data-setting="cutoff_express_time"]').getByRole("button").click();
      await dialog(page)
        .getByLabel(/^Nouvelle heure limite/)
        .fill("17:30");
      return dialog(page);
    },
    done: gone,
  },
  {
    name: "BO-12 A18 template",
    role: "admin",
    path: "/fr/reclamations/modeles",
    route: /\/v1\/ticket-templates$/,
    send: "Enregistrer",
    start: claims((api) => api.state.templates.length),
    fill: async (page) => {
      await click(page, "Nouveau modèle");
      const form = page.locator("main form");
      await form.getByLabel("Titre").fill("Remerciement");
      await form.getByLabel("Texte en français").fill("Merci.");
      return form;
    },
    done: (page) => expect(page.locator("main form")).toHaveCount(0),
    close: {
      open: "Nouveau modèle",
      field: "Titre",
      empty: "",
      row: (page) => page.locator("main [data-template]", { hasText: "Remerciement" }),
    },
  },
  {
    name: "BO-12 A18 ticket",
    role: "admin",
    path: "/fr/reclamations",
    route: /\/v1\/tickets$/,
    send: "Ouvrir le ticket",
    start: claims((api) => api.state.tickets.length),
    fill: async (page) => {
      await click(page, "Nouveau ticket");
      const form = dialog(page);
      await form.getByLabel("Numéro de commande").fill("FG-Q2PV-6XKB");
      await form.getByLabel("Sujet").selectOption("delay");
      await form.getByLabel("Message").fill("Le colis a du retard.");
      return form;
    },
    done: (page) => expect(page).toHaveURL(/\/reclamations\/T-2050$/),
    close: { open: "Nouveau ticket", field: "Message", empty: "", row: row("T-2050") },
  },
  {
    name: "GES-10 A25 quote",
    role: "operations",
    path: `/fr/contrats/devis/nouveau?demande=${TICKET}`,
    route: /\/v1\/merchant-quotes$/,
    send: "Préparer le devis",
    start: async (page) => {
      const api = quotesApi();
      api.state.actor = "acc-operations";
      await fakeApi(page, { me: me("operations"), handlers: [api.handler] });
      return { handler: api.handler, stored: () => api.state.quotes.length };
    },
    fill: async (page) => {
      const form = page.locator("main form");
      await form.getByLabel("Valable jusqu'au").fill("2099-03-31");
      await form.getByLabel(/^Plafond/).fill("500");
      await form.getByLabel(/^Délai/).fill("30");
      return form;
    },
    done: (page) => expect(page).toHaveURL(/\/contrats\/devis\/d0/),
  },
  {
    name: "GES-01 A25 price grid",
    role: "admin",
    path: "/fr/contrats/grilles/nouvelle",
    route: /\/v1\/price-lists$/,
    send: "Préparer la grille",
    start: pricing("admin", (api) => api.state.grids.length),
    fill: async (page) => {
      await page.getByLabel("Date de départ").fill("2027-03-01");
      return page.locator("main form");
    },
    done: (page) => expect(main(page)).toContainText("Grille préparée. Il reste à la valider."),
  },
  {
    name: "BO-18 A34 campaign",
    role: "admin",
    path: "/fr/campagnes/nouvelle",
    route: /\/v1\/campaigns$/,
    send: "Préparer la campagne",
    start: async (page) => {
      const api = campaignApi({ items: [] });
      api.state.actor = "acc-admin";
      await fakeApi(page, { me: me("admin"), handlers: [api.handler] });
      return { handler: api.handler, stored: () => api.state.items.length };
    },
    fill: async (page) => {
      await page.getByLabel(/^Nom de la campagne/).fill("Courte");
      await page.getByLabel(/^SMS en français/).fill("Bonjour");
      await page.getByLabel(/^SMS en arabe/).fill("مرحبا");
      await page.getByLabel(/^SMS en anglais/).fill("Hello");
      await page.getByLabel(/^Premier jour/).fill("2099-03-01");
      await page.getByLabel(/^Dernier jour/).fill("2099-03-02");
      return main(page);
    },
    done: (page) => expect(main(page)).toContainText("Campagne préparée."),
  },
];

for (const c of CASES) {
  test(`R202 ${c.name}: after a lost answer nothing can change, and the retry creates no second one`, async ({
    page,
  }) => {
    const { handler, stored } = await c.start(page);
    // The second send gets a 403, which says nothing about the first one.
    const keys = await answerLostToA503(page, { handler }, c.route, [403]);
    await page.goto(c.path);
    const form = await c.fill(page);
    const before = stored();
    const send = form.getByRole("button", { name: c.send, exact: true });
    const open = form.locator("input:enabled, select:enabled, textarea:enabled");
    await expect(open).not.toHaveCount(0);
    await send.click();
    await expect(form.getByRole("alert").last()).toContainText(
      "l'enregistrement n'est pas confirmé",
    );
    await expect(open).toHaveCount(0);
    await expect(send).toBeFocused();
    expect(await axe(page), "axe violations").toEqual([]);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await send.click();
    await expect.poll(() => keys.length).toBe(2);
    await expect(send).toBeEnabled();
    await expect(open).toHaveCount(0);
    await send.click();
    await c.done(page);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(stored()).toBe(before + 1);
  });

  const close = c.close;
  if (close)
    test(`R202 ${c.name}: closed after a lost answer, the list shows it and the next form is new`, async ({
      page,
    }) => {
      const { handler } = await c.start(page);
      await answerLostToA503(page, { handler }, c.route);
      await page.goto(c.path);
      const form = await c.fill(page);
      await expect(close.row(page)).toHaveCount(0);
      await form.getByRole("button", { name: c.send, exact: true }).click();
      await expect(form.getByRole("alert").last()).toContainText("n'est pas confirmé");
      await form.getByRole("button", { name: "Annuler", exact: true }).click();
      await expect(form).toHaveCount(0);
      await expect(close.row(page)).toHaveCount(1);
      await click(page, close.open);
      await expect(form.getByLabel(close.field)).toBeEnabled();
      await expect(form.getByLabel(close.field)).toHaveValue(close.empty);
      await expect(form.getByRole("alert")).toHaveCount(0);
    });
}
