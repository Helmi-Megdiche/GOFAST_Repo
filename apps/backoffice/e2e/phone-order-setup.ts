import { expect, type Page } from "@playwright/test";
import { fakeApi, me, type Call } from "./helpers";
import { ITEMS, ORDER_RECEIVED } from "./orders-fixtures";
import {
  CALLER_PHONE,
  CATALOG,
  CREATED,
  CUSTOMER,
  QUOTE,
  ZONE_BARDO,
  ZONE_LAC,
} from "./phone-order-fixtures";

// The set-up and the helpers that the two specs of the phone order (A04) share.

export type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | "abort";
export type Options = {
  role?: string;
  customer?: Reply;
  quote?: Reply;
  create?: Reply | ((n: number) => Reply);
  /** The body of GET /v1/services from its query; undefined is a 500. */
  services?: (search: string) => unknown;
};

export async function setup(page: Page, options: Options = {}) {
  let created = 0;
  const api = await fakeApi(page, {
    me: me(options.role ?? "agent"),
    orders: { status: 200, body: { items: ITEMS, next_cursor: null } },
    order: { status: 200, body: ORDER_RECEIVED },
    handlers: [
      (call: Call) => {
        if (call.method === "GET" && call.path === "/v1/services") {
          const body = options.services ? options.services(call.search) : CATALOG;
          return body ? { status: 200, body } : { status: 500 };
        }
        if (call.method === "GET" && call.path === "/v1/customers")
          return options.customer ?? { status: 200, body: CUSTOMER };
        if (call.method === "POST" && call.path === "/v1/quotes")
          return options.quote ?? { status: 201, body: QUOTE };
        if (call.method === "POST" && call.path === "/v1/orders") {
          const pick = options.create ?? { status: 201, body: CREATED };
          return typeof pick === "function" ? pick(created++) : pick;
        }
        return undefined;
      },
    ],
  });
  return api;
}

export const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
export const label = (scope: Page | ReturnType<typeof region>, text: string) =>
  scope.getByLabel(new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\*?$`));
export const calls = (api: Awaited<ReturnType<typeof setup>>, method: string, path: string) =>
  api.calls.filter((c) => c.method === method && c.path === path);

export async function findCaller(page: Page) {
  await label(page, "Téléphone de l'appelant").fill(CALLER_PHONE);
  await page.getByRole("button", { name: "Rechercher" }).click();
}

/** The whole form of a customer who sends a small parcel from Lac 2 to Bardo, standard, cash at pickup. */
export async function fillOrder(page: Page, over: { payment?: string; merchant?: boolean } = {}) {
  await findCaller(page);
  await expect(page.getByText(/Client connu/)).toBeVisible();
  const pickup = region(page, "Collecte");
  await label(pickup, "Adresse de collecte").fill("Avenue Habib Bourguiba");
  await label(pickup, "Point de repère (facultatif)").fill("Près du café");
  await label(pickup, "Délégation").selectOption(ZONE_LAC);
  await label(pickup, "Créneau de collecte").selectOption({ index: 1 });
  const delivery = region(page, "Livraison");
  await label(delivery, "Nom du destinataire").fill("Rim A.");
  await label(delivery, "Téléphone").fill("50 123 112");
  await label(delivery, "Adresse de livraison").fill("Rue du Bardo 12");
  await label(delivery, "Délégation").selectOption(ZONE_BARDO);
  await label(delivery, "Langue du SMS et du lien").selectOption("ar");
  const parcels = region(page, "Colis et service");
  await label(parcels, "Type d'envoi").selectOption("small");
  await label(parcels, "Poids estimé (kg)").fill("2");
  await label(parcels, "Contenu").fill("Documents");
  await parcels.getByRole("radio", { name: /Standard/ }).check();
  await region(page, "Règlement")
    .getByRole("radio", { name: new RegExp(over.payment ?? "Espèces à l'enlèvement") })
    .check();
}

export const aside = (page: Page) => page.getByRole("complementary");
export const calculate = (page: Page) =>
  aside(page).getByRole("button", { name: "Calculer le prix" });
export const create = (page: Page) =>
  aside(page).getByRole("button", { name: "Créer et envoyer le SMS" });
export const terms = (page: Page) => aside(page).getByLabel("Le client accepte les CGV");

/** Fill, calculate, accept the terms. */
export async function readyToCreate(page: Page, over: Parameters<typeof fillOrder>[1] = {}) {
  await fillOrder(page, over);
  await calculate(page).click();
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  await terms(page).check();
}
