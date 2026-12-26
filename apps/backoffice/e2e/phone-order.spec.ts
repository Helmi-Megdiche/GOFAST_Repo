import { expect, test, type Page } from "@playwright/test";
import {
  LOCALES,
  VIEWPORTS,
  alertOf,
  apiError,
  checkPage,
  fakeApi,
  me,
  type Call,
} from "./helpers";
import { ID_B, ITEMS, ORDER_RECEIVED } from "./orders-fixtures";
import {
  CALLER_E164,
  CALLER_PHONE,
  CATALOG,
  CREATED,
  CUSTOMER,
  CUSTOMER_ID,
  MERCHANT,
  QUOTE,
  QUOTE_ID,
  UNVERIFIED,
  ZONE_BARDO,
  ZONE_LAC,
} from "./phone-order-fixtures";

// BO-04 DR04 (A04): an order taken by phone, against a faked /v1. The fake answers are typed on the contract (phone-order-fixtures.ts).

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | "abort";
type Options = {
  role?: string;
  customer?: Reply;
  quote?: Reply;
  create?: Reply | ((n: number) => Reply);
  /** The body of GET /v1/services from its query; undefined is a 500. */
  services?: (search: string) => unknown;
};

async function setup(page: Page, options: Options = {}) {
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

const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
const label = (scope: Page | ReturnType<typeof region>, text: string) =>
  scope.getByLabel(new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\*?$`));
const calls = (api: Awaited<ReturnType<typeof setup>>, method: string, path: string) =>
  api.calls.filter((c) => c.method === method && c.path === path);

async function findCaller(page: Page) {
  await label(page, "Téléphone de l'appelant").fill(CALLER_PHONE);
  await page.getByRole("button", { name: "Rechercher" }).click();
}

/** The whole form of a customer who sends a small parcel from Lac 2 to Bardo, standard, cash at pickup. */
async function fillOrder(page: Page, over: { payment?: string; merchant?: boolean } = {}) {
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

const aside = (page: Page) => page.getByRole("complementary");
const calculate = (page: Page) => aside(page).getByRole("button", { name: "Calculer le prix" });
const create = (page: Page) => aside(page).getByRole("button", { name: "Créer et envoyer le SMS" });
const terms = (page: Page) => aside(page).getByLabel("Le client accepte les CGV");

/** Fill, calculate, accept the terms. */
async function readyToCreate(page: Page, over: Parameters<typeof fillOrder>[1] = {}) {
  await fillOrder(page, over);
  await calculate(page).click();
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  await terms(page).check();
}

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO-04 DR04 A04 in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await setup(page);
      await page.goto(`/${locale.code}/commandes/nouvelle`);
      await expect(page.locator("main h1")).toBeVisible();
      await expect(page.locator("#po-order > fieldset[disabled]")).toBeVisible();
      await checkPage(page, locale);
      // The form open, with the customer found and a price read: every part of the page is on screen.
      await page.locator("input[type=tel]").first().fill(CALLER_PHONE);
      await page.locator("form").first().getByRole("button").click();
      await expect(page.locator("#po-order > fieldset:not([disabled])")).toBeVisible();
      await page.locator("#po-order select").first().selectOption(ZONE_LAC);
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

for (const viewport of VIEWPORTS) {
  test(`BO-04 DR04 A04 with the price read, in fr at ${viewport.width}px: no horizontal scroll, axe`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const api = await setup(page, { customer: { status: 200, body: MERCHANT } });
    await page.goto("/fr/commandes/nouvelle");
    await readyToCreate(page, { payment: "Espèces à la livraison" });
    await create(page).click();
    await expect(
      page.getByText("Acceptez ces conditions pour payer à la livraison."),
    ).toBeVisible();
    await checkPage(page, LOCALES[0]);
    expect(api.unexpected).toEqual([]);
  });
}

test("BO-04 DR04 an agent finds the customer, reads the price and creates the order, which opens on A03", async ({
  page,
}) => {
  const api = await setup(page);
  await page.goto("/fr/commandes/nouvelle");
  await expect(page.locator("main h1")).toHaveText("Commande par téléphone");
  // Locked until a customer is found.
  await expect(create(page)).toBeDisabled();
  await expect(label(region(page, "Collecte"), "Nom de l'expéditeur")).toBeDisabled();

  await fillOrder(page);
  // The lookup asked for the E.164 phone; the phone is in no address of the page.
  expect(calls(api, "GET", "/v1/customers").map((c) => c.search)).toEqual([
    `?phone=${encodeURIComponent(CALLER_E164)}`,
  ]);
  expect(page.url()).not.toContain("20123456");
  expect(page.url()).not.toContain("20%20123");
  await expect(label(region(page, "Collecte"), "Nom de l'expéditeur")).toHaveValue("Amel B.");
  await expect(label(region(page, "Collecte"), "Téléphone de l'expéditeur")).toHaveValue(
    CALLER_E164,
  );
  await expect(label(region(page, "Collecte"), "Téléphone de l'expéditeur")).not.toBeEditable();

  // Nothing is created before a price is read to the customer.
  await create(page).click();
  await expect(aside(page).getByText("Calculez d'abord le prix.")).toBeVisible();
  expect(calls(api, "POST", "/v1/orders")).toHaveLength(0);

  await calculate(page).click();
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  // A line with no amount yet shows its placeholder, never 0.
  await expect(aside(page).getByText("[TVA]")).toBeVisible();
  await expect(aside(page).getByText("[PRIX]").first()).toBeVisible();
  // T38 R207: two surcharges, each named with its own amount and ceiling.
  const surcharge = (name: string) =>
    aside(page)
      .locator("dt", { hasText: `Majoration ${name}` })
      .locator("xpath=..");
  await expect(surcharge("nuit")).toContainText("0,500");
  await expect(surcharge("nuit")).toContainText("0,900");
  await expect(surcharge("forte demande")).toContainText("0,830");
  await expect(surcharge("forte demande")).toContainText("1,000");
  await expect(aside(page).getByText(/Prix garanti jusqu'à/)).toBeVisible();
  const quote = calls(api, "POST", "/v1/quotes");
  expect(quote).toHaveLength(1);
  expect(quote[0]!.body).toEqual({
    service: "standard",
    parcel_type: "small",
    parcels: [{ weight_g: 2000 }],
    pickup_start_at: expect.any(String),
    packaging: false,
    fragile: false,
    declared_value_millimes: null,
    departure: { text: "Avenue Habib Bourguiba", landmark: "Près du café", zone_id: ZONE_LAC },
    arrival: { text: "Rue du Bardo 12", landmark: "", zone_id: ZONE_BARDO },
    customer_id: CUSTOMER_ID,
  });

  // The terms are the customer's: the agent ticks them.
  await create(page).click();
  await expect(page.getByText("Acceptez les conditions pour continuer.")).toBeVisible();
  expect(calls(api, "POST", "/v1/orders")).toHaveLength(0);
  await terms(page).check();
  await create(page).click();
  await expect(page).toHaveURL(new RegExp(`/fr/commandes/${ID_B}$`));
  await expect(page.locator("main h1")).toHaveText("FG-7K4M-2QXP");

  const orders = calls(api, "POST", "/v1/orders");
  expect(orders).toHaveLength(1);
  const slot = orders[0]!.body as { sender: { slot: { start_at: string } } };
  // R207: the price was asked for the pickup slot of the order.
  expect((quote[0]!.body as { pickup_start_at: string }).pickup_start_at).toBe(
    slot.sender.slot.start_at,
  );
  expect(orders[0]!.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
  expect(orders[0]!.body).toEqual({
    quote_id: QUOTE_ID,
    accepted_total_millimes: 8330,
    customer_id: CUSTOMER_ID,
    sender: {
      name: "Amel B.",
      phone: CALLER_E164,
      address: { text: "Avenue Habib Bourguiba", landmark: "Près du café", zone_id: ZONE_LAC },
      slot: { start_at: slot.sender.slot.start_at, end_at: expect.any(String) },
    },
    recipient: {
      name: "Rim A.",
      phone: "+21650123112",
      address: { text: "Rue du Bardo 12", landmark: "", zone_id: ZONE_BARDO },
      instructions: "",
      sms_locale: "ar",
      save: false,
    },
    parcel: {
      type: "small",
      parcels: [{ weight_g: 2000 }],
      content: "Documents",
      declared_value_millimes: null,
      fragile: false,
      packaging: false,
    },
    service: { code: "standard", slot: null },
    payment_mode: "cashPickup",
    freight_payer_accepted: false,
    terms_accepted: true,
  });
  expect(api.unexpected).toEqual([]);
});

test("BO-04 DR04 a price calculated for other fields is cleared by any change of a priced field", async ({
  page,
}) => {
  const api = await setup(page);
  await page.goto("/fr/commandes/nouvelle");
  await fillOrder(page);
  await calculate(page).click();
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  // The content is not priced: the price stays.
  await label(region(page, "Colis et service"), "Contenu").fill("Contrat");
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  // The weight is: the price is gone and the request is not sent again by itself.
  await label(region(page, "Colis et service"), "Poids estimé (kg)").fill("3");
  await expect(aside(page).getByText("8,330 TND")).toBeHidden();
  await expect(aside(page).getByText("Le prix s'affiche ici une fois calculé.")).toBeVisible();
  expect(calls(api, "POST", "/v1/quotes")).toHaveLength(1);
});

test("BO-04 DR04 several parcels have one weight each, in grams in the request", async ({
  page,
}) => {
  const api = await setup(page);
  await page.goto("/fr/commandes/nouvelle");
  await fillOrder(page);
  const parcels = region(page, "Colis et service");
  await label(parcels, "Nombre de colis").fill("2");
  await label(parcels, "Poids du colis 1 (kg)").fill("2");
  await label(parcels, "Poids du colis 2 (kg)").fill("0,5");
  await calculate(page).click();
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  expect((calls(api, "POST", "/v1/quotes")[0]!.body as { parcels: unknown }).parcels).toEqual([
    { weight_g: 2000 },
    { weight_g: 500 },
  ]);
});

test("BO-04 DR04 a phone with no account says so and keeps the form locked", async ({ page }) => {
  const api = await setup(page, { customer: apiError(404, "NOT_FOUND") });
  await page.goto("/fr/commandes/nouvelle");
  await findCaller(page);
  await expect(
    page.getByText(
      "Aucun compte client avec ce téléphone. Envoyez un code à l'appelant pour prendre sa commande.",
    ),
  ).toBeVisible();
  await expect(label(region(page, "Collecte"), "Nom de l'expéditeur")).toBeDisabled();
  await expect(create(page)).toBeDisabled();
  expect(calls(api, "POST", "/v1/orders")).toHaveLength(0);
  expect(api.unexpected).toEqual([]);
});

test("BO-04 DR04 R102 a customer whose phone is not verified must verify it first: the form stays locked", async ({
  page,
}) => {
  const api = await setup(page, { customer: { status: 200, body: UNVERIFIED } });
  await page.goto("/fr/commandes/nouvelle");
  await findCaller(page);
  await expect(page.getByText(/Le téléphone de ce client n'est pas encore vérifié/)).toBeVisible();
  await expect(label(region(page, "Collecte"), "Nom de l'expéditeur")).toBeDisabled();
  await expect(create(page)).toBeDisabled();
  expect(calls(api, "POST", "/v1/orders")).toHaveLength(0);
});

test("BO-04 DR04 a phone that is not a Tunisian number is refused with no request, and too many lookups say so", async ({
  page,
}) => {
  const api = await setup(page, { customer: apiError(429, "TOO_MANY_ATTEMPTS") });
  await page.goto("/fr/commandes/nouvelle");
  await label(page, "Téléphone de l'appelant").fill("12 34");
  await page.getByRole("button", { name: "Rechercher" }).click();
  await expect(page.getByText(/Numéro invalide/)).toBeVisible();
  expect(calls(api, "GET", "/v1/customers")).toHaveLength(0);
  await label(page, "Téléphone de l'appelant").fill(CALLER_PHONE);
  await page.getByRole("button", { name: "Rechercher" }).click();
  await expect(page.getByText("Trop de recherches. Réessayez dans un moment.")).toBeVisible();
});

test("BO-04 DR04 a merchant has the COD of each parcel and the account payment, a customer has neither", async ({
  page,
}) => {
  const customerApi = await setup(page);
  await page.goto("/fr/commandes/nouvelle");
  await findCaller(page);
  await expect(page.getByText(/Client connu/)).toBeVisible();
  await expect(label(region(page, "Colis et service"), "Contre-remboursement (TND)")).toHaveCount(
    0,
  );
  await expect(region(page, "Règlement").getByRole("radio", { name: /Compte client/ })).toHaveCount(
    0,
  );
  expect(customerApi.unexpected).toEqual([]);
});

test("R206 BO-04 a merchant is offered the services of its contract's grid, not those of the general one", async ({
  page,
}) => {
  const offer = CATALOG.offers[0]!;
  const api = await setup(page, {
    customer: { status: 200, body: MERCHANT },
    services: (search) => ({
      ...CATALOG,
      offers: search.includes("customer_id=")
        ? [{ ...offer, code: "scheduled" }]
        : [{ ...offer, code: "express" }],
    }),
  });
  await page.goto("/fr/commandes/nouvelle");
  const parcel = region(page, "Colis et service");
  await expect(parcel.getByRole("radio", { name: /Programmée/ })).toHaveCount(0);
  await findCaller(page);
  await expect(parcel.getByRole("radio", { name: /Programmée/ })).toBeVisible();
  await expect(parcel.getByRole("radio", { name: /Express/ })).toHaveCount(0);
  expect(calls(api, "GET", "/v1/services").map((c) => c.search)).toEqual([
    "",
    `?customer_id=${MERCHANT.id}`,
  ]);
});

test("R206 BO-04 when the contract's offers cannot be read, the page says that these are the general ones", async ({
  page,
}) => {
  await setup(page, {
    customer: { status: 200, body: MERCHANT },
    services: (search) => (search ? undefined : CATALOG),
  });
  // The phone cannot change while its answer is on the way.
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/v1/customers?**", async (route) => {
    await held;
    await route.fallback();
  });
  await page.goto("/fr/commandes/nouvelle");
  await findCaller(page);
  const phone = label(page, "Téléphone de l'appelant");
  await expect(phone).not.toBeEditable();
  answer();
  await expect(page.getByText("Impossible de charger les offres du contrat")).toBeVisible();
  await expect(phone).toBeEditable();
});

test("BO-04 DR04 a merchant: COD per parcel in millimes and payment on account in the order", async ({
  page,
}) => {
  const api = await setup(page, { customer: { status: 200, body: MERCHANT } });
  await page.goto("/fr/commandes/nouvelle");
  await fillOrder(page, { payment: "Compte client" });
  await expect(page.getByText(/Client connu : .*commerçant/)).toBeVisible();
  const parcels = region(page, "Colis et service");
  await label(parcels, "Contre-remboursement (TND)").fill("45,000");
  await calculate(page).click();
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  await terms(page).check();
  await create(page).click();
  await expect(page).toHaveURL(new RegExp(`/fr/commandes/${ID_B}$`));
  const body = calls(api, "POST", "/v1/orders")[0]!.body as {
    parcel: { cod_millimes: number[] };
    payment_mode: string;
    customer_id: string;
  };
  expect(body.parcel.cod_millimes).toEqual([45000]);
  expect(body.payment_mode).toBe("account");
  expect(body.customer_id).toBe(MERCHANT.id);
});

test("BO-04 DR04 R607 cash on delivery needs the freight terms ticked, and the order carries them", async ({
  page,
}) => {
  const api = await setup(page);
  await page.goto("/fr/commandes/nouvelle");
  await fillOrder(page, { payment: "Espèces à la livraison" });
  await calculate(page).click();
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  await terms(page).check();
  await create(page).click();
  await expect(page.getByText("Acceptez ces conditions pour payer à la livraison.")).toBeVisible();
  expect(calls(api, "POST", "/v1/orders")).toHaveLength(0);
  await region(page, "Règlement").getByRole("checkbox").check();
  await create(page).click();
  await expect(page).toHaveURL(new RegExp(`/fr/commandes/${ID_B}$`));
  expect(
    (calls(api, "POST", "/v1/orders")[0]!.body as { freight_payer_accepted: boolean })
      .freight_payer_accepted,
  ).toBe(true);
});

const refused = (name: string, reason: string) => ({
  status: 422,
  body: {
    error: {
      code: "RULE_REFUSED",
      message: "SERVER TEXT, never shown",
      fields: [{ name, reason }],
      trace_id: "tr-e2e",
    },
  },
});

test("BO-04 DR04 422 phoneRequired is shown with the customer", async ({ page }) => {
  await setup(page, { create: refused("sender.phone", "phoneRequired") });
  await page.goto("/fr/commandes/nouvelle");
  await readyToCreate(page);
  await create(page).click();
  await expect(
    region(page, "Client").getByText(
      "Le téléphone de l'expéditeur doit être celui du compte client.",
    ),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/commandes\/nouvelle$/);
});

test("BO-04 DR04 422 phoneNotVerified on customer_id is shown with the customer", async ({
  page,
}) => {
  await setup(page, { create: refused("customer_id", "phoneNotVerified") });
  await page.goto("/fr/commandes/nouvelle");
  await readyToCreate(page);
  await create(page).click();
  await expect(
    region(page, "Client").getByText(/Le téléphone de ce client n'est pas encore vérifié/),
  ).toBeVisible();
});

test("DR13 A11: BO-04 422 accountSuspended is shown with the customer", async ({ page }) => {
  await setup(page, { create: refused("customer_id", "accountSuspended") });
  await page.goto("/fr/commandes/nouvelle");
  await readyToCreate(page);
  await create(page).click();
  await expect(region(page, "Client").getByText(/Ce client est suspendu/)).toBeVisible();
  await expect(page).toHaveURL(/\/commandes\/nouvelle$/);
});

test("BO-04 DR04 422 contractRequired is shown on the payment", async ({ page }) => {
  await setup(page, {
    customer: { status: 200, body: MERCHANT },
    create: refused("payment_mode", "contractRequired"),
  });
  await page.goto("/fr/commandes/nouvelle");
  await readyToCreate(page, { payment: "Compte client" });
  await create(page).click();
  await expect(
    region(page, "Règlement").getByText(
      "Ce compte n'a pas de contrat validé : le règlement sur compte est refusé.",
    ),
  ).toBeVisible();
});

test("BO-04 DR04 422 quoteChanged clears the price and asks to calculate again", async ({
  page,
}) => {
  await setup(page, { create: refused("accepted_total_millimes", "quoteChanged") });
  await page.goto("/fr/commandes/nouvelle");
  await readyToCreate(page);
  await create(page).click();
  await expect(
    aside(page)
      .getByText(/Le prix a changé\. Recalculez-le/)
      .first(),
  ).toBeVisible();
  await expect(aside(page).getByText("8,330 TND")).toBeHidden();
});

test("BO-04 DR04 410 QUOTE_EXPIRED says the price expired and clears it", async ({ page }) => {
  const api = await setup(page, { create: apiError(410, "QUOTE_EXPIRED") });
  await page.goto("/fr/commandes/nouvelle");
  await readyToCreate(page);
  await create(page).click();
  await expect(
    alertOf(page).getByText("Le prix a expiré. Recalculez-le et relisez-le au client."),
  ).toBeVisible();
  await expect(aside(page).getByText("8,330 TND")).toBeHidden();
  await expect(page).toHaveURL(/\/commandes\/nouvelle$/);
  // Calculate again, and the order can be sent.
  await calculate(page).click();
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  expect(calls(api, "POST", "/v1/quotes")).toHaveLength(2);
});

test("BO-04 DR04 a quote refused for an address out of zone says so, and no order can be created", async ({
  page,
}) => {
  const api = await setup(page, {
    quote: {
      status: 422,
      body: {
        error: {
          code: "RULE_REFUSED",
          message: "x",
          fields: [{ name: "arrival", reason: "outOfZone" }],
          trace_id: "t",
        },
      },
    },
  });
  await page.goto("/fr/commandes/nouvelle");
  await fillOrder(page);
  await calculate(page).click();
  // M2: it says which address is out of zone.
  await expect(aside(page).getByText("L'adresse de livraison est hors zone.")).toBeVisible();
  await expect(aside(page).getByText("L'adresse de collecte est hors zone.")).toBeHidden();
  await create(page).click();
  expect(calls(api, "POST", "/v1/orders")).toHaveLength(0);
});

const retry = (page: Page) => aside(page).getByRole("button", { name: "Réessayer" });
const ordersLink = (page: Page) =>
  aside(page).getByRole("link", { name: "Voir la liste des commandes" });
const content = (page: Page) => label(region(page, "Colis et service"), "Contenu");

test("BO-04 DR04 R202 a cut freezes the form: only Réessayer (same key, same bytes) and the orders list are left", async ({
  page,
}) => {
  const api = await setup(page, {
    create: (n) => (n === 0 ? "abort" : { status: 201, body: CREATED }),
  });
  await page.goto("/fr/commandes/nouvelle");
  await readyToCreate(page);
  await create(page).click();
  await expect(alertOf(page).getByText(/la commande a peut-être été créée/)).toBeVisible();
  // Frozen: no field, no quote, no terms, no new search can change what the retry sends.
  await expect(content(page)).toBeDisabled();
  await expect(calculate(page)).toBeDisabled();
  await expect(terms(page)).toBeDisabled();
  await expect(label(page, "Téléphone de l'appelant")).toBeDisabled();
  await expect(ordersLink(page)).toBeVisible();
  await expect(create(page)).toBeHidden();
  await retry(page).click();
  await expect(page).toHaveURL(new RegExp(`/fr/commandes/${ID_B}$`));
  const sent = calls(api, "POST", "/v1/orders");
  expect(sent).toHaveLength(2);
  expect(sent[0]!.headers["idempotency-key"]).toBe(sent[1]!.headers["idempotency-key"]);
  expect(sent[1]!.body).toEqual(sent[0]!.body);
});

test("BO-04 DR04 R202 a 5xx, then a 403 on the retry: the 403 proves nothing about the lost request, so the form stays frozen with the same key", async ({
  page,
}) => {
  const api = await setup(page, {
    create: (n) =>
      n === 0
        ? apiError(500, "INTERNAL_ERROR")
        : n === 1
          ? apiError(403, "ACCESS_DENIED")
          : { status: 201, body: CREATED },
  });
  await page.goto("/fr/commandes/nouvelle");
  await readyToCreate(page);
  await create(page).click();
  await expect(content(page)).toBeDisabled();
  await retry(page).click();
  await expect(
    alertOf(page).getByText("Vous n'avez pas le droit de créer une commande par téléphone."),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/commandes\/nouvelle$/);
  // Still frozen: no edit, no new key, no new body; only the same retry is offered.
  await expect(content(page)).toBeDisabled();
  await expect(retry(page)).toBeVisible();
  expect(calls(api, "POST", "/v1/orders")).toHaveLength(2);
  await retry(page).click();
  await expect(page).toHaveURL(new RegExp(`/fr/commandes/${ID_B}$`));
  const sent = calls(api, "POST", "/v1/orders");
  expect(sent).toHaveLength(3);
  expect(sent[1]!.headers["idempotency-key"]).toBe(sent[0]!.headers["idempotency-key"]);
  expect(sent[2]!.headers["idempotency-key"]).toBe(sent[0]!.headers["idempotency-key"]);
  expect(sent[2]!.body).toEqual(sent[0]!.body);
});

test("BO-04 DR04 R202 a refusal (422) lifts the freeze: the next try, with an edit, has a new key", async ({
  page,
}) => {
  const api = await setup(page, {
    create: (n) =>
      n === 0 ? refused("sender.slot", "slotInvalid") : { status: 201, body: CREATED },
  });
  await page.goto("/fr/commandes/nouvelle");
  await readyToCreate(page);
  await create(page).click();
  await expect(content(page)).toBeEnabled();
  await label(region(page, "Collecte"), "Créneau de collecte").selectOption({ index: 2 });
  // R207: another pickup slot is another price: it is calculated again before the next try.
  await expect(aside(page).getByText("8,330 TND")).toHaveCount(0);
  await calculate(page).click();
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  await create(page).click();
  await expect(page).toHaveURL(new RegExp(`/fr/commandes/${ID_B}$`));
  const sent = calls(api, "POST", "/v1/orders");
  expect(sent).toHaveLength(2);
  expect(sent[1]!.headers["idempotency-key"]).not.toBe(sent[0]!.headers["idempotency-key"]);
});

test("BO-04 DR04 R202 409 KEY_REUSED keeps the form frozen and says to check the orders list", async ({
  page,
}) => {
  const api = await setup(page, { create: apiError(409, "IDEMPOTENCY_KEY_REUSED") });
  await page.goto("/fr/commandes/nouvelle");
  await readyToCreate(page);
  await create(page).click();
  await expect(alertOf(page).getByText(/Vérifiez dans la liste des commandes/)).toBeVisible();
  await expect(content(page)).toBeDisabled();
  await expect(retry(page)).toBeVisible();
  await expect(ordersLink(page)).toBeVisible();
  expect(calls(api, "POST", "/v1/orders")).toHaveLength(1);
});

test("BO-04 DR04 R607 the freight box is unticked, and the order refused locally, once the quote changes", async ({
  page,
}) => {
  const api = await setup(page);
  await page.goto("/fr/commandes/nouvelle");
  await fillOrder(page, { payment: "Espèces à la livraison" });
  const box = region(page, "Règlement").getByRole("checkbox");
  // No quote yet: the box cannot be ticked, and the amount is a placeholder.
  await expect(box).toBeDisabled();
  await calculate(page).click();
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  await expect(box).toBeEnabled();
  await box.check();
  await terms(page).check();
  // Another weight clears the quote, and the tick with it; the new quote starts unticked.
  await label(region(page, "Colis et service"), "Poids estimé (kg)").fill("3");
  await expect(box).toBeDisabled();
  await expect(box).not.toBeChecked();
  await calculate(page).click();
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  await expect(box).not.toBeChecked();
  await create(page).click();
  await expect(page.getByText("Acceptez ces conditions pour payer à la livraison.")).toBeVisible();
  expect(calls(api, "POST", "/v1/orders")).toHaveLength(0);
});

test("R504 R607 T43 the return fee read to the customer is the quote's, not the catalog's, and a new quote unticks the box", async ({
  page,
}) => {
  // No 5,000 in the price lines, so any 5,000 on the page would be the catalog's return fee.
  const quoted = (id: string, retry: number, back: number, travel: number) => ({
    ...QUOTE,
    id,
    lines: QUOTE.lines.map((line) =>
      line.kind === "base"
        ? { ...line, unit_millimes: 4000, millimes: 4000 }
        : line.kind === "distance"
          ? { ...line, unit_millimes: 3000, millimes: 3000 }
          : line,
    ),
    announced_fees: {
      retry_fee_millimes: retry,
      return_fee_millimes: back,
      travel_fee_millimes: travel,
    },
  });
  const quotes = [
    quoted(QUOTE_ID, 2000, 7000, 9000),
    quoted("9c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d02", 0, 7500, 9500),
  ];
  let asked = 0;
  const catalog = {
    ...CATALOG,
    extras: CATALOG.extras.map((extra) =>
      extra.code === "return" ? { ...extra, fee_millimes: 5000 } : extra,
    ),
  };
  await fakeApi(page, {
    me: me("agent"),
    orders: { status: 200, body: { items: ITEMS, next_cursor: null } },
    order: { status: 200, body: ORDER_RECEIVED },
    handlers: [
      (call: Call) => {
        if (call.path === "/v1/services") return { status: 200, body: catalog };
        if (call.path === "/v1/customers") return { status: 200, body: CUSTOMER };
        if (call.path === "/v1/quotes") return { status: 201, body: quotes[Math.min(asked++, 1)] };
        return undefined;
      },
    ],
  });
  await page.goto("/fr/commandes/nouvelle");
  await fillOrder(page, { payment: "Espèces à la livraison" });
  const settlement = region(page, "Règlement");
  const box = settlement.getByRole("checkbox");
  const boxText = settlement.getByText(/Le client accepte que/);
  const fee = (term: string) =>
    aside(page).locator("dt", { hasText: term }).locator("xpath=following-sibling::dd[1]");

  await expect(boxText).toContainText("le retour ([TARIF])");
  await expect(aside(page).getByText("Si la collecte ou la livraison échoue")).toBeHidden();

  await calculate(page).click();
  await expect(boxText).toContainText("le retour (7,000 TND)");
  await expect(aside(page).getByText("Si la collecte ou la livraison échoue")).toBeVisible();
  await expect(fee("Frais d'un nouvel essai")).toHaveText("2,000 TND");
  await expect(fee("Frais de retour")).toHaveText("7,000 TND");
  await expect(fee("Collecte impossible à cause du client")).toHaveText("9,000 TND");
  await expect(page.locator("main")).not.toContainText(/(?<![\d,])5,000/);
  await box.check();

  // The same fields, asked again: a second quote replaces the accepted one.
  await calculate(page).click();
  await expect(boxText).toContainText("le retour (7,500 TND)");
  await expect(box).not.toBeChecked();
  await expect(fee("Frais d'un nouvel essai")).toHaveText("Gratuit");
  await expect(fee("Frais de retour")).toHaveText("7,500 TND");
  await expect(fee("Collecte impossible à cause du client")).toHaveText("9,500 TND");
  await expect(page.locator("main")).not.toContainText(/(?<![\d,])5,000/);
});

test("BO-04 DR04 a count typed in Arabic-Indic digits shows that many weight fields", async ({
  page,
}) => {
  await setup(page);
  await page.goto("/fr/commandes/nouvelle");
  await fillOrder(page);
  await label(region(page, "Colis et service"), "Nombre de colis").fill("\u0662");
  await expect(label(region(page, "Colis et service"), "Poids du colis 2 (kg)")).toBeVisible();
});

test("BO-04 DR04 422 returnFeeDue is said on the payment", async ({ page }) => {
  await setup(page, { create: refused("payment_mode", "returnFeeDue") });
  await page.goto("/fr/commandes/nouvelle");
  await readyToCreate(page);
  await create(page).click();
  await expect(region(page, "Règlement").getByText(/doit des frais de retour/)).toBeVisible();
});

test("BO-04 DR04 Annuler goes back to A02", async ({ page }) => {
  await setup(page);
  await page.goto("/fr/commandes/nouvelle");
  await aside(page).getByRole("link", { name: "Annuler" }).click();
  await expect(page).toHaveURL(/\/fr\/commandes$/);
});

const DR04_ROLES = ["agent", "operations", "admin"] as const;
const OPEN_ORDERS_ONLY = ["logistics", "customer_service"] as const;

/** A02 reads the services once itself, for its zone filter (ZB1): waited for, so what comes after belongs to the next page. */
const listZonesRead = (api: Awaited<ReturnType<typeof setup>>) =>
  expect.poll(() => calls(api, "GET", "/v1/services").length).toBe(1);

for (const role of DR04_ROLES) {
  test(`BO-04 DR04 the ${role} sees the link on A02 and opens the page`, async ({ page }) => {
    const api = await setup(page, { role });
    await page.goto("/fr/commandes");
    await listZonesRead(api);
    await page.getByRole("link", { name: "Nouvelle commande" }).click();
    await expect(page).toHaveURL(/\/fr\/commandes\/nouvelle$/);
    await expect(page.locator("main h1")).toHaveText("Commande par téléphone");
    await expect.poll(() => calls(api, "GET", "/v1/services").length).toBe(2);
  });
}

for (const role of OPEN_ORDERS_ONLY) {
  test(`BO-04 DR04 the ${role} sees no link on A02 and gets no access to the page, with no request`, async ({
    page,
  }) => {
    const api = await setup(page, { role });
    await page.goto("/fr/commandes");
    await expect(page.getByRole("table")).toBeVisible();
    await expect(page.getByRole("link", { name: "Nouvelle commande" })).toHaveCount(0);
    await listZonesRead(api);
    await page.goto("/fr/commandes/nouvelle");
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    expect(calls(api, "GET", "/v1/services")).toHaveLength(1);
    expect(calls(api, "GET", "/v1/customers")).toHaveLength(0);
    expect(api.unexpected).toEqual([]);
  });
}

for (const role of ["management", "accountant", "cashier"] as const) {
  test(`BO-04 DR04 the ${role} gets no access to the page (no DR03 either)`, async ({ page }) => {
    const api = await setup(page, { role });
    await page.goto("/fr/commandes/nouvelle");
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    expect(calls(api, "GET", "/v1/services")).toHaveLength(0);
  });
}

// CMD-10 R204 (XA2): the promo code of a phone order.

/** The quote of the small parcel with 20 % off its transport: 8,330 - 1,400. */
const WITH_CODE = {
  ...QUOTE,
  id: "9c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d02",
  promo_code: "BIENVENUE",
  lines: [
    ...QUOTE.lines.slice(0, 6),
    { kind: "discount" as const, unit_millimes: -1400, count: 1, millimes: -1400 },
    ...QUOTE.lines.slice(6),
  ],
  total_millimes: 6930,
};
const promoRefused = {
  status: 422,
  body: {
    error: {
      code: "RULE_REFUSED",
      message: "SERVER TEXT, never shown",
      fields: [{ name: "promo_code", reason: "promoInvalid" }],
      trace_id: "tr-e2e",
    },
  },
};
/** The quote answers by the code asked: `BIENVENUE` discounts, `TROP` is limited, any other is refused. `stopped` turns the good one bad. */
async function promoSetup(page: Page, options: { create?: Reply } = {}) {
  const state = { stopped: false };
  const api = await fakeApi(page, {
    me: me("agent"),
    order: { status: 200, body: ORDER_RECEIVED },
    handlers: [
      (call: Call) => {
        if (call.method === "GET" && call.path === "/v1/services")
          return { status: 200, body: CATALOG };
        if (call.method === "GET" && call.path === "/v1/customers")
          return { status: 200, body: CUSTOMER };
        if (call.method === "POST" && call.path === "/v1/quotes") {
          const code = (call.body as { promo_code?: string }).promo_code;
          if (!code) return { status: 201, body: QUOTE };
          if (code === "TROP") return apiError(429, "RATE_LIMITED");
          return code === "BIENVENUE" && !state.stopped
            ? { status: 201, body: WITH_CODE }
            : promoRefused;
        }
        if (call.method === "POST" && call.path === "/v1/orders")
          return options.create ?? { status: 201, body: CREATED };
        return undefined;
      },
    ],
  });
  return { api, state };
}
const codes = (api: Awaited<ReturnType<typeof setup>>) =>
  calls(api, "POST", "/v1/quotes").map((c) => (c.body as { promo_code?: string }).promo_code);
const codeField = (page: Page) => aside(page).getByRole("textbox", { name: /Code promo/ });
const apply = (page: Page) => aside(page).getByRole("button", { name: "Appliquer" });

test("CMD-10 a code is applied, sent with every new price and with the order", async ({ page }) => {
  const { api } = await promoSetup(page);
  await page.goto("/fr/commandes/nouvelle");
  await fillOrder(page);
  await calculate(page).click();
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  await codeField(page).fill("bien venue");
  await expect(aside(page).getByText(/n'est pas compté dans le prix/)).toBeVisible();
  await codeField(page).press("Enter");
  await expect(aside(page).getByText("6,930 TND")).toBeVisible();
  await expect(codeField(page)).toHaveValue("BIENVENUE");
  const discount = aside(page).locator("dt", { hasText: "Remise (BIENVENUE)" }).locator("xpath=..");
  await expect(discount).toContainText(/-1,400\sTND/);
  await expect(aside(page).getByText("Code BIENVENUE appliqué.")).toBeVisible();

  // A priced field changes: the price goes, and the next one is asked with the code.
  await label(region(page, "Colis et service"), "Poids estimé (kg)").fill("3");
  await expect(aside(page).getByText("6,930 TND")).toHaveCount(0);
  await calculate(page).click();
  await expect(aside(page).getByText("6,930 TND")).toBeVisible();
  expect(codes(api)).toEqual([undefined, "BIENVENUE", "BIENVENUE"]);
  await terms(page).check();
  await create(page).click();
  await expect(page).toHaveURL(new RegExp(`/commandes/${ID_B}$`));
  expect(calls(api, "POST", "/v1/orders")[0]!.body).toMatchObject({
    quote_id: WITH_CODE.id,
    accepted_total_millimes: 6930,
  });
  expect(api.unexpected).toEqual([]);
});

test("CMD-10 a refused or limited code is said on the field and the price without it stays", async ({
  page,
}) => {
  const { api } = await promoSetup(page);
  await page.goto("/fr/commandes/nouvelle");
  await fillOrder(page);
  // Before any price: the code is refused, and the price without it is asked.
  await codeField(page).fill("FAUX");
  await apply(page).click();
  await expect(codeField(page)).toHaveAccessibleDescription(
    "Ce code promo n'est pas valable pour cette commande.",
  );
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  expect(codes(api)).toEqual(["FAUX", undefined]);
  // With a price on screen it stays as it is: nothing else is asked.
  await codeField(page).fill("TROP");
  await apply(page).click();
  await expect(codeField(page)).toHaveAccessibleDescription(/trop d'essais/);
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  expect(codes(api)).toEqual(["FAUX", undefined, "TROP"]);
  // Too short to be a code: not sent.
  await codeField(page).fill("ab");
  await apply(page).click();
  await expect(codeField(page)).toHaveAccessibleDescription(/n'est pas valable/);
  expect(codes(api)).toHaveLength(3);
  await codeField(page).fill("");
  await terms(page).check();
  await create(page).click();
  await expect(page).toHaveURL(new RegExp(`/commandes/${ID_B}$`));
  expect(calls(api, "POST", "/v1/orders")[0]!.body).toMatchObject({ quote_id: QUOTE_ID });
});

test("CMD-10 a code typed but not applied blocks the creation: nothing is sent", async ({
  page,
}) => {
  const { api } = await promoSetup(page);
  await page.goto("/fr/commandes/nouvelle");
  await readyToCreate(page);
  await codeField(page).fill("BIENVENUE");
  await create(page).click();
  await expect(codeField(page)).toHaveAccessibleDescription(
    "Appliquez le code ou effacez-le avant de créer la commande.",
  );
  await expect(codeField(page)).toHaveAttribute("aria-invalid", "true");
  await expect(codeField(page)).toBeFocused();
  expect(calls(api, "POST", "/v1/orders")).toHaveLength(0);
  await apply(page).click();
  await expect(aside(page).getByText("6,930 TND")).toBeVisible();
  await create(page).click();
  await expect(page).toHaveURL(new RegExp(`/commandes/${ID_B}$`));
  expect(calls(api, "POST", "/v1/orders")[0]!.body).toMatchObject({ quote_id: WITH_CODE.id });
});

test("CMD-10 a code that stops being valid leaves the next price; removing it asks again", async ({
  page,
}) => {
  const { api, state } = await promoSetup(page);
  await page.goto("/fr/commandes/nouvelle");
  await fillOrder(page);
  await codeField(page).fill("BIENVENUE");
  await apply(page).click();
  await expect(aside(page).getByText("6,930 TND")).toBeVisible();
  await aside(page).getByRole("button", { name: "Retirer le code" }).click();
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  await expect(codeField(page)).toHaveValue("");

  await codeField(page).fill("BIENVENUE");
  await apply(page).click();
  await expect(aside(page).getByText("6,930 TND")).toBeVisible();
  state.stopped = true;
  await label(region(page, "Colis et service"), "Poids estimé (kg)").fill("3");
  await calculate(page).click();
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  await expect(codeField(page)).toHaveAccessibleDescription(/n'est pas valable/);
  expect(codes(api)).toEqual(["BIENVENUE", undefined, "BIENVENUE", "BIENVENUE", undefined]);
});

test("CMD-10 the order refused with promoInvalid: message, code removed, new price to accept", async ({
  page,
}) => {
  const { api } = await promoSetup(page, { create: promoRefused });
  await page.goto("/fr/commandes/nouvelle");
  await fillOrder(page, { payment: "Espèces à la livraison" });
  await codeField(page).fill("BIENVENUE");
  await apply(page).click();
  await expect(aside(page).getByText("6,930 TND")).toBeVisible();
  const freight = region(page, "Règlement").getByRole("checkbox");
  await freight.check();
  await terms(page).check();
  await create(page).click();
  await expect(aside(page).getByText(/il a été retiré/)).toBeVisible();
  await expect(codeField(page)).toHaveValue("");
  await expect(codeField(page)).toHaveAccessibleDescription(/n'est pas valable/);
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  // R607: a new price, so the freight box is to tick again.
  await expect(freight).not.toBeChecked();
  expect(codes(api)).toEqual(["BIENVENUE", undefined]);
  expect(calls(api, "POST", "/v1/orders")).toHaveLength(1);
});

for (const [locale, discount] of [
  [LOCALES[1], "تخفيض"],
  [LOCALES[2], "Discount"],
] as const) {
  for (const viewport of VIEWPORTS) {
    test(`CMD-10 the promo code in ${locale.code} at ${viewport.width}px: the discount line, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await promoSetup(page);
      await page.goto(`/${locale.code}/commandes/nouvelle`);
      await page.locator("input[type=tel]").first().fill(CALLER_PHONE);
      await page.locator("form").first().getByRole("button").click();
      const fieldset = page.locator("#po-order");
      await expect(fieldset.locator("> fieldset:not([disabled])")).toBeVisible();
      const sections = fieldset.locator("section");
      await sections.nth(0).locator("input").nth(2).fill("Avenue Habib Bourguiba");
      await sections.nth(0).locator("select").first().selectOption(ZONE_LAC);
      await sections.nth(1).locator("input").nth(2).fill("Rue du Bardo 12");
      await sections.nth(1).locator("select").first().selectOption(ZONE_BARDO);
      await sections.nth(2).locator("select").first().selectOption("small");
      await sections.nth(2).locator("input[inputmode=decimal]").first().fill("2");
      await sections.nth(2).getByRole("radio").nth(1).check();
      const field = aside(page).getByRole("textbox");
      await field.fill("BIENVENUE");
      await field.press("Enter");
      await expect(aside(page).locator("dt", { hasText: "BIENVENUE" })).toContainText(discount);
      await checkPage(page, locale);
    });
  }
}

test("FE-03 BO-04 a parcel above the weight limit of its type is refused at its weight", async ({
  page,
}) => {
  await setup(page, {
    services: () => ({
      ...CATALOG,
      parcel_types: CATALOG.parcel_types.map((type) =>
        type.code === "small" ? { ...type, max_weight_g: 5000 } : type,
      ),
    }),
    quote: {
      status: 422,
      body: {
        error: {
          code: "RULE_REFUSED",
          message: "SERVER TEXT, never shown",
          fields: [{ name: "parcels.0.weight_g", reason: "tooHeavy" }],
          trace_id: "t",
        },
      },
    },
  });
  await page.goto("/fr/commandes/nouvelle");
  await fillOrder(page);
  const parcels = region(page, "Colis et service");
  await label(parcels, "Poids estimé (kg)").fill("6");
  await calculate(page).click();
  const message = "Ce type d'envoi est limité à 5 kg par colis.";
  await expect(label(parcels, "Poids estimé (kg)").locator("xpath=../..")).toContainText(message);
  await expect(aside(page)).toContainText(message);
  await expect(parcels).not.toContainText("Trop de colis");
});

// QH1 (BO-04, R102): the caller has no verified account and reads an SMS code to the agent.

const NEW_ID = "5e1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e03";
const ACCOUNT = { id: NEW_ID, kind: "customer", name: "", phone_verified: true } as const;
const SENDS = "/v1/customer-phone-checks";
const VERIFIES = "/v1/customer-phone-checks/verify";

const codeRefusal = (name: string, reason: string, details?: Record<string, number>): Reply => ({
  status: 422,
  body: {
    error: {
      code: "RULE_REFUSED",
      message: "SERVER TEXT, never shown",
      fields: [{ name, reason, ...(details ? { details } : {}) }],
      trace_id: "t",
    },
  },
});
const sent = (waitMs = 60_000): Reply => ({
  status: 202,
  body: {
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    resend_at: new Date(Date.now() + waitMs).toISOString(),
  },
});

type CodeOptions = Options & {
  send?: () => Reply;
  verify?: (n: number) => Reply;
  /** GET /v1/customers, by call: 0 is the search. */
  lookups?: (n: number) => Reply;
};

async function codeSetup(page: Page, options: CodeOptions = {}) {
  let verified = 0;
  let looked = 0;
  const api = await setup(page, options);
  api.handlers.unshift((call: Call) => {
    if (call.method === "POST" && call.path === SENDS) return (options.send ?? sent)();
    if (call.method === "POST" && call.path === VERIFIES)
      return options.verify?.(verified++) ?? { status: 200, body: ACCOUNT };
    if (call.method === "GET" && call.path === "/v1/customers")
      return options.lookups?.(looked++) ?? apiError(404, "NOT_FOUND");
    return undefined;
  });
  return api;
}

const card = (page: Page) => region(page, "Client");
const codeInput = (page: Page) =>
  card(page).getByRole("textbox", { name: "Code lu par l'appelant" });
const button = (page: Page, name: string) => card(page).getByRole("button", { name, exact: true });
const senderName = (page: Page) => label(region(page, "Collecte"), "Nom de l'expéditeur");

async function sendCode(page: Page) {
  await page.goto("/fr/commandes/nouvelle");
  await findCaller(page);
  await button(page, "Envoyer le code").click();
  await expect(codeInput(page)).toBeFocused();
}

test("BO-04 R102 an unknown phone: code, form open, price, order sent with the new account", async ({
  page,
}) => {
  const api = await codeSetup(page);
  await page.goto("/fr/commandes/nouvelle");
  await findCaller(page);
  await card(page).getByLabel("Langue du SMS").selectOption("ar");
  await button(page, "Envoyer le code").click();
  await expect(card(page).getByText(/Code envoyé au \+216 20 123 456\./)).toBeVisible();
  await expect(codeInput(page)).toBeFocused();
  await expect(codeInput(page)).toHaveAttribute("inputmode", "numeric");
  await expect(codeInput(page)).toHaveAttribute("autocomplete", "off");
  await expect(button(page, "Renvoyer un code")).toBeDisabled();
  await expect(card(page).getByText(/Nouvel envoi possible à/)).toBeVisible();
  await codeInput(page).fill("12a 34 5678");
  await expect(codeInput(page)).toHaveValue("123456");
  await button(page, "Vérifier le code").click();

  await expect(card(page).getByText(/Le nom de l'expéditeur, dans la collecte/)).toBeVisible();
  await expect(card(page).getByText(/Client connu/)).toHaveCount(0);
  await expect(codeInput(page)).toHaveCount(0);
  await expect(senderName(page)).toBeFocused();
  await expect(senderName(page)).toHaveValue("");
  expect(calls(api, "POST", SENDS).map((c) => c.body)).toEqual([
    { phone: CALLER_E164, locale: "ar" },
  ]);
  expect(calls(api, "POST", VERIFIES).map((c) => c.body)).toEqual([
    { phone: CALLER_E164, locale: "ar", code: "123456" },
  ]);
  expect(page.url()).not.toContain("123456");

  const pickup = region(page, "Collecte");
  await senderName(page).fill("Amel B.");
  await label(pickup, "Adresse de collecte").fill("Avenue Habib Bourguiba");
  await label(pickup, "Délégation").selectOption(ZONE_LAC);
  await label(pickup, "Créneau de collecte").selectOption({ index: 1 });
  const delivery = region(page, "Livraison");
  await label(delivery, "Nom du destinataire").fill("Rim A.");
  await label(delivery, "Téléphone").fill("50 123 112");
  await label(delivery, "Adresse de livraison").fill("Rue du Bardo 12");
  await label(delivery, "Délégation").selectOption(ZONE_BARDO);
  const parcels = region(page, "Colis et service");
  await label(parcels, "Type d'envoi").selectOption("small");
  await label(parcels, "Poids estimé (kg)").fill("2");
  await label(parcels, "Contenu").fill("Documents");
  await parcels.getByRole("radio", { name: /Standard/ }).check();
  await region(page, "Règlement")
    .getByRole("radio", { name: /Espèces à l'enlèvement/ })
    .check();
  await calculate(page).click();
  await expect(aside(page).getByText("8,330 TND")).toBeVisible();
  await terms(page).check();
  await create(page).click();
  await expect(page).toHaveURL(new RegExp(`/fr/commandes/${ID_B}$`));
  expect(calls(api, "POST", "/v1/orders")[0]!.body).toMatchObject({
    customer_id: NEW_ID,
    sender: { name: "Amel B.", phone: CALLER_E164 },
  });
  expect(api.unexpected).toEqual([]);
});

test("BO-04 R102 wrong codes count down, then an expired one; a short code is not sent", async ({
  page,
}) => {
  const api = await codeSetup(page, {
    verify: (n) =>
      n < 2
        ? codeRefusal("code", "wrong", { attempts_left: 2 - n })
        : codeRefusal("code", n === 2 ? "expired" : "noCode"),
  });
  await sendCode(page);
  await codeInput(page).fill("12");
  await button(page, "Vérifier le code").click();
  await expect(codeInput(page)).toHaveAccessibleDescription("Saisissez le code à 6 chiffres.");
  expect(calls(api, "POST", VERIFIES)).toHaveLength(0);
  await codeInput(page).fill("111111");
  await button(page, "Vérifier le code").click();
  await expect(codeInput(page)).toHaveAccessibleDescription("Code incorrect. Il reste 2 essais.");
  await button(page, "Vérifier le code").click();
  await expect(codeInput(page)).toHaveAccessibleDescription("Code incorrect. Il reste 1 essai.");
  for (let i = 0; i < 2; i++) {
    await button(page, "Vérifier le code").click();
    await expect(codeInput(page)).toHaveAccessibleDescription(/n'est plus valable/);
  }
  await expect(senderName(page)).toBeDisabled();
});

test("BO-04 R102 too many sends or tries say when to come back; a resend once it is allowed", async ({
  page,
}) => {
  const limited: Reply = {
    status: 429,
    body: { error: { code: "TOO_MANY_ATTEMPTS", message: "x", fields: [], trace_id: "t" } },
    headers: { "Retry-After": "90" },
  };
  let sends = 0;
  const api = await codeSetup(page, {
    send: () => (sends++ < 2 ? sent(0) : limited),
    verify: () => limited,
  });
  await sendCode(page);
  await codeInput(page).fill("111111");
  await button(page, "Vérifier le code").click();
  await expect(card(page).getByText(/Trop d'essais ou d'envois\. Réessayez à/)).toBeVisible();
  await button(page, "Renvoyer un code").click();
  // A new code empties the field.
  await expect(codeInput(page)).toHaveValue("");
  await button(page, "Renvoyer un code").click();
  await expect(card(page).getByText(/Trop d'essais ou d'envois/)).toBeVisible();
  expect(calls(api, "POST", SENDS)).toHaveLength(3);
});

test("BO-04 R102 the phone typed again within the minute: the first SMS can still be entered", async ({
  page,
}) => {
  await codeSetup(page, {
    send: () => ({
      status: 429,
      body: { error: { code: "TOO_MANY_ATTEMPTS", message: "x", fields: [], trace_id: "t" } },
      headers: { "Retry-After": "40" },
    }),
  });
  await page.goto("/fr/commandes/nouvelle");
  await findCaller(page);
  await button(page, "Envoyer le code").click();
  await expect(card(page).getByText(/Trop d'essais ou d'envois/)).toBeVisible();
  await expect(codeInput(page)).toBeFocused();
  await codeInput(page).fill("123456");
  await button(page, "Vérifier le code").click();
  await expect(senderName(page)).toBeFocused();
});

test("BO-04 R102 a customer whose phone was never verified: code, then the known customer", async ({
  page,
}) => {
  await codeSetup(page, {
    lookups: () => ({ status: 200, body: { ...MERCHANT, phone_verified: false } }),
    verify: () => ({ status: 200, body: MERCHANT }),
  });
  await sendCode(page);
  await codeInput(page).fill("123456");
  await button(page, "Vérifier le code").click();
  await expect(card(page).getByText(/Client connu : Boutique Yasmine, commerçant/)).toBeVisible();
  await expect(senderName(page)).toHaveValue("Boutique Yasmine");
  await expect(senderName(page)).toBeFocused();
  await expect(label(region(page, "Colis et service"), "Contre-remboursement (TND)")).toBeVisible();
});

test("BO-04 R102 a phone already verified on send is looked up again; a staff phone is refused", async ({
  page,
}) => {
  let reason = "phoneTaken";
  const api = await codeSetup(page, {
    send: () => codeRefusal("phone", reason),
    lookups: (n) => (n === 0 ? apiError(404, "NOT_FOUND") : { status: 200, body: CUSTOMER }),
  });
  await page.goto("/fr/commandes/nouvelle");
  await findCaller(page);
  await button(page, "Envoyer le code").click();
  await expect(card(page).getByText(/membre du personnel ou d'un livreur/)).toBeVisible();
  await expect(codeInput(page)).toHaveCount(0);
  reason = "phoneVerified";
  await button(page, "Envoyer le code").click();
  await expect(card(page).getByText(/Client connu/)).toBeVisible();
  await expect(senderName(page)).toBeFocused();
  expect(calls(api, "GET", "/v1/customers")).toHaveLength(2);
});

test("BO-04 R102 a lost answer of the check: the account is looked up once", async ({ page }) => {
  let there = false;
  const api = await codeSetup(page, {
    verify: () => "abort",
    lookups: () => (there ? { status: 200, body: CUSTOMER } : apiError(404, "NOT_FOUND")),
  });
  await sendCode(page);
  await codeInput(page).fill("123456");
  await button(page, "Vérifier le code").click();
  await expect(card(page).getByText("Le service ne répond pas. Réessayez.")).toBeVisible();
  await expect(codeInput(page)).toHaveValue("123456");
  expect(calls(api, "GET", "/v1/customers")).toHaveLength(2);
  there = true;
  await button(page, "Vérifier le code").click();
  await expect(card(page).getByText(/Client connu : Amel B\./)).toBeVisible();
  await expect(senderName(page)).toBeFocused();
  expect(calls(api, "GET", "/v1/customers")).toHaveLength(3);
});

test("BO-04 R102 a lost answer of the send shows the code field and lets another code go", async ({
  page,
}) => {
  await codeSetup(page, { send: () => ({ status: 500 }) });
  await sendCode(page);
  await expect(card(page).getByText("Le service ne répond pas. Réessayez.")).toBeVisible();
  await expect(card(page).getByText(/Code envoyé au/)).toHaveCount(0);
  await expect(button(page, "Renvoyer un code")).toBeEnabled();
});

test("BO-04 R102 the phone changes while the answer is late: the old account is dropped", async ({
  page,
}) => {
  await codeSetup(page);
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route(`**${VERIFIES}`, async (route) => {
    await held;
    await route.fallback();
  });
  await sendCode(page);
  await codeInput(page).fill("123456");
  await button(page, "Vérifier le code").click();
  await expect(button(page, "Vérification…")).toBeDisabled();
  await expect(button(page, "Renvoyer un code")).toBeDisabled();
  await label(page, "Téléphone de l'appelant").fill("50 000 111");
  await expect(codeInput(page)).toHaveCount(0);
  const late = page.waitForResponse(`**${VERIFIES}`);
  answer();
  await late;
  await findCaller(page);
  await expect(button(page, "Envoyer le code")).toBeVisible();
  await expect(codeInput(page)).toHaveCount(0);
  await expect(senderName(page)).toBeDisabled();
});

test("BO-04 R102 the phone changes while the merchant offers of the new account are late", async ({
  page,
}) => {
  await codeSetup(page, { verify: () => ({ status: 200, body: MERCHANT }) });
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/v1/services?customer_id=*", async (route) => {
    await held;
    await route.fallback();
  });
  await sendCode(page);
  await codeInput(page).fill("123456");
  const asked = page.waitForRequest("**/v1/services?customer_id=*");
  await button(page, "Vérifier le code").click();
  await asked;
  await label(page, "Téléphone de l'appelant").fill("50 000 111");
  const late = page.waitForResponse("**/v1/services?customer_id=*");
  answer();
  await late;
  await expect(card(page).getByText(/Client connu/)).toHaveCount(0);
  await expect(senderName(page)).toBeDisabled();
});

test("BO-04 R102 Enter in the code field checks the code, not the search nor the order", async ({
  page,
}) => {
  const api = await codeSetup(page);
  await sendCode(page);
  await codeInput(page).fill("123456");
  await codeInput(page).press("Enter");
  await expect(senderName(page)).toBeFocused();
  expect(calls(api, "POST", VERIFIES)).toHaveLength(1);
  expect(calls(api, "GET", "/v1/customers")).toHaveLength(1);
  expect(calls(api, "POST", "/v1/orders")).toHaveLength(0);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO-04 R102 the code panel in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await codeSetup(page, {
        verify: () => codeRefusal("code", "wrong", { attempts_left: 2 }),
      });
      await page.goto(`/${locale.code}/commandes/nouvelle`);
      await page.locator("input[type=tel]").first().fill(CALLER_PHONE);
      await page.locator("form").first().getByRole("button").click();
      const panel = page.locator("#po-customer").locator("xpath=..").locator("form").nth(1);
      await panel.getByRole("button").click();
      await panel.locator("input[inputmode=numeric]").fill("111111");
      await panel.locator("button[type=submit]").click();
      await expect(panel.locator("input[aria-invalid=true]")).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("BO-04 DR04 a created order is not sent again while its page loads", async ({ page }) => {
  const api = await setup(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    (url) => url.pathname === `/fr/commandes/${ID_B}` && url.searchParams.has("_rsc"),
    async (route) => {
      await held;
      await route.continue().catch(() => {});
    },
  );
  await page.goto("/fr/commandes/nouvelle");
  await readyToCreate(page);
  const submit = aside(page).locator('button[type="submit"][form="po-order"]');
  const navigation = page.waitForRequest((r) => r.url().includes(`/commandes/${ID_B}`));
  await submit.click();
  await navigation;
  await expect(submit).toBeDisabled();
  await submit.click({ force: true });
  // Nothing else can send or change the order in that window.
  await expect(label(region(page, "Collecte"), "Adresse de collecte")).toBeDisabled();
  await expect(calculate(page)).toBeDisabled();
  await expect(terms(page)).toBeDisabled();
  release();
  await expect(page).toHaveURL(new RegExp(`/fr/commandes/${ID_B}$`));
  expect(calls(api, "POST", "/v1/orders")).toHaveLength(1);
});
