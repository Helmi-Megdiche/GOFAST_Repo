import { expect, test, type Page } from "@playwright/test";
import { JOURNAL, LEDGER, MONTHS } from "./accounting-fixtures";
import { alertStore, anAlert } from "./alerts-fixtures";
import { ITEMS as CASH } from "./cash-fixtures";
import { claimsApi } from "./claims-fixtures";
import { customersApi } from "./customers-fixtures";
import { DRIVERS, Z_BARDO, queue } from "./dispatch-fixtures";
import { VEHICLE_ID, library } from "./documents-fixtures";
import { NOW as FLEET_NOW, costsFake } from "./fleet-costs-fixtures";
import { fleetFake } from "./fleet-fixtures";
import { fakeApi, me, type Call } from "./helpers";
import { F_SAMI, HR_NOW, hrFake } from "./hr-fixtures";
import { invoiceApi } from "./invoices-fixtures";
import { merchantApi } from "./merchant-fixtures";
import { ITEMS as ORDERS, ZONE_BARDO, catalogHandler } from "./orders-fixtures";
import { pricingApi } from "./pricing-fixtures";
import { DAY, summary, LAC, MARSA } from "./rounds-fixtures";
import { onToday } from "./today";
import { openDates, openStates } from "./filter-menus";

// #554: a filter picked before the page change of the one before it has ended. Both must be kept, on every screen that holds more than
// one filter in its address, and a click made right after typing in a search must win over the search.

const main = (page: Page) => page.locator("main");
const rows = (page: Page) => page.locator("main tbody tr");
const button = (page: Page, name: string | RegExp) =>
  main(page).getByRole("button", { name, exact: true });
/** The new ticket beside the queue has a "Sujet" too, in a form. */
const claimFilter = (page: Page, name: string) =>
  main(page).getByRole("combobox", { name, exact: true }).last();
const field = (page: Page, name: string) => main(page).getByLabel(name, { exact: true });

/** Longer than what separates two clicks here, and than the wait of a search field (300 ms). */
const SLOW_MS = 2000;
/** The server takes its time to answer a page change. */
const slowPageChanges = (page: Page) =>
  page.route(
    (url) => url.searchParams.has("_rsc"),
    async (route) => {
      await new Promise((done) => setTimeout(done, SLOW_MS));
      await route.continue().catch(() => {}); // the browser may have given it up
    },
  );

const answers =
  (bodies: Record<string, unknown>) =>
  ({ method, path }: Call) =>
    method === "GET" && path in bodies ? { status: 200, body: bodies[path] } : undefined;

type Case = {
  screen: string;
  role: string;
  path: string;
  setup: (page: Page, role: string) => Promise<unknown>;
  /** Two or three filters, one right after the other. */
  pick: (page: Page) => Promise<void>;
  /** The address at the end: what was picked, all of it. */
  search: string;
  /** What the screen shows at the end. */
  shows: (page: Page) => Promise<void>;
};

const pressed = (page: Page, name: string | RegExp) =>
  expect(button(page, name)).toHaveAttribute("aria-pressed", "true");

const CASES: Case[] = [
  {
    screen: "orders (DR03)",
    role: "agent",
    path: "/fr/commandes",
    setup: (page, role) =>
      fakeApi(page, {
        me: me(role),
        orders: { status: 200, body: { items: ORDERS, next_cursor: null } },
      }),
    pick: async (page) => {
      await openStates(page);
      await button(page, "Reçue").click();
      await button(page, "Livrée").click();
      await button(page, "En retard").click();
    },
    search: "?status=received&status=delivered&late=1",
    shows: async (page) => {
      await openStates(page);
      await pressed(page, "Reçue");
      await pressed(page, "Livrée");
      await pressed(page, "En retard");
    },
  },
  {
    screen: "orders, lists and a chip (BO-03)",
    role: "agent",
    path: "/fr/commandes",
    setup: (page, role) =>
      fakeApi(page, {
        me: me(role),
        orders: { status: 200, body: { items: ORDERS, next_cursor: null } },
        handlers: [catalogHandler],
      }),
    pick: async (page) => {
      await field(page, "Zone").selectOption(ZONE_BARDO);
      await field(page, "Offre").selectOption("express");
      await button(page, "Sans livreur").click();
    },
    search: `?service=express&zone=${ZONE_BARDO}&unassigned=1`,
    shows: async (page) => {
      await expect(field(page, "Zone")).toHaveValue(ZONE_BARDO);
      await expect(field(page, "Offre")).toHaveValue("express");
      await pressed(page, "Sans livreur");
    },
  },
  {
    screen: "cash sessions (DR27)",
    role: "accountant",
    path: "/fr/caisses",
    setup: (page, role) =>
      fakeApi(page, {
        me: me(role),
        cash: { status: 200, body: { items: CASH, next_cursor: null } },
      }),
    pick: async (page) => {
      await button(page, "Clôturée").click();
      await button(page, "En retard").click();
    },
    search: "?status=closed&late=true",
    shows: async (page) => {
      await pressed(page, "Clôturée");
      await pressed(page, "En retard");
    },
  },
  {
    screen: "claims (BO-12)",
    role: "customer_service",
    path: "/fr/reclamations",
    setup: (page, role) => fakeApi(page, { me: me(role), handlers: [claimsApi(role).handler] }),
    pick: async (page) => {
      await claimFilter(page, "Priorité").selectOption("critical");
      await claimFilter(page, "Sujet").selectOption("billing");
    },
    search: "?categorie=billing&priorite=critical",
    shows: async (page) => {
      await expect(claimFilter(page, "Priorité")).toHaveValue("critical");
      await expect(claimFilter(page, "Sujet")).toHaveValue("billing");
    },
  },
  {
    screen: "dispatch (BO-06)",
    role: "logistics",
    path: "/fr/dispatch",
    setup: (page, role) =>
      fakeApi(page, {
        me: me(role),
        queue: { status: 200, body: queue() },
        drivers: { status: 200, body: DRIVERS },
      }),
    pick: async (page) => {
      await field(page, "Offre").selectOption("express");
      await field(page, "Zone à couvrir").selectOption(Z_BARDO);
    },
    search: `?zone=${Z_BARDO}&service=express`,
    shows: async (page) => {
      await expect(field(page, "Offre")).toHaveValue("express");
      await expect(field(page, "Zone à couvrir")).toHaveValue(Z_BARDO);
    },
  },
  {
    screen: "accounting (GES-05)",
    role: "accountant",
    path: "/fr/comptabilite?du=2026-10-01&au=2026-10-31",
    setup: (page, role) =>
      fakeApi(page, {
        me: me(role),
        handlers: [
          answers({
            "/v1/accounting-months": MONTHS,
            "/v1/accounting-journal": JOURNAL,
            "/v1/accounting-ledger": LEDGER,
          }),
        ],
      }),
    pick: async (page) => {
      await main(page)
        .getByRole("group", { name: "Période" })
        .getByLabel("Du", { exact: true })
        .fill("2026-10-15");
      await main(page).getByRole("combobox", { name: "Journal" }).selectOption("bank");
    },
    search: "?du=2026-10-15&au=2026-10-31&journal=bank",
    shows: async (page) => {
      await expect(main(page).getByRole("combobox", { name: "Journal" })).toHaveValue("bank");
    },
  },
  {
    screen: "audit log (DR35)",
    role: "admin",
    path: "/fr/journal?du=2026-11-01&au=2026-11-05",
    setup: (page, role) =>
      fakeApi(page, {
        me: me(role),
        handlers: [
          answers({
            "/v1/audit-events/integrity": {
              intact: true,
              checked: 0,
              last_seq: 0,
              first_broken_seq: null,
              checked_at: "2026-11-05T10:00:00Z",
            },
            "/v1/audit-events/filters": {
              actors: [{ id: "d0000000-0000-4000-8000-000000000001", name: "Sana G." }],
              actions: ["paymentCanceled"],
              entities: ["payment"],
            },
            "/v1/audit-events": { items: [], next_cursor: null },
          }),
        ],
      }),
    pick: async (page) => {
      await field(page, "Utilisateur").selectOption({ label: "Sana G." });
      await field(page, "Type").selectOption("paymentCanceled");
    },
    search:
      "?du=2026-11-01&au=2026-11-05&utilisateur=d0000000-0000-4000-8000-000000000001&type=paymentCanceled",
    shows: async (page) => {
      await expect(field(page, "Type")).toHaveValue("paymentCanceled");
      await expect(field(page, "Utilisateur")).not.toHaveValue("");
    },
  },
  {
    screen: "invoices (DR25)",
    role: "accountant",
    path: "/fr/factures",
    setup: (page, role) => fakeApi(page, { me: me(role), handlers: [invoiceApi().handler] }),
    pick: async (page) => {
      await button(page, "Non réglées").click();
      await field(page, "Numéro de facture").fill("FAC-2026-0000011");
      await button(page, "Chercher").click();
    },
    search: "?vue=unpaid&numero=FAC-2026-0000011",
    shows: (page) => pressed(page, "Non réglées"),
  },
  {
    screen: "alerts (RA7)",
    role: "agent",
    path: "/fr/alertes",
    setup: (page, role) =>
      fakeApi(page, { me: me(role), handlers: [alertStore([anAlert()], 50).handler] }),
    pick: async (page) => {
      await page.getByRole("button", { name: "Toutes" }).click();
      await field(page, "Type d'alerte").selectOption("cashGap");
    },
    search: "?etat=toutes&type=cashGap",
    shows: (page) =>
      expect(page.getByRole("button", { name: "Toutes" })).toHaveAttribute("aria-pressed", "true"),
  },
  {
    screen: "price grids (GES-01)",
    role: "operations",
    path: "/fr/contrats",
    setup: (page, role) => {
      const merchants = merchantApi();
      const pricing = pricingApi({ contracts: () => merchants.state.contracts });
      return fakeApi(page, { me: me(role), handlers: [pricing.handler, merchants.handler] });
    },
    pick: async (page) => {
      await button(page, "À valider").click();
      await button(page, "Grilles des contrats").click();
    },
    search: "?onglet=grilles&portee=contrat&etat=a-valider",
    shows: async (page) => {
      await pressed(page, "Grilles des contrats");
      await pressed(page, "À valider");
    },
  },
  {
    screen: "customers (BO-10)",
    role: "operations",
    path: "/fr/clients",
    setup: (page, role) => fakeApi(page, { me: me(role), handlers: [customersApi().handler] }),
    pick: async (page) => {
      await button(page, "Commerçants").click();
      await page.getByRole("searchbox", { name: "Rechercher un client" }).fill("rim");
    },
    search: "?vue=merchant&q=rim",
    shows: (page) => pressed(page, "Commerçants"),
  },
  {
    screen: "documents (GES-02)",
    role: "admin",
    path: `/fr/documents?vehicule=${VEHICLE_ID}`,
    setup: (page, role) => library(page, role),
    pick: async (page) => {
      await button(page, "Factures").click();
      await page.getByRole("searchbox", { name: "Numéro, nom ou type" }).fill("FAC");
    },
    search: `?vue=factures&q=FAC&vehicule=${VEHICLE_ID}`,
    shows: (page) => pressed(page, "Factures"),
  },
  {
    screen: "rounds, two days on (BO-15)",
    role: "logistics",
    path: `/fr/tournees?jour=${DAY}`,
    setup: async (page, role) => {
      // The address leaves out today: on the real date, this failed on the day two days after DAY.
      await page.clock.setFixedTime(`${DAY}T10:00:00Z`);
      return fakeApi(page, {
        me: me(role),
        queue: { status: 200, body: { items: [], next_cursor: null } },
        zones: { status: 200, body: { items: [] } },
        handlers: [answers({ "/v1/rounds": { day: DAY, items: [LAC, MARSA].map(summary) } })],
      });
    },
    pick: async (page) => {
      await button(page, "Jour suivant").click();
      await button(page, "Jour suivant").click();
    },
    search: "?jour=TWO_DAYS_ON",
    shows: async () => {},
  },
  {
    screen: "clocking (DR36)",
    role: "hr",
    path: "/fr/rh?onglet=pointage",
    setup: async (page, role) => {
      await page.clock.setFixedTime(new Date(HR_NOW));
      return fakeApi(page, { me: me(role), handlers: [hrFake().handler] });
    },
    pick: async (page) => {
      await button(page, "Voir les pointages de Sami Testeur").click();
      await main(page).getByRole("combobox", { name: "Mois" }).selectOption("2026-11");
    },
    search: `?onglet=pointage&mois=2026-11&personne=${F_SAMI}`,
    shows: (page) =>
      expect(main(page).getByRole("combobox", { name: "Mois" })).toHaveValue("2026-11"),
  },
];

const searchOf = (page: Page) => new URL(page.url()).searchParams;
const sorted = (params: URLSearchParams) => [...params].map(([k, v]) => `${k}=${v}`).sort();

for (const c of CASES)
  test(`#554 ${c.screen}: filters picked quickly are all kept`, async ({ page }) => {
    await onToday(page); // a setup may fix its own day after it
    await c.setup(page, c.role);
    await slowPageChanges(page);
    await page.goto(c.path);
    await expect(main(page).locator("h1")).toBeVisible();
    await c.pick(page);
    // With the fault this address never comes, at any moment: the first filter is gone for good.
    const wanted = c.search.replace(
      "TWO_DAYS_ON",
      new Date(Date.parse(DAY) + 2 * 86_400_000).toISOString().slice(0, 10),
    );
    await expect
      .poll(() => sorted(searchOf(page)), { timeout: 3 * SLOW_MS })
      .toEqual(sorted(new URLSearchParams(wanted)));
    await c.shows(page);
  });

test("#554 payments (DR26): a mode picked while a payment is being saved is kept", async ({
  page,
}) => {
  await onToday(page);
  const fake = await fakeApi(page, {
    me: me("accountant"),
    handlers: [invoiceApi().handler],
  });
  let answer = () => {};
  const held = new Promise<void>((done) => (answer = done));
  await page.route("**/v1/payments", async (route) => {
    if (route.request().method() === "POST") await held;
    await route.fallback();
  });
  await page.goto("/fr/reglements?facture=FAC-2026-0000012");
  await expect(main(page).getByLabel("Montant (TND)")).toHaveValue(/^1\s638,000$/);
  await main(page).getByRole("textbox", { name: "Référence" }).fill("VIR-554");
  await button(page, "Enregistrer").click();
  await main(page).getByLabel("Mode", { exact: true }).first().selectOption("transfer");
  await expect(page).toHaveURL(/mode=transfer/);
  answer();
  await expect(main(page).getByText("Le règlement est enregistré.")).toBeVisible();
  await expect(page).toHaveURL(/\/fr\/reglements\?mode=transfer$/);
  expect(fake.unexpected).toEqual([]);
});

test("#554 the same filters asked twice are one page to go back through", async ({ page }) => {
  await onToday(page);
  await fakeApi(page, {
    me: me("agent"),
    orders: { status: 200, body: { items: ORDERS, next_cursor: null } },
  });
  await page.goto("/fr/commandes");
  await openDates(page);
  await field(page, "Créée à partir du").fill("2026-12-01");
  await button(page, "Filtrer").click();
  await expect(page).toHaveURL(/\?from=2026-12-01$/);
  await button(page, "Filtrer").click();
  await page.goBack();
  await expect(page).toHaveURL(/\/fr\/commandes$/);
});

test("#554 an answer that comes after the person has left writes nothing in the address of the next page", async ({
  page,
}) => {
  await onToday(page);
  await fakeApi(page, { me: me("accountant"), handlers: [invoiceApi().handler] });
  let answer = () => {};
  const held = new Promise<void>((done) => (answer = done));
  await page.route("**/v1/payments", async (route) => {
    if (route.request().method() === "POST") await held;
    await route.fallback();
  });
  await page.goto("/fr/reglements?facture=FAC-2026-0000012");
  await expect(main(page).getByLabel("Montant (TND)")).toHaveValue(/^1\s638,000$/);
  await main(page).getByRole("textbox", { name: "Référence" }).fill("VIR-554");
  await button(page, "Enregistrer").click();
  await page
    .getByRole("navigation", { name: "Back-office" })
    .getByRole("link", { name: "Factures", exact: true })
    .click();
  await button(page, "Non réglées").click();
  await expect(page).toHaveURL(/\/fr\/factures\?vue=unpaid$/);
  const answered = page.waitForResponse((r) => r.request().method() === "POST");
  answer();
  await (await answered).finished();
  await page.evaluate(() => new Promise((done) => setTimeout(done, 100)));
  await expect(page).toHaveURL(/\/fr\/factures\?vue=unpaid$/);
});

test("#554 a long search writes the address a few times, not at each key (Safari refuses a hundred writes in a row)", async ({
  page,
}) => {
  await onToday(page);
  await fakeApi(page, { me: me("operations"), handlers: [customersApi().handler] });
  await page.goto("/fr/clients");
  const search = page.getByRole("searchbox", { name: "Rechercher un client" });
  await expect(button(page, "Commerçants")).toBeVisible();
  await page.evaluate(() => {
    const counted = Object.assign(window, { writes: 0 });
    const native = History.prototype.replaceState;
    History.prototype.replaceState = function (...args) {
      counted.writes++;
      return native.apply(this, args);
    };
  });
  const typed = "Boutique Yasmine de la rue de Marseille";
  await search.pressSequentially(typed, { delay: 30 });
  await expect(page).toHaveURL(new RegExp(`q=${typed.replaceAll(" ", "\\+")}$`));
  expect(
    await page.evaluate(() => (window as unknown as { writes: number }).writes),
  ).toBeLessThanOrEqual(8);
  await expect(search).toHaveValue(typed);
  // A pause after a space: the address holds no space at the end, the field keeps it.
  await search.fill("rim ");
  await expect(page).toHaveURL(/q=rim$/);
  await expect(rows(page)).toHaveCount(1);
  await expect(search).toHaveValue("rim ");
});

const SEARCHES = [
  {
    screen: "customers",
    role: "operations",
    path: "/fr/clients",
    name: "Rechercher un client",
    setup: (page: Page) =>
      fakeApi(page, { me: me("operations"), handlers: [customersApi().handler] }),
  },
  {
    screen: "documents",
    role: "admin",
    path: "/fr/documents",
    name: "Numéro, nom ou type",
    setup: (page: Page) => library(page, "admin"),
  },
  {
    screen: "equipment",
    role: "logistics",
    path: "/fr/flotte?vue=materiel",
    name: "Nom ou référence",
    setup: async (page: Page) => {
      await page.clock.setFixedTime(new Date(FLEET_NOW));
      return fakeApi(page, {
        me: me("logistics"),
        handlers: [costsFake().handler, fleetFake().handler],
      });
    },
  },
];
for (const s of SEARCHES)
  test(`#554 ${s.screen}: a menu link pressed right after typing wins over the search`, async ({
    page,
  }) => {
    await s.setup(page);
    await slowPageChanges(page);
    await page.goto(s.path);
    const link = page
      .getByRole("navigation", { name: "Back-office" })
      .getByRole("link", { name: "Commandes", exact: true });
    await expect(link).toBeVisible();
    await main(page).getByRole("searchbox", { name: s.name }).fill("zzz");
    await link.click();
    await expect(page).toHaveURL(/\/fr\/commandes$/, { timeout: 4 * SLOW_MS });
  });
