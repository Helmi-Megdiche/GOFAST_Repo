import { readFile } from "node:fs/promises";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import {
  LOCALES,
  VIEWPORTS,
  axe,
  alertOf,
  apiError,
  checkPage,
  fakeApi,
  me,
  stallBody,
  overflow,
  type Call,
} from "./helpers";
import {
  DRIVER_ID,
  STAFF,
  ZONE_BARDO,
  ZONE_LAC,
  catalogHandler,
  ID_A,
  ID_B,
  ID_C,
  ITEMS,
  LAST_ITEM,
  listItem,
  NOTES,
  ORDER_A,
  ORDER_CONFIRMED,
  ORDER_NO_COD,
  ORDER_RECEIVED,
  order,
} from "./orders-fixtures";
import { openDates, openStates } from "./filter-menus";

// 26c-1 BO-03, DR03 (A02 list, A03 detail): read only, against a faked /v1. The fake answers are typed on the contract (orders-fixtures.ts).

const DR03_ROLES = ["operations", "agent", "logistics", "customer_service", "admin"] as const;
const OTHER_ROLES = ["management", "accountant", "cashier"] as const;

type LocaleCode = (typeof LOCALES)[number]["code"];
const selectName = (locale: LocaleCode, number: string) =>
  messages[locale].backoffice.orders.list.labels.selectOrder.replace("{number}", number);
const notesPath = `/v1/orders/${ID_A}/notes`;
const notesHandler =
  (items: () => typeof NOTES) =>
  ({ method, path }: Call) =>
    method === "GET" && path.endsWith("/notes")
      ? { status: 200, body: { items: items() } }
      : undefined;

const firstPage = { status: 200, body: { items: ITEMS, next_cursor: "cur-1" } };
const pages = (query: URLSearchParams) =>
  query.get("cursor") === "cur-1"
    ? { status: 200, body: { items: [LAST_ITEM], next_cursor: null } }
    : firstPage;

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`DR03 A02 list in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await fakeApi(page, {
        me: me("agent"),
        orders: pages,
        handlers: [catalogHandler],
      });
      await page.goto(`/${locale.code}/commandes?service=express&zone=${ZONE_LAC}&unassigned=1`);
      await expect(page.locator("main h1")).toBeVisible();
      const t = messages[locale.code].backoffice.orders.list;
      await expect(page.getByLabel(t.offer, { exact: true })).toHaveValue("express");
      await expect(page.getByLabel(t.zone, { exact: true })).toHaveValue(ZONE_LAC);
      await expect(page.getByLabel(t.zone, { exact: true }).locator("option")).toHaveCount(5);
      await expect(page.getByRole("button", { name: t.unassigned, exact: true })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(page.getByText("FG-R9XT-4MLA").first()).toBeVisible();
      // ZB7: with a ticked order, so the count and its button are on the page too.
      await page.getByRole("checkbox", { name: selectName(locale.code, "FG-R9XT-4MLA") }).check();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });

    test(`DR03 A03 detail in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await fakeApi(page, {
        me: me("agent"),
        order: { status: 200, body: ORDER_A },
        handlers: [notesHandler(() => NOTES)],
      });
      await page.goto(`/${locale.code}/commandes/${ID_A}`);
      await expect(page.locator("main h1")).toHaveText("FG-R9XT-4MLA");
      await expect(page.locator("main")).toContainText("FG-R9XT-4MLA-2");
      const t = messages[locale.code].backoffice.orders.detail;
      const card = page.getByRole("region", { name: t.driverCard.title, exact: true });
      await expect(card).toContainText("Sami T.");
      await expect(card).toContainText(t.driverCard.mission.delivery.accepted);
      const history = page.getByRole("list", { name: t.history });
      for (const name of ["Yasmine B.", "Mehdi K.", "Sami T."])
        await expect(history).toContainText(name);
      await expect(history).not.toContainText(messages[locale.code].account.closedName);
      await expect(page.getByRole("region", { name: t.notes.title, exact: true })).toContainText(
        "Mehdi K.",
      );
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

for (const role of DR03_ROLES) {
  test(`DR03 the ${role} opens the list and the detail`, async ({ page }) => {
    await fakeApi(page, {
      me: me(role),
      orders: pages,
      order: { status: 200, body: ORDER_A },
    });
    await page.goto("/fr/commandes");
    await expect(page.locator("main h1")).toHaveText("Commandes");
    await expect(page.getByRole("link", { name: "FG-R9XT-4MLA" })).toBeVisible();
    await page.goto(`/fr/commandes/${ID_A}`);
    await expect(page.locator("main h1")).toHaveText("FG-R9XT-4MLA");
  });
}

for (const role of OTHER_ROLES) {
  test(`DR03 the ${role} gets no access, and no order is requested`, async ({ page }) => {
    const api = await fakeApi(page, {
      me: me(role),
      orders: pages,
      order: { status: 200, body: ORDER_A },
    });
    for (const path of ["commandes", `commandes/${ID_A}`]) {
      await page.goto(`/fr/${path}`);
      await expect(page.locator("main h1")).toHaveText("Accès refusé");
    }
    expect(api.calls.filter((c) => c.path.startsWith("/v1/orders"))).toEqual([]);
  });
}

test("DR03 the list shows order, route, offer, payment, status, amount and links to the detail", async ({
  page,
}) => {
  await fakeApi(page, { me: me("agent"), orders: pages, order: { status: 200, body: ORDER_A } });
  await page.goto("/fr/commandes");
  const row = page.getByRole("row", { name: /FG-7K4M-2QXP/ });
  await expect(row).toContainText("Amel B.");
  await expect(row).toContainText("Lac 2 → Bardo");
  await expect(row).toContainText("Standard");
  await expect(row).toContainText("Compte client");
  await expect(row).toContainText("Reçue");
  await expect(row).toContainText("16,660 TND");
  await page.getByRole("link", { name: "FG-R9XT-4MLA" }).click();
  await expect(page).toHaveURL(new RegExp(`/fr/commandes/${ID_A}$`));
  await expect(page.locator("main h1")).toHaveText("FG-R9XT-4MLA");
  await expect(
    page.getByRole("navigation", { name: "Back-office" }).getByRole("link", { name: "Commandes" }),
  ).toHaveAttribute("aria-current", "page");
});

test("DR03 filters are written to the address and sent to the API; a new filter goes back to page 1", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("agent"), orders: pages });
  await page.goto("/fr/commandes");
  await expect(page.getByRole("link", { name: "FG-R9XT-4MLA" })).toBeVisible();
  await page.getByRole("button", { name: "Suivant" }).click();
  await expect(page).toHaveURL(/cursor=cur-1/);
  await openStates(page);
  await page.getByRole("button", { name: "Reçue", exact: true }).click();
  await expect(page).toHaveURL(/\/fr\/commandes\?status=received$/);
  await expect(page.getByRole("button", { name: "Reçue", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.getByRole("button", { name: "Livrée", exact: true }).click();
  await expect(page).toHaveURL(/status=received&status=delivered$/);
  await openDates(page);
  await page.getByLabel("Créée à partir du").fill("2026-12-01");
  await page.getByLabel("Numéro de suivi").fill("fg-7k4m-2qxp");
  await page.getByRole("button", { name: "Filtrer", exact: true }).click();
  await expect(page).toHaveURL(
    /status=received&status=delivered&from=2026-12-01&tracking=FG-7K4M-2QXP$/,
  );
  await expect
    .poll(() => api.calls.filter((c) => c.path === "/v1/orders").at(-1)?.search)
    .toBe("?status=received&status=delivered&from=2026-12-01&tracking=FG-7K4M-2QXP");
  await page.getByRole("button", { name: "Réinitialiser" }).click();
  await expect(page).toHaveURL(/\/fr\/commandes$/);
});

test("DR03 a filter in the address is read on arrival", async ({ page }) => {
  await fakeApi(page, { me: me("agent"), orders: pages });
  await page.goto(
    "/fr/commandes?status=delivered&status=canceled&from=2026-12-01&to=2026-12-09&tracking=FG-7K4M-2QXP",
  );
  await openStates(page);
  await expect(page.getByRole("button", { name: "Livrée", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByRole("button", { name: "Annulée", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByRole("button", { name: "Reçue", exact: true })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await expect(page.getByLabel("Créée jusqu'au")).toHaveValue("2026-12-09");
  await expect(page.getByLabel("Numéro de suivi")).toHaveValue("FG-7K4M-2QXP");
});

test("DR03 a malformed tracking number says why and changes nothing", async ({ page }) => {
  const api = await fakeApi(page, { me: me("agent"), orders: pages });
  await page.goto("/fr/commandes");
  await expect(page.getByRole("link", { name: "FG-R9XT-4MLA" })).toBeVisible();
  // The lists only: the page also asks /v1/me again on its own, at any moment.
  const lists = () => api.calls.filter((c) => c.path === "/v1/orders").length;
  const before = lists();
  await page.getByLabel("Numéro de suivi").fill("FG-12");
  await page.getByRole("button", { name: "Filtrer", exact: true }).click();
  await expect(page.getByText("Format attendu : FG-XXXX-XXXX.")).toBeVisible();
  await expect(page).toHaveURL(/\/fr\/commandes$/);
  expect(lists()).toBe(before);
});

test("DR03 a malformed tracking number in the address stays in the field, says why and asks for no list", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("agent"), orders: pages });
  await page.goto("/fr/commandes?tracking=FG-12");
  await expect(page.getByLabel("Numéro de suivi")).toHaveValue("FG-12");
  await expect(page.getByText("Format attendu : FG-XXXX-XXXX.")).toBeVisible();
  await expect(page.getByText("Aucune commande ne correspond à ces filtres.")).toBeVisible();
  await expect(page.getByRole("link", { name: "FG-R9XT-4MLA" })).toHaveCount(0);
  expect(api.calls.filter((c) => c.path === "/v1/orders")).toEqual([]);
});

test("DR03 a refused cursor (400) shows the error and Réessayer starts again from page 1", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("agent"),
    orders: (query) => (query.get("cursor") ? apiError(400, "VALIDATION_ERROR") : firstPage),
  });
  await page.goto("/fr/commandes?cursor=stale");
  await expect(
    page.getByRole("alert").filter({ hasText: "Impossible de charger les commandes." }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page).toHaveURL(/\/fr\/commandes$/);
  await expect(page.getByRole("link", { name: "FG-R9XT-4MLA" })).toBeVisible();
  expect(api.calls.filter((c) => c.path === "/v1/orders").at(-1)!.search).toBe("");
});

test("DR03 a list whose answer stalls after its headers shows the error after 10 s", async ({
  page,
}) => {
  await fakeApi(page, { me: me("agent"), orders: firstPage });
  await stallBody(page, "/v1/orders");
  await page.clock.install();
  await page.goto("/fr/commandes");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.clock.runFor(11_000);
  await expect(
    page.getByRole("alert").filter({ hasText: "Impossible de charger les commandes." }),
  ).toBeVisible();
});

test("DR03 next and previous walk the cursors kept in the address", async ({ page }) => {
  const api = await fakeApi(page, { me: me("agent"), orders: pages });
  await page.goto("/fr/commandes");
  const previous = page.getByRole("button", { name: "Précédent" });
  const next = page.getByRole("button", { name: "Suivant" });
  await expect(previous).toBeDisabled();
  await next.click();
  await expect(page).toHaveURL(/\/fr\/commandes\?cursor=cur-1$/);
  await expect(page.getByRole("link", { name: "FG-D7WS-3KCN" })).toBeVisible();
  await expect(page.getByText("Compte fermé")).toBeVisible(); // R105: a closed account has no name
  await expect(next).toBeDisabled();
  await expect.poll(() => api.calls.at(-1)?.search).toBe("?cursor=cur-1");
  await previous.click();
  await expect(page).toHaveURL(/\/fr\/commandes$/);
  await expect(page.getByRole("link", { name: "FG-R9XT-4MLA" })).toBeVisible();
});

test("DR03 an empty page says so", async ({ page }) => {
  await fakeApi(page, {
    me: me("agent"),
    orders: { status: 200, body: { items: [], next_cursor: null } },
  });
  await page.goto("/fr/commandes");
  await expect(page.getByText("Aucune commande pour le moment.")).toBeVisible();
  await page.goto("/fr/commandes?late=1");
  await expect(page.getByText("Aucune commande ne correspond à ces filtres.")).toBeVisible();
});

test("DR03 the API's 403 on the list is the no-access page", async ({ page }) => {
  await fakeApi(page, {
    me: me("agent"),
    orders: {
      status: 403,
      body: { error: { code: "ACCESS_DENIED", message: "x", fields: [], trace_id: "t" } },
    },
  });
  await page.goto("/fr/commandes");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
});

test("DR03 a 401 on the list reads the session again and sends the person to sign-in", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("agent"),
    orders: () => {
      api.me = null; // the session ended: GET /v1/me says 401 from now on
      return {
        status: 401,
        body: { error: { code: "AUTH_REQUIRED", message: "x", fields: [], trace_id: "t" } },
      };
    },
  });
  await page.goto("/fr/commandes");
  await expect(page).toHaveURL(/\/fr\/connexion\?next=%2Fcommandes/);
});

test("DR03 a 500 on the list says the service does not answer, and Réessayer reads again", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("agent"), orders: apiError(500, "INTERNAL") });
  await page.goto("/fr/commandes");
  await expect(
    page.getByRole("alert").filter({ hasText: "Impossible de charger les commandes." }),
  ).toBeVisible();
  api.orders = firstPage;
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByRole("link", { name: "FG-R9XT-4MLA" })).toBeVisible();
});

test("R208 RA9 the order says that the merchant has not answered the new price yet", async ({
  page,
}) => {
  await fakeApi(page, {
    me: me("agent"),
    order: {
      status: 200,
      body: {
        ...ORDER_A,
        weight_price: {
          status: "pending",
          previous_total_millimes: 9500,
          total_millimes: 14_500,
          asked_at: "2026-12-21T14:00:00Z",
          answered_at: null,
        },
      },
    },
  });
  await page.goto(`/fr/commandes/${ID_A}`);
  await expect(page.locator("main")).toContainText(
    /Nouveau prix de 14,500\sTND en attente du marchand depuis le/,
  );
});

test("CMD-10 the detail names the promo code on its discount line, in fr and ar", async ({
  page,
}) => {
  const discounted = {
    ...ORDER_A,
    promo_code: "BIENVENUE",
    total_millimes: 13660,
    lines: [
      ...ORDER_A.lines,
      { kind: "discount" as const, unit_millimes: -3000, count: 1, millimes: -3000 },
    ],
  };
  await fakeApi(page, { me: me("agent"), order: { status: 200, body: discounted } });
  for (const [locale, name] of [
    ["fr", "Remise (BIENVENUE)"],
    ["ar", "تخفيض (BIENVENUE)"],
  ] as const) {
    await page.goto(`/${locale}/commandes/${ID_A}`);
    const row = page.locator("main aside dt", { hasText: name }).locator("xpath=..");
    await expect(row).toContainText(/-3[,.]000/);
  }
});

for (const [locale, night, rain] of [
  ["fr", "Majoration nuit", "Majoration pluie"],
  ["ar", "رسوم إضافية: الليل", "رسوم إضافية: المطر"],
  ["en", "Night surcharge", "Rain surcharge"],
] as const) {
  test(`R207 A03 in ${locale} names each surcharge with its amount, at 360 px`, async ({
    page,
  }) => {
    const line = { kind: "surcharge" as const, unit_millimes: 1900, count: 1, millimes: 1900 };
    const named = {
      ...ORDER_A,
      total_millimes: 18560,
      lines: [...ORDER_A.lines, line],
      surcharges: [
        { code: "night" as const, millimes: 1100, ceiling_millimes: 2000 },
        { code: "rain" as const, millimes: 800, ceiling_millimes: 1500 },
      ],
    };
    const answer = { status: 200, body: named as typeof ORDER_A };
    await fakeApi(page, { me: me("agent"), order: answer });
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/${locale}/commandes/${ID_A}`);
    const row = (name: string) =>
      page.locator("main aside dt", { hasText: name }).locator("xpath=..");
    await expect(row(night)).toContainText(/1[,.]100/);
    await expect(row(rain)).toContainText(/0[,.]800/);
    // No lump line beside them, and no ceiling on this screen.
    const lump = messages[locale].orders.detail.priceLines.surcharge;
    const price = page.locator("main aside[aria-labelledby='price-title']");
    await expect(price.getByText(lump, { exact: true })).toHaveCount(0);
    await expect(price).not.toContainText(/(?<!\d)2[,.]000|(?<!\d)1[,.]500/);
    await checkPage(
      page,
      LOCALES.find((l) => l.code === locale)!,
    );

    // An order with no name for its surcharge keeps the one line.
    answer.body = { ...named, surcharges: [] };
    await page.reload();
    await expect(price.locator("dt").getByText(lump, { exact: true })).toBeVisible();
    await expect(price).toContainText(/1[,.]900/);
    await expect(price).not.toContainText(night);
  });
}

test("DR03 the detail shows parties, parcels, price lines and the history, newest first, and no confirm or assign button", async ({
  page,
}) => {
  await fakeApi(page, { me: me("agent"), order: { status: 200, body: ORDER_A } });
  await page.goto(`/fr/commandes/${ID_A}`);
  const main = page.locator("main");
  await expect(main.getByRole("heading", { name: "Collecte", exact: true })).toBeVisible();
  await expect(main).toContainText("Yasmine B.");
  await expect(main).toContainText("Rim A."); // the recipient too
  await expect(main).toContainText("Lac 2, immeuble Omega");
  await expect(main).toContainText("+216 20 123 000"); // full in the detail (Helmi, 14 Dec: agents call)
  await expect(main.getByRole("row", { name: /FG-R9XT-4MLA-1/ })).toContainText("En route");
  await expect(main.getByRole("row", { name: /FG-R9XT-4MLA-2/ })).toContainText("Remis");
  await expect(main).toContainText("Prix et règlement");
  await expect(main).toContainText("À confirmer"); // the VAT line is not confirmed yet
  await expect(main).toContainText("16,660 TND");
  // COD (#187): the parcel that has one shows it, the other shows a dash; the order total is the sum.
  await expect(main.getByRole("row", { name: /FG-R9XT-4MLA-1/ })).toContainText("48,500 TND");
  await expect(main.getByRole("row", { name: /FG-R9XT-4MLA-2/ })).not.toContainText("TND");
  await expect(main).toContainText("Contre-remboursement à encaisser");
  await expect(main.locator("aside")).toContainText("48,500 TND");
  const history = main.getByRole("list").last().getByRole("listitem");
  await expect(history).toHaveCount(5);
  await expect(history.first()).toContainText("En route");
  await expect(history.last()).toContainText("Reçue");
  // 26c-2: Cancel is the one action on the order (the fixture's cancel_option is withFee, the order is not `received`); no confirm or
  // assign. ZB7: "Ajouter" adds a note. BO10: "Étiquettes" opens the print step.
  await expect(main.getByRole("button")).toHaveText([
    "Étiquettes",
    "Annuler la commande",
    "Ajouter",
  ]);
});

const printLink = (page: Page) => page.locator('main a[href^="/v1/parcel-labels"]');

for (const locale of LOCALES) {
  test(`BO-08 DR10 ${locale.code}: the order page downloads the labels of the order`, async ({
    page,
  }) => {
    await fakeApi(page, { me: me("agent"), order: { status: 200, body: ORDER_A } });
    await page.goto(`/${locale.code}/commandes/${ID_A}`);
    const t = messages[locale.code].backoffice.orders.detail;
    const name = t.printLabelsOf.replace("{number}", "FG-R9XT-4MLA");
    await page.getByRole("button", { name }).click();
    const link = page.getByRole("link", { name });
    await expect(link).toHaveText(t.printLabels);
    await expect(link).toHaveAttribute(
      "href",
      `/v1/parcel-labels?order_id=${ID_A}&lang=${locale.code}&format=a6`,
    );
  });
}

test("DR10 customer service gets no labels to print", async ({ page }) => {
  await fakeApi(page, { me: me("customer_service"), order: { status: 200, body: ORDER_A } });
  await page.goto(`/fr/commandes/${ID_A}`);
  await expect(page.locator("main h1")).toHaveText("FG-R9XT-4MLA");
  await expect(printLink(page)).toHaveCount(0);
});

test("BO-08 an order with no parcel left to print has no labels link", async ({ page }) => {
  const over = {
    ...ORDER_A,
    parcels: ORDER_A.parcels.map((p) => ({ ...p, status: "handed_over" as const })),
  };
  await fakeApi(page, { me: me("agent"), order: { status: 200, body: over } });
  await page.goto(`/fr/commandes/${ID_A}`);
  await expect(page.locator("main h1")).toHaveText("FG-R9XT-4MLA");
  await expect(printLink(page)).toHaveCount(0);
});

test("DR03 an order without COD shows no COD amount", async ({ page }) => {
  await fakeApi(page, { me: me("agent"), order: { status: 200, body: ORDER_NO_COD } });
  await page.goto(`/fr/commandes/${ID_B}`);
  const main = page.locator("main");
  await expect(main.locator("aside")).toContainText("Contre-remboursement à encaisser");
  await expect(main.locator("aside")).toContainText("Aucun");
  await expect(main.getByRole("row", { name: /FG-R9XT-4MLA-1/ })).not.toContainText("48,500");
  await expect(main.getByRole("row", { name: /FG-R9XT-4MLA-2/ })).not.toContainText("48,500");
  await expect(main).not.toContainText("48,500 TND");
});

test("DR03 the list shows the COD total of an order, and a dash when it is 0", async ({ page }) => {
  await fakeApi(page, { me: me("agent"), orders: pages });
  await page.goto("/fr/commandes");
  await expect(page.getByRole("row", { name: /FG-R9XT-4MLA/ })).toContainText("48,500 TND");
  await expect(page.getByRole("row", { name: /FG-7K4M-2QXP/ })).not.toContainText("48,500");
});

test("DR03 a canceled order shows the cancellation and its fee", async ({ page }) => {
  await fakeApi(page, {
    me: me("agent"),
    order: {
      status: 200,
      body: order({
        id: ID_B,
        tracking_number: "FG-7K4M-2QXP",
        status: "canceled",
        eta_at: null,
        cancel: { at: "2026-12-10T09:00:00Z", fee: "applies", fee_millimes: 5000 },
        events: [
          { status: "received", at: "2026-12-10T07:50:00Z" },
          { status: "canceled", at: "2026-12-10T09:00:00Z" },
        ],
      }),
    },
  });
  await page.goto(`/fr/commandes/${ID_B}`);
  await expect(page.locator("main")).toContainText("Frais d'annulation : 5,000 TND");
});

test("DR03 404 on the detail is 'not found'; 403 is no access; 500 offers a retry", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("agent"),
    order: {
      status: 404,
      body: { error: { code: "NOT_FOUND", message: "x", fields: [], trace_id: "t" } },
    },
  });
  await page.goto(`/fr/commandes/${ID_C}`);
  await expect(page.locator("main h1")).toHaveText("Commande introuvable");
  api.order = apiError(403, "ACCESS_DENIED");
  await page.reload();
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
  api.order = apiError(500, "INTERNAL");
  await page.reload();
  await expect(page.getByRole("button", { name: "Réessayer" })).toBeVisible();
  api.order = { status: 200, body: ORDER_A };
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.locator("main h1")).toHaveText("FG-R9XT-4MLA");
});

test("DR03 an id that is not a uuid is 'not found' with no call", async ({ page }) => {
  const api = await fakeApi(page, { me: me("agent") });
  await page.goto("/fr/commandes/nope");
  await expect(page.locator("main h1")).toHaveText("Commande introuvable");
  expect(api.calls.filter((c) => c.path.startsWith("/v1/orders"))).toEqual([]);
});

test("SUI-01 GH-272 the late chip is written to the address (late=1) and sent as late=true; the rows show how late they are", async ({
  page,
}) => {
  // 12:48 UTC: the first promise (12:40) is 8 minutes past, the second is ahead, the third is delivered, the fourth has none.
  await page.clock.setFixedTime(new Date("2026-12-10T12:48:00Z"));
  const items = [
    listItem({ id: ID_A, tracking_number: "FG-R9XT-4MLA", eta_at: "2026-12-10T12:40:00Z" }),
    listItem({ id: ID_B, tracking_number: "FG-7K4M-2QXP", eta_at: "2026-12-10T15:00:00Z" }),
    listItem({
      id: ID_C,
      tracking_number: "FG-D7WS-3KCN",
      status: "delivered",
      eta_at: "2026-12-10T09:00:00Z",
    }),
    listItem({
      id: "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a04",
      tracking_number: "FG-2B3C-4D5F",
      status: "confirmed",
      eta_at: null,
    }),
  ];
  const api = await fakeApi(page, {
    me: me("agent"),
    orders: (query) => ({
      status: 200,
      body: {
        items: query.get("late") === "true" ? [items[0]!] : items,
        next_cursor: null,
      },
    }),
  });
  await page.goto("/fr/commandes");
  const row = (code: string) => page.getByRole("row", { name: new RegExp(code) });
  await expect(row("FG-R9XT-4MLA")).toContainText("En retard −8 min");
  for (const code of ["FG-7K4M-2QXP", "FG-D7WS-3KCN", "FG-2B3C-4D5F"])
    await expect(row(code)).not.toContainText("En retard");
  const chip = page.getByRole("button", { name: "En retard", exact: true });
  await expect(chip).toHaveAttribute("aria-pressed", "false");
  await chip.click();
  await expect(page).toHaveURL(/\/fr\/commandes\?late=1$/);
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  await expect
    .poll(() => api.calls.filter((c) => c.path === "/v1/orders").at(-1)?.search)
    .toBe("?late=true");
  await expect(page.getByRole("link", { name: "FG-7K4M-2QXP" })).toHaveCount(0);
  await page.getByRole("button", { name: "Réinitialiser" }).click();
  await expect(page).toHaveURL(/\/fr\/commandes$/);
});

test("SUI-01 GH-272 late=1 in the address is read on arrival", async ({ page }) => {
  const api = await fakeApi(page, { me: me("agent"), orders: pages });
  await page.goto("/fr/commandes?late=1");
  await expect(page.getByRole("button", { name: "En retard", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect
    .poll(() => api.calls.filter((c) => c.path === "/v1/orders").at(-1)?.search)
    .toBe("?late=true");
});

const HELD_STAFF = {
  channel: "web",
  driver: null,
  active_mission: null,
  hold_reasons: ["latePayment", "repeatedRefusals"],
} as const;
const LATE = "Ce client a un paiement en retard : vérifiez avant de confirmer.";
const REFUSALS =
  "Des commandes de ce client ont été refusées à la livraison récemment : vérifiez avant de confirmer.";

test("R209 BO-05 A03 says why a received order waits for an agent, one sentence per reason", async ({
  page,
}) => {
  const held = { ...ORDER_RECEIVED, staff: { ...HELD_STAFF, hold_reasons: ["repeatedRefusals"] } };
  const both = { ...ORDER_RECEIVED, staff: HELD_STAFF };
  let body: unknown = held;
  await fakeApi(page, { me: me("agent"), order: () => ({ status: 200, body }) });
  await page.goto(`/fr/commandes/${ID_B}`);
  await expect(page.getByText(REFUSALS)).toBeVisible();
  await expect(page.getByText(LATE)).toHaveCount(0);
  body = both;
  await page.reload();
  await expect(page.getByText(LATE)).toBeVisible();
  await expect(page.getByText(REFUSALS)).toBeVisible();
});

test("R209 BO-05 A03 says nothing once the order is confirmed", async ({ page }) => {
  await fakeApi(page, {
    me: me("agent"),
    order: { status: 200, body: { ...ORDER_CONFIRMED, staff: HELD_STAFF } },
  });
  await page.goto(`/fr/commandes/${ID_B}`);
  await expect(page.locator("main h1")).toHaveText("FG-7K4M-2QXP");
  await expect(page.getByText(LATE)).toHaveCount(0);
  await expect(page.getByText(REFUSALS)).toHaveCount(0);
});

const listCalls = (api: Awaited<ReturnType<typeof fakeApi>>) =>
  api.calls.filter((c) => c.path === "/v1/orders");

test("BO-03 the offer, zone and no-driver filters are written to the address, sent to the API and go back to page 1", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("agent"), orders: pages, handlers: [catalogHandler] });
  const sent = (search: string) => expect.poll(() => listCalls(api).at(-1)?.search).toBe(search);
  const offer = page.getByLabel("Offre", { exact: true });
  const zones = page.getByLabel("Zone", { exact: true });
  const picks = [
    { pick: () => offer.selectOption("express"), query: "service=express" },
    { pick: () => zones.selectOption({ label: "Bardo, Tunis" }), query: `zone=${ZONE_BARDO}` },
    {
      pick: () => page.getByRole("button", { name: "Sans livreur", exact: true }).click(),
      query: "unassigned=1",
    },
  ];
  for (const { pick, query } of picks) {
    await page.goto("/fr/commandes?cursor=cur-1");
    await expect(page.getByRole("link", { name: "FG-D7WS-3KCN" })).toBeVisible();
    await pick();
    await expect(page).toHaveURL(new RegExp(`/fr/commandes\\?${query}$`));
    await sent(`?${query.replace("unassigned=1", "unassigned=true")}`);
  }
});

test("BO-03 the offer, zone and no-driver filters in the address are read on arrival", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("agent"), orders: pages, handlers: [catalogHandler] });
  await page.goto(`/fr/commandes?service=standard&zone=${ZONE_BARDO}&unassigned=1`);
  await expect(page.getByLabel("Offre", { exact: true })).toHaveValue("standard");
  await expect(page.getByLabel("Zone", { exact: true })).toHaveValue(ZONE_BARDO);
  await expect(page.getByRole("button", { name: "Sans livreur", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect
    .poll(() => listCalls(api).at(-1)?.search)
    .toBe(`?service=standard&zone=${ZONE_BARDO}&unassigned=true`);
});

test("BO-03 an unknown service and a malformed zone are ignored", async ({ page }) => {
  const api = await fakeApi(page, { me: me("agent"), orders: pages, handlers: [catalogHandler] });
  await page.goto("/fr/commandes?service=rocket&zone=lac-2");
  await expect(page.getByRole("link", { name: "FG-R9XT-4MLA" })).toBeVisible();
  await expect(page.getByLabel("Offre", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("Zone", { exact: true })).toHaveValue("");
  expect(listCalls(api).at(-1)!.search).toBe("");
});

test("BO-03 typed dates and the focus survive a zone and a chip; Réinitialiser clears all", async ({
  page,
}) => {
  await fakeApi(page, { me: me("agent"), orders: pages, handlers: [catalogHandler] });
  await page.goto("/fr/commandes");
  const from = page.getByLabel("Créée à partir du");
  const tracking = page.getByLabel("Numéro de suivi");
  const zones = page.getByLabel("Zone", { exact: true });
  const chip = page.getByRole("button", { name: "Sans livreur", exact: true });
  await openDates(page);
  await from.fill("2026-12-01");
  await zones.focus();
  await zones.selectOption(ZONE_LAC);
  await expect(page).toHaveURL(new RegExp(`zone=${ZONE_LAC}$`));
  await expect(zones).toBeFocused();
  await chip.click();
  await expect(page).toHaveURL(/unassigned=1$/);
  await expect(chip).toBeFocused();
  await expect(from).toHaveValue("2026-12-01");
  await tracking.fill("FG-12");
  await page.getByRole("button", { name: "Filtrer", exact: true }).click();
  await expect(page.getByText("Format attendu : FG-XXXX-XXXX.")).toBeVisible();
  await page.getByRole("button", { name: "Réinitialiser" }).click();
  await expect(page).toHaveURL(/\/fr\/commandes$/);
  await expect(from).toHaveValue("");
  await expect(tracking).toHaveValue("");
  await expect(zones).toHaveValue("");
  await expect(page.getByText("Format attendu : FG-XXXX-XXXX.")).toHaveCount(0);
  await expect(chip).toHaveAttribute("aria-pressed", "false");
});

test("BO-03 a filter picked over a malformed tracking number drops it and reads the list", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("agent"), orders: pages, handlers: [catalogHandler] });
  await page.goto("/fr/commandes?tracking=FG-12");
  await page.getByLabel("Offre", { exact: true }).selectOption("express");
  await expect(page).toHaveURL(/\/fr\/commandes\?service=express$/);
  await expect(page.getByLabel("Numéro de suivi")).toHaveValue("");
  await expect(page.getByText("Format attendu : FG-XXXX-XXXX.")).toHaveCount(0);
  await expect.poll(() => listCalls(api).at(-1)?.search).toBe("?service=express");
});

test("DR03 customer service gets the zones of the filter from GET /v1/services", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("customer_service"),
    orders: pages,
    handlers: [catalogHandler],
  });
  await page.goto("/fr/commandes");
  // The closed list reads "Zone"; open, its empty choice says what it gives.
  await expect(page.getByLabel("Zone", { exact: true }).locator("option")).toHaveText([
    "Zone",
    "Toutes les zones",
    "Bardo, Tunis",
    "Cité El Khadra, Tunis",
    "Lac 2, Tunis",
  ]);
  expect(api.calls.filter((c) => c.path.includes("/zones"))).toEqual([]);
});

test("BO-03 a failed zone read keeps the list and says so under the field", async ({ page }) => {
  await fakeApi(page, {
    me: me("agent"),
    orders: pages,
    handlers: [
      ({ path }) => (path === "/v1/services" ? apiError(403, "ACCESS_DENIED") : undefined),
    ],
  });
  await page.goto(`/fr/commandes?zone=${ZONE_LAC}`);
  await expect(page.getByRole("link", { name: "FG-R9XT-4MLA" })).toBeVisible();
  const zones = page.getByLabel("Zone", { exact: true });
  await expect(zones).toHaveAccessibleDescription("Impossible de charger les zones.");
  await expect(zones).toHaveValue(ZONE_LAC);
  await expect(page.locator("main h1")).toHaveText("Commandes");
  await expect(alertOf(page)).toHaveCount(0);
});

test("BO-03 a zone of the address shows as chosen while the list loads, and when it is not in it", async ({
  page,
}) => {
  await fakeApi(page, { me: me("agent"), orders: pages, handlers: [catalogHandler] });
  const unknown = "7a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0bff";
  const zones = page.getByLabel("Zone", { exact: true });
  await page.goto(`/fr/commandes?zone=${unknown}`);
  await expect(zones.locator("option")).toHaveCount(6);
  await expect(zones).toHaveValue(unknown);
  await expect(zones.locator("option:checked")).toHaveText("Zone choisie, absente de la liste");
  // The answer never comes, and the frozen clock keeps the 10 s limit of the client from ending the wait.
  await stallBody(page, "/v1/services");
  await page.clock.install();
  await page.goto(`/fr/commandes?zone=${unknown}`);
  await expect(zones).toHaveValue(unknown);
  await expect(zones.locator("option:checked")).toHaveText("Chargement…");
});

const driverCard = (page: Page) => page.getByRole("region", { name: "Livreur", exact: true });

test("BO-03 A03 the driver card: name, mission and phone; the file link only for who opens drivers", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("operations"), order: { status: 200, body: ORDER_A } });
  await page.goto(`/fr/commandes/${ID_A}`);
  const card = driverCard(page);
  await expect(card).toContainText("Livraison acceptée");
  await expect(card.getByRole("link", { name: "Sami T.", exact: true })).toHaveAttribute(
    "href",
    `/fr/livreurs/${DRIVER_ID}`,
  );
  const call = card.getByRole("link", { name: "Appeler Sami T., +216 98 123 456" });
  await expect(call).toHaveAttribute("href", "tel:+21698123456");
  await expect(call).toHaveText("+216 98 123 456");
  api.me = me("agent");
  await page.reload();
  await expect(card).toContainText("Sami T.");
  await expect(card.getByRole("link", { name: "Sami T.", exact: true })).toHaveCount(0);
  await expect(call).toBeVisible();
});

test("BO-03 A03 no active mission says so; a final order or no staff part has no driver card", async ({
  page,
}) => {
  const none = { ...STAFF, driver: null, active_mission: null };
  let body: unknown = { ...ORDER_A, staff: none };
  await fakeApi(page, { me: me("agent"), order: () => ({ status: 200, body }) });
  await page.goto(`/fr/commandes/${ID_A}`);
  await expect(driverCard(page)).toContainText("Aucun livreur en ce moment.");
  for (const hidden of [
    { ...ORDER_A, status: "delivered", staff: none },
    { ...ORDER_A, staff: null },
    { ...ORDER_A, staff: undefined },
  ]) {
    body = hidden;
    await page.reload();
    await expect(page.locator("main h1")).toHaveText("FG-R9XT-4MLA");
    await expect(driverCard(page)).toHaveCount(0);
  }
});

test("BO-03 A03 the history says who made each step, and only the kind when there is no name", async ({
  page,
}) => {
  await fakeApi(page, {
    me: me("agent"),
    order: (id) => ({ status: 200, body: id === ID_A ? ORDER_A : ORDER_NO_COD }),
  });
  await page.goto(`/fr/commandes/${ID_A}`);
  const steps = page.getByRole("list", { name: "Historique" }).getByRole("listitem");
  await expect(steps).toContainText([
    "Sami T. (livreur)",
    ", livreur",
    "Mehdi K. (équipe)",
    ", système",
    "Yasmine B. (client)",
  ]);
  // No actor on the step: the date alone.
  await page.goto(`/fr/commandes/${ID_B}`);
  await expect(steps).toHaveCount(3);
  await expect(steps.filter({ hasText: /\(|système/ })).toHaveCount(0);
});

// ZB7 BO-08 (A03 "Note interne"): the staff's notes, for everyone who opens the order (DR03).

const NOTES_TEXT = messages.fr.backoffice.orders.detail.notes;
const UNCONFIRMED = messages.fr.backoffice.fleet.errors.unsure;
const startOver = (page: Page) =>
  noteCard(page).getByRole("button", { name: messages.fr.backoffice.payments.form.startOver });
const noteCard = (page: Page) => page.getByRole("region", { name: NOTES_TEXT.title, exact: true });
const noteField = (page: Page) => noteCard(page).getByRole("textbox", { name: NOTES_TEXT.label });
const addButton = (page: Page) => noteCard(page).getByRole("button", { name: NOTES_TEXT.add });
const posts = (api: { calls: Call[] }) =>
  api.calls.filter((c) => c.method === "POST" && c.path === notesPath);
const noteReads = (api: { calls: Call[] }) =>
  api.calls.filter((c) => c.method === "GET" && c.path === notesPath).length;
const added = {
  status: 201,
  body: { id: "9c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d03", created_at: "2026-12-10T12:00:00Z" },
};
const refused = (status: number, code: string, name = "request", reason = "") => ({
  status,
  body: { error: { code, message: "SERVER TEXT", fields: [{ name, reason }], trace_id: "t" } },
});

/** A03 with a notes API: `post` answers each send, the notes are `state.notes`. */
async function openNotes(
  page: Page,
  options: {
    role?: string;
    notes?: typeof NOTES;
    post?: (call: Call, n: number) => ReturnType<typeof refused> | typeof added | "abort";
    read?: () => { status: number; body?: unknown } | undefined;
  } = {},
) {
  const state = { notes: options.notes ?? NOTES };
  let sent = 0;
  const api = await fakeApi(page, {
    me: me(options.role ?? "agent"),
    order: { status: 200, body: ORDER_A },
    handlers: [
      (call) => {
        if (call.path !== notesPath) return undefined;
        if (call.method === "GET")
          return options.read?.() ?? { status: 200, body: { items: state.notes } };
        return options.post?.(call, sent++) ?? added;
      },
    ],
  });
  await page.goto(`/fr/commandes/${ID_A}`);
  await expect(page.locator("main h1")).toHaveText("FG-R9XT-4MLA");
  return { api, state };
}

for (const role of DR03_ROLES) {
  test(`ZB7 A03 the ${role} reads the notes and can add one`, async ({ page }) => {
    await openNotes(page, { role });
    await expect(noteCard(page).getByRole("listitem")).toHaveCount(2);
    await expect(noteField(page)).toBeEditable();
    await expect(addButton(page)).toBeVisible();
  });
}

test("ZB7 A03 the notes are shown newest first, with line breaks, author and date, and no edit", async ({
  page,
}) => {
  await openNotes(page);
  const notes = noteCard(page).getByRole("listitem");
  await expect(notes.first()).toContainText("Sonner deux fois.");
  await expect(notes.first().locator("bdi:not([dir])")).toHaveText("Mehdi K.");
  await expect(notes.first()).toContainText("12 h 05"); // Tunis time
  await expect(notes.first().locator("p").first()).toHaveCSS("white-space", "pre-wrap");
  await expect(notes.first().locator("p").first()).toHaveAttribute("dir", "auto");
  await expect(notes.last().locator("bdi:not([dir])")).toHaveCount(0);
  await expect(notes.last()).toContainText("09 h 15");
  await expect(noteField(page)).toHaveAttribute("dir", "auto");
  await expect(noteField(page)).toHaveAttribute("placeholder", NOTES_TEXT.placeholder);
  await expect(noteCard(page).getByRole("button")).toHaveText([NOTES_TEXT.add]);
});

test("ZB7 A03 an order with no note says so", async ({ page }) => {
  await openNotes(page, { notes: [] });
  await expect(noteCard(page)).toContainText(NOTES_TEXT.empty);
});

test("ZB7 A03 adding a note sends it once, clears the field and reads the notes again", async ({
  page,
}) => {
  const { api, state } = await openNotes(page, {
    notes: [],
    post: () => {
      state.notes = [NOTES[0]!];
      return added;
    },
  });
  await noteField(page).fill("Appeler avant de livrer.");
  // Two clicks in one tick: one note.
  await addButton(page).evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  await expect(noteCard(page).getByRole("listitem")).toHaveCount(1);
  await expect(noteField(page)).toHaveValue("");
  await expect(
    noteCard(page).getByRole("status").filter({ hasText: NOTES_TEXT.added }),
  ).toHaveCount(1);
  expect(posts(api)).toHaveLength(1);
  expect(posts(api)[0]!.body).toEqual({ text: "Appeler avant de livrer." });
  expect(posts(api)[0]!.headers["idempotency-key"]).toBeTruthy();
  expect(noteReads(api)).toBe(2);
});

for (const [name, text, message] of [
  ["a blank note", "  \n ", NOTES_TEXT.errors.blank],
  ["1001 characters", "a".repeat(1001), NOTES_TEXT.errors.tooLong.replace("{max}", "1000")],
  ["a NUL character", "a\u0000b", NOTES_TEXT.errors.invalid],
] as const) {
  test(`ZB7 A03 ${name} is refused by the form, with no request`, async ({ page }) => {
    const { api } = await openNotes(page);
    await noteField(page).fill(text);
    await addButton(page).click();
    await expect(noteCard(page).getByText(message)).toBeVisible();
    await expect(noteField(page)).toHaveAttribute("aria-invalid", "true");
    expect(posts(api)).toEqual([]);
  });
}

test("ZB7 A03 1000 characters counted as code points after the trim are sent", async ({ page }) => {
  const { api } = await openNotes(page);
  await noteField(page).fill(`  ${"😀".repeat(1000)}  `);
  await addButton(page).click();
  await expect(noteField(page)).toHaveValue("");
  expect(posts(api)).toHaveLength(1);
  // Trimmed before it goes: the route's maxLength counts the raw string.
  expect(posts(api)[0]!.body).toEqual({ text: "😀".repeat(1000) });
});

for (const [name, reply, message] of [
  ["blank", refused(400, "VALIDATION_FAILED", "text", "required"), NOTES_TEXT.errors.blank],
  [
    "too long",
    refused(400, "VALIDATION_FAILED", "text", "tooLong"),
    NOTES_TEXT.errors.tooLong.replace("{max}", "1000"),
  ],
  ["NUL", refused(400, "VALIDATION_FAILED", "text", "invalid"), NOTES_TEXT.errors.invalid],
  [
    "the 101st note",
    refused(409, "STATE_CONFLICT", "note", "tooManyNotes"),
    NOTES_TEXT.errors.tooManyNotes.replace("{max}", "100"),
  ],
  [
    "a closed account",
    refused(409, "STATE_CONFLICT", "note", "accountClosed"),
    NOTES_TEXT.errors.accountClosed,
  ],
  ["busy", refused(409, "STATE_CONFLICT", "request", "busy"), NOTES_TEXT.errors.busy],
  ["forbidden", refused(403, "ACCESS_DENIED"), NOTES_TEXT.errors.forbidden],
  ["not found", refused(404, "NOT_FOUND"), NOTES_TEXT.errors.notFound],
  ["unavailable", refused(503, "PROVIDER_UNAVAILABLE"), UNCONFIRMED],
] as const) {
  test(`ZB7 A03 ${name} from the API is said in words and keeps the text`, async ({ page }) => {
    await openNotes(page, { post: () => reply });
    await noteField(page).fill("Texte gardé.");
    await addButton(page).click();
    await expect(noteCard(page).getByRole("alert")).toContainText(message);
    await expect(noteField(page)).toHaveValue("Texte gardé.");
    await expect(page.locator("main")).not.toContainText("SERVER TEXT");
  });
}

test("ZB7 A03 a cut keeps the text, and the retry sends the same key", async ({ page }) => {
  const { api } = await openNotes(page, { post: (_call, n) => (n === 0 ? "abort" : added) });
  await noteField(page).fill("Appeler avant.");
  await addButton(page).click();
  await expect(noteCard(page).getByRole("alert")).toContainText(UNCONFIRMED);
  await expect(noteField(page)).toHaveValue("Appeler avant.");
  await addButton(page).click();
  await expect(noteField(page)).toHaveValue("");
  const [first, second] = posts(api).map((c) => c.headers["idempotency-key"]);
  expect(second).toBe(first);
});

test("ZB7 A03 R202 a note whose answer was lost cannot change, and the retry adds no second one", async ({
  page,
}) => {
  // Cut, then a 403, which says nothing about the first send.
  const { api } = await openNotes(page, {
    post: (_call, n) => (n === 0 ? "abort" : n === 1 ? refused(403, "FORBIDDEN") : added),
  });
  await expect(startOver(page)).toHaveCount(0);
  await noteField(page).fill("Appeler avant.");
  await addButton(page).click();
  for (const said of [UNCONFIRMED, NOTES_TEXT.errors.forbidden]) {
    await expect(noteCard(page).getByRole("alert")).toContainText(said);
    await expect(noteField(page)).toBeDisabled();
    await expect(noteField(page)).toHaveValue("Appeler avant.");
    await expect(addButton(page)).toBeFocused();
    expect(await axe(page), "axe violations").toEqual([]);
    await addButton(page).click();
  }
  await expect(noteField(page)).toHaveValue("");
  await expect(noteField(page)).toBeEnabled();
  await expect(startOver(page)).toHaveCount(0);
  expect(posts(api)).toHaveLength(3);
  expect(new Set(posts(api).map((c) => c.headers["idempotency-key"])).size).toBe(1);
});

test("ZB7 A03 R202 a note whose answer was lost is cleared only once the notes have been read", async ({
  page,
}) => {
  let down = false;
  const { api, state } = await openNotes(page, {
    notes: [],
    post: (_call, n) => (n === 0 ? "abort" : added),
    read: () => (down ? { status: 503, body: "" } : undefined),
  });
  await noteField(page).fill("Appeler avant.");
  await addButton(page).click();
  await expect(noteField(page)).toBeDisabled();
  state.notes = [{ ...NOTES[0]!, text: "Appeler avant." }];
  down = true;
  await startOver(page).click();
  await expect(noteCard(page).getByRole("alert").last()).toContainText(NOTES_TEXT.error);
  await expect(noteField(page)).toHaveValue("Appeler avant.");
  await expect(noteField(page)).toBeDisabled();
  await expect(startOver(page)).toBeFocused();
  down = false;
  await startOver(page).click();
  await expect(noteCard(page).getByRole("listitem")).toContainText("Appeler avant.");
  await expect(noteField(page)).toHaveValue("");
  await expect(noteField(page)).toBeEnabled();
  await expect(noteCard(page).getByRole("alert")).toHaveCount(0);
  await expect(noteCard(page).getByRole("heading")).toBeFocused();
  // The very same text, on purpose: the card shows the first one, so this is a second note.
  await noteField(page).fill("Appeler avant.");
  await addButton(page).click();
  await expect(noteField(page)).toHaveValue("");
  const keys = posts(api).map((c) => c.headers["idempotency-key"]);
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
});

test("ZB7 A03 R202 a cleared note that the list does not show keeps its key", async ({ page }) => {
  // It may still be on its way to the database: the same text must not be added beside it. An older note with these words proves nothing.
  const { api } = await openNotes(page, {
    notes: [{ ...NOTES[0]!, text: "Appeler avant." }],
    post: (_call, n) => (n === 0 ? "abort" : added),
  });
  await expect(noteCard(page).getByRole("listitem")).toHaveCount(1);
  await noteField(page).fill("Appeler avant.");
  await addButton(page).click();
  await startOver(page).click();
  await expect(noteField(page)).toHaveValue("");
  await noteField(page).fill("Appeler avant.");
  await addButton(page).click();
  await expect(noteField(page)).toHaveValue("");
  const keys = posts(api).map((c) => c.headers["idempotency-key"]);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
});

test("ZB7 A03 a lost answer shows the shared notice and keeps the text", async ({ page }) => {
  await openNotes(page, {
    post: () => refused(409, "STATE_CONFLICT", "request", "answerLost"),
  });
  await noteField(page).fill("Appeler avant.");
  await addButton(page).click();
  await expect(page.getByText(messages.fr.common.answerLost.title)).toBeVisible();
  await expect(noteField(page)).toHaveValue("Appeler avant.");
});

test("ZB7 A03 notes that cannot be read show a retry in the card, and the order stays", async ({
  page,
}) => {
  let down = true;
  await openNotes(page, { read: () => (down ? (apiError(500, "INTERNAL") as never) : undefined) });
  await expect(noteCard(page).getByRole("alert")).toContainText(NOTES_TEXT.error);
  await expect(page.locator("main")).toContainText("FG-R9XT-4MLA-2");
  down = false;
  await noteCard(page).getByRole("button", { name: NOTES_TEXT.retry }).click();
  await expect(noteCard(page).getByRole("listitem")).toHaveCount(2);
});

/** Every socket the page opens, so the test can talk to the latest one. */
async function fakeLive(page: Page) {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => {
    sockets.push(ws);
  });
  return sockets;
}
const at = "2026-12-18T10:00:00Z";
const sendEvent = (socket: WebSocketRoute, name: string, data: Record<string, unknown>) => {
  socket.send(JSON.stringify({ type: "ready", at, heartbeat_seconds: 25 }));
  socket.send(
    JSON.stringify({
      type: "event",
      id: "00000000-0000-4000-8000-000000000901",
      name,
      at,
      data,
    }),
  );
};

test("ZB7 A03 a live re-read of the order keeps the typed note and the focus", async ({ page }) => {
  const sockets = await fakeLive(page);
  const { api } = await openNotes(page);
  const orderReads = () => api.calls.filter((c) => c.path === `/v1/orders/${ID_A}`).length;
  await expect.poll(() => sockets.length).toBe(1);
  await noteField(page).fill("En cours de frappe");
  const before = orderReads();
  sendEvent(sockets[0]!, "order.status", {
    order_id: ID_A,
    tracking_number: "FG-R9XT-4MLA",
    status: "in_transit",
    from_status: "picked_up",
  });
  await expect.poll(orderReads).toBeGreaterThan(before);
  await expect(noteField(page)).toHaveValue("En cours de frappe");
  await expect(noteField(page)).toBeFocused();
});

const noteSends = (api: { calls: Call[] }) =>
  api.calls.filter((c) => c.method === "POST" && c.path.endsWith("/notes"));

/** A03 of an order an agent can confirm: the order is read again after it, and the page drawn anew. */
async function openReceived(page: Page, post: (n: number) => typeof added | "abort" = () => added) {
  const state: { notes: typeof NOTES } = { notes: [] };
  let sent = 0;
  const api = await fakeApi(page, {
    me: me("agent"),
    order: { status: 200, body: ORDER_RECEIVED },
    handlers: [
      (call) => {
        if (call.method === "POST" && call.path.endsWith("/confirm"))
          return { status: 200, body: { ...ORDER_RECEIVED, status: "confirmed" } };
        if (!call.path.endsWith("/notes")) return undefined;
        return call.method === "GET" ? { status: 200, body: { items: state.notes } } : post(sent++);
      },
    ],
  });
  await page.goto(`/fr/commandes/${ORDER_RECEIVED.id}`);
  await expect(noteField(page)).toBeVisible();
  return { api, state };
}
async function confirmOrder(page: Page, api: { calls: Call[] }) {
  const reads = () =>
    api.calls.filter((c) => c.method === "GET" && c.path === `/v1/orders/${ORDER_RECEIVED.id}`)
      .length;
  const before = reads();
  await page.getByRole("button", { name: "Confirmer", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Confirmer la commande" }).click();
  await expect.poll(reads).toBeGreaterThan(before);
  await expect(page.getByRole("status").filter({ hasText: "Commande confirmée." })).toBeVisible();
  await expect(noteField(page)).toBeVisible();
}

test("ZB7 A03 a typed note is still there after the order is confirmed", async ({ page }) => {
  const { api } = await openReceived(page);
  await noteField(page).fill("Rappeler à midi");
  await confirmOrder(page, api);
  await expect(noteField(page)).toHaveValue("Rappeler à midi");
});

test("ZB7 A03 R202 a cut note keeps its message and its key across a confirm", async ({ page }) => {
  const { api } = await openReceived(page, (n) => (n === 0 ? "abort" : added));
  await noteField(page).fill("Une seule fois");
  await addButton(page).click();
  await expect(noteCard(page).getByRole("alert")).toContainText(UNCONFIRMED);
  await confirmOrder(page, api);
  await expect(noteField(page)).toHaveValue("Une seule fois");
  await expect(noteCard(page).getByRole("alert")).toContainText(UNCONFIRMED);
  await addButton(page).click();
  await expect(noteField(page)).toHaveValue("");
  const keys = noteSends(api).map((c) => c.headers["idempotency-key"]);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
});

test("ZB7 A03 a note still being sent during a confirm is not sent twice, and is then listed", async ({
  page,
}) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const { api, state } = await openReceived(page, () => added);
  await page.route("**/v1/orders/*/notes", async (route) => {
    if (route.request().method() === "POST") await held;
    await route.fallback();
  });
  await noteField(page).fill("Une seule fois");
  await addButton(page).click();
  await expect(addButton(page)).toHaveAttribute("aria-busy", "true");
  await confirmOrder(page, api);
  await expect(addButton(page)).toHaveAttribute("aria-busy", "true");
  // forced: Playwright waits for a button that is `aria-disabled`, a person does not
  await addButton(page).click({ force: true });
  state.notes = [{ ...NOTES[0]!, text: "Une seule fois" }];
  release();
  await expect(noteField(page)).toHaveValue("");
  await expect(noteCard(page).getByRole("listitem")).toContainText("Une seule fois");
  expect(noteSends(api)).toHaveLength(1);
});

// ZB7 BO-08 (A02): tick orders, print their labels in one PDF. DR10 only.

const LABELS = messages.fr.backoffice.orders.list.labels;
const printButton = (page: Page) =>
  page.locator("main").getByRole("button", { name: LABELS.button });
const printStep = (page: Page) =>
  page.getByRole("dialog").getByRole("button", { name: LABELS.print, exact: true });
/** BO10: the button, then "Imprimer" in the step that asks the format. */
async function printTicked(page: Page) {
  await printButton(page).click();
  await printStep(page).click();
}
const tick = (page: Page, number: string) =>
  page.getByRole("checkbox", { name: selectName("fr", number), exact: true });
const tickPage = (page: Page) =>
  page.getByRole("checkbox", { name: LABELS.selectPage, exact: true });
const selectedText = (page: Page) =>
  page
    .locator("main")
    .getByRole("status")
    .filter({ hasText: /sélectionnée/ });
/** A row whose parcels are all over: nothing to print. */
const DONE_ITEM = listItem({
  id: ID_C,
  tracking_number: "FG-D7WS-3KCN",
  status: "delivered",
  parcels: ORDER_A.parcels.map((p) => ({ ...p, status: "handed_over" as const })),
});

/** A02 with the labels route answering `labels` (a PDF by default); `asked` holds the query of each call. */
async function openLabels(
  page: Page,
  options: {
    role?: string;
    orders?: (query: URLSearchParams) => { status: number; body?: unknown };
    labels?: () => { status: number; body?: unknown };
    url?: string;
  } = {},
) {
  const asked: URLSearchParams[] = [];
  const api = await fakeApi(page, {
    me: me(options.role ?? "agent"),
    orders: options.orders ?? pages,
    handlers: [catalogHandler],
  });
  await page.route("**/v1/parcel-labels**", async (route) => {
    asked.push(new URL(route.request().url()).searchParams);
    const reply = options.labels?.();
    if (!reply)
      return route.fulfill({ status: 200, contentType: "application/pdf", body: "%PDF-1.4" });
    return route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: JSON.stringify(reply.body),
    });
  });
  await page.goto(options.url ?? "/fr/commandes");
  await expect(page.getByRole("link", { name: "FG-R9XT-4MLA" })).toBeVisible();
  return { api, asked };
}
const next = (page: Page) => page.getByRole("button", { name: "Suivant" });
const previous = (page: Page) => page.getByRole("button", { name: "Précédent" });
const SECOND = listItem({ id: ID_C, tracking_number: "FG-D7WS-3KCN" });
const twoPrintable = (query: URLSearchParams) =>
  query.get("cursor") === "cur-1"
    ? { status: 200, body: { items: [SECOND], next_cursor: null } }
    : firstPage;

for (const role of ["operations", "agent", "logistics", "admin"] as const) {
  test(`ZB7 BO-08 DR10 the ${role} ticks orders and prints their labels`, async ({ page }) => {
    await openLabels(page, { role });
    await expect(printButton(page)).toBeVisible();
    await expect(tick(page, "FG-R9XT-4MLA")).toBeEnabled();
  });
}

test("ZB7 BO-08 DR10 customer service gets no checkbox and no print button", async ({ page }) => {
  await openLabels(page, { role: "customer_service" });
  await expect(page.locator("main").getByRole("checkbox")).toHaveCount(0);
  await expect(printButton(page)).toHaveCount(0);
});

test("ZB7 BO-08 the PDF holds exactly the ticked orders, across two pages", async ({ page }) => {
  const { asked } = await openLabels(page, { orders: twoPrintable });
  await tick(page, "FG-7K4M-2QXP").check();
  await next(page).click();
  await tick(page, "FG-D7WS-3KCN").check();
  await expect(selectedText(page)).toContainText("2 commandes sélectionnées");
  await previous(page).click();
  await expect(tick(page, "FG-7K4M-2QXP")).toBeChecked();
  await expect(tick(page, "FG-R9XT-4MLA")).not.toBeChecked();
  const download = page.waitForEvent("download");
  await printButton(page).click();
  await printStep(page).evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^etiquettes-\d{4}-\d{2}-\d{2}\.pdf$/);
  expect(await readFile((await file.path())!, "utf8")).toBe("%PDF-1.4");
  expect(asked).toHaveLength(1);
  expect(asked[0]!.getAll("order_id")).toEqual([ID_B, ID_C]);
  expect(asked[0]!.get("lang")).toBe("fr");
});

test("ZB7 BO-08 a row with no parcel to label cannot be ticked", async ({ page }) => {
  await openLabels(page, {
    orders: () => ({ status: 200, body: { items: [ITEMS[0], DONE_ITEM], next_cursor: null } }),
  });
  await expect(tick(page, "FG-D7WS-3KCN")).toBeDisabled();
  await tickPage(page).check();
  await expect(tickPage(page)).toBeChecked();
  await expect(selectedText(page)).toContainText("1 commande sélectionnée");
});

test("ZB7 BO-08 the header checkbox is mixed, then ticks and unticks the page", async ({
  page,
}) => {
  await openLabels(page);
  await tick(page, "FG-R9XT-4MLA").check();
  await expect(tickPage(page)).toBeChecked({ indeterminate: true });
  await tickPage(page).click();
  await expect(tickPage(page)).toBeChecked();
  await expect(tick(page, "FG-7K4M-2QXP")).toBeChecked();
  await tickPage(page).click();
  await expect(tick(page, "FG-R9XT-4MLA")).not.toBeChecked();
  await expect(selectedText(page)).toHaveCount(0);
});

test("ZB7 BO-08 'Tout désélectionner' empties the selection", async ({ page }) => {
  await openLabels(page);
  await tickPage(page).check();
  await page.getByRole("button", { name: LABELS.clear }).click();
  await expect(tick(page, "FG-R9XT-4MLA")).not.toBeChecked();
  await expect(page.getByRole("button", { name: LABELS.clear })).toHaveCount(0);
});

test("ZB7 BO-08 changing a filter drops the selection, even once back", async ({ page }) => {
  await openLabels(page);
  await tick(page, "FG-R9XT-4MLA").check();
  await openStates(page);
  const received = page.getByRole("button", { name: "Reçue", exact: true });
  await received.click();
  await expect(page).toHaveURL(/status=received/);
  await expect(selectedText(page)).toHaveCount(0);
  await received.click();
  await expect(page).toHaveURL(/\/fr\/commandes$/);
  await expect(tick(page, "FG-R9XT-4MLA")).not.toBeChecked();
});

test("ZB7 BO-08 no more than 50 orders, and the list says so", async ({ page }) => {
  const many = Array.from({ length: 51 }, (_, i) =>
    listItem({
      id: `6f1d7c1e-0a52-4c0e-9b6a-${String(i).padStart(12, "0")}`,
      tracking_number: `FG-AAAA-${String(i).padStart(4, "0")}`,
    }),
  );
  const { asked } = await openLabels(page, {
    orders: () => ({ status: 200, body: { items: [ITEMS[0], ...many], next_cursor: null } }),
  });
  await tickPage(page).click();
  await expect(selectedText(page)).toContainText("50 commandes sélectionnées");
  await expect(page.getByText(LABELS.limit.replace("{max}", "50"))).toBeVisible();
  await expect(tick(page, "FG-AAAA-0050")).toBeDisabled();
  await expect(tick(page, "FG-AAAA-0000")).toBeEnabled();
  const download = page.waitForEvent("download");
  await printTicked(page);
  await download;
  expect(asked[0]!.getAll("order_id")).toHaveLength(50);
});

test("ZB7 BO-08 printing with nothing ticked says to tick first", async ({ page }) => {
  const { asked } = await openLabels(page);
  await printButton(page).click();
  await expect(page.locator("main").getByRole("alert")).toContainText(LABELS.none);
  await tick(page, "FG-R9XT-4MLA").check();
  await expect(page.getByText(LABELS.none)).toHaveCount(0);
  expect(asked).toEqual([]);
});

for (const [name, reply, message, reread] of [
  [
    "409 nothing to print",
    refused(409, "STATE_CONFLICT", "order_id", "noParcelToLabel"),
    LABELS.errors.nothingToPrint,
    true,
  ],
  ["404", refused(404, "NOT_FOUND"), LABELS.errors.notFound, true],
  ["403", refused(403, "ACCESS_DENIED"), LABELS.errors.forbidden, false],
  ["500", refused(500, "INTERNAL"), LABELS.errors.unavailable, false],
] as const) {
  test(`ZB7 BO-08 ${name} is said in words, and keeps the selection`, async ({ page }) => {
    const { api } = await openLabels(page, { labels: () => reply });
    const lists = () => api.calls.filter((c) => c.path === "/v1/orders").length;
    await tick(page, "FG-R9XT-4MLA").check();
    const before = lists();
    await printTicked(page);
    await expect(page.locator("main").getByRole("alert")).toContainText(message);
    await expect(tick(page, "FG-R9XT-4MLA")).toBeChecked();
    if (reread) await expect.poll(lists).toBeGreaterThan(before);
    else expect(lists()).toBe(before);
  });
}

test("ZB7 BO-08 the 409 stays said when the re-read unticks the order", async ({ page }) => {
  let done = false;
  await openLabels(page, {
    orders: () => ({
      status: 200,
      body: {
        items: [done ? { ...ITEMS[0]!, parcels: DONE_ITEM.parcels } : ITEMS[0], ITEMS[1]],
        next_cursor: null,
      },
    }),
    labels: () => {
      done = true;
      return refused(409, "STATE_CONFLICT", "order_id", "noParcelToLabel");
    },
  });
  await tick(page, "FG-R9XT-4MLA").check();
  await printTicked(page);
  await expect(tick(page, "FG-R9XT-4MLA")).toBeDisabled();
  await expect(tick(page, "FG-R9XT-4MLA")).not.toBeChecked();
  await expect(page.getByText(LABELS.errors.nothingToPrint)).toBeVisible();
  // the person's own next tick clears it
  await tick(page, "FG-7K4M-2QXP").check();
  await expect(page.getByText(LABELS.errors.nothingToPrint)).toHaveCount(0);
});

test("ZB7 BO-08 a failure is said even when another order was ticked meanwhile", async ({
  page,
}) => {
  await openLabels(page, { labels: () => apiError(500, "INTERNAL") as never });
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/v1/parcel-labels**", async (route) => {
    await held;
    await route.fallback();
  });
  await tick(page, "FG-R9XT-4MLA").check();
  await printTicked(page);
  await expect(page.getByRole("button", { name: LABELS.busy })).toBeVisible();
  await tick(page, "FG-7K4M-2QXP").check();
  release();
  await expect(page.locator("main").getByRole("alert")).toContainText(LABELS.errors.unavailable);
});

test("ZB7 BO-08 a 401 on the labels reads the session again", async ({ page }) => {
  const opened = await openLabels(page, {
    labels: () => {
      opened.api.me = null;
      return refused(401, "AUTH_REQUIRED");
    },
  });
  await tick(page, "FG-R9XT-4MLA").check();
  await printTicked(page);
  await expect(page).toHaveURL(/\/fr\/connexion\?next=%2Fcommandes/);
});

test("ZB7 BO-08 a live re-read keeps the selection, minus what can no longer be printed", async ({
  page,
}) => {
  const sockets = await fakeLive(page);
  let done = false;
  await openLabels(page, {
    orders: () => ({
      status: 200,
      body: {
        items: [ITEMS[0], done ? { ...ITEMS[1]!, parcels: DONE_ITEM.parcels } : ITEMS[1]],
        next_cursor: null,
      },
    }),
  });
  await tickPage(page).check();
  await expect.poll(() => sockets.length).toBe(1);
  done = true;
  sendEvent(sockets[0]!, "order.status", {
    order_id: ID_B,
    tracking_number: "FG-7K4M-2QXP",
    status: "delivered",
    from_status: "in_transit",
  });
  await expect(tick(page, "FG-7K4M-2QXP")).toBeDisabled();
  await expect(tick(page, "FG-7K4M-2QXP")).not.toBeChecked();
  await expect(tick(page, "FG-R9XT-4MLA")).toBeChecked();
  await expect(selectedText(page)).toContainText("1 commande sélectionnée");
});

test("ZB7 BO-08 on a phone the hidden header checkbox is out of reach", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await openLabels(page);
  await expect(tick(page, "FG-R9XT-4MLA")).toBeVisible();
  await expect(tickPage(page)).toHaveCount(0);
});

for (const locale of LOCALES) {
  test(`ZB7 BO-08 A02 at 1440px in ${locale.code}: the table does not scroll sideways`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fakeApi(page, { me: me("agent"), orders: pages, handlers: [catalogHandler] });
    await page.goto(`/${locale.code}/commandes`);
    const region = page.getByRole("region", {
      name: messages[locale.code].backoffice.orders.list.caption,
    });
    await expect(region).toContainText("FG-R9XT-4MLA");
    expect(await region.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    const padding = (at: string) =>
      region
        .locator(at)
        .evaluateAll((cells) => cells.map((c) => getComputedStyle(c).paddingInlineStart));
    expect(await padding("thead th")).toEqual(await padding("tbody tr:first-child > td"));
  });
}

// ZB7 A03: the parcels table is whole inside its card (the COD column was cut at 1440).

const FULL_ORDER = {
  ...ORDER_A,
  parcels: ORDER_A.parcels.map((p, i) => ({
    ...p,
    weight_measured_g: 12_500,
    proof_at: "2026-12-10T11:00:00Z",
    status: i === 0 ? ("delivery_failed" as const) : ("handed_over" as const),
    attempts: 2,
    cod_millimes: 1_248_500,
  })),
};

for (const locale of LOCALES) {
  for (const width of [1440, 1366, 1280]) {
    test(`ZB7 A03 parcels table in ${locale.code} at ${width}px: nothing is cut`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await fakeApi(page, { me: me("agent"), order: { status: 200, body: FULL_ORDER } });
      await page.goto(`/${locale.code}/commandes/${ID_A}`);
      const region = page.getByRole("region", {
        name: messages[locale.code].backoffice.orders.detail.parcelsCaption,
      });
      await expect(region).toContainText("FG-R9XT-4MLA-2");
      expect(await region.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
      // Each header starts where its cells start (none is drawn when the parcels are cards).
      const padding = (at: string) =>
        region
          .locator(at)
          .evaluateAll((cells) => cells.map((c) => getComputedStyle(c).paddingInlineStart));
      if ((await region.boundingBox())!.width >= 600)
        expect(await padding("thead th")).toEqual(await padding("tbody tr:first-child > td"));
      const card = (await region.locator("xpath=..").boundingBox())!;
      for (const cell of await region.locator("tbody tr > td:last-child").all()) {
        const box = (await cell.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(card.x - 0.5);
        expect(box.x + box.width).toBeLessThanOrEqual(card.x + card.width + 0.5);
      }
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });
  }
}

const RECORD = "0196f000-0000-7000-8000-00000000c001";
const RECURRING_ORDER = {
  ...ORDER_A,
  staff: { ...STAFF, recurring_order: { id: "rec-1", customer_record_id: RECORD } },
};
const header = (page: Page) => page.locator("main h1").locator("../..");

for (const role of ["operations", "agent", "customer_service", "admin", "logistics"] as const) {
  test(`CMD-11 BO-10 DR03 A03 (${role}): the order of a recurrence says so`, async ({ page }) => {
    const api = await fakeApi(page, {
      me: me(role),
      order: { status: 200, body: RECURRING_ORDER },
      handlers: [notesHandler(() => NOTES)],
    });
    await page.goto(`/fr/commandes/${ID_A}`);
    await expect(header(page)).toContainText("Commande récurrente");
    const link = header(page).getByRole("link", { name: /Commande récurrente/ });
    // Logistics cannot open a customer: the mark alone.
    if (role === "logistics") await expect(link).toHaveCount(0);
    else await expect(link).toHaveAttribute("href", `/fr/clients/${RECORD}?onglet=recurrentes`);
    expect(api.unexpected).toEqual([]);
  });
}

for (const [name, staff] of [
  ["null", { ...STAFF, recurring_order: null }],
  ["absent", STAFF],
] as const) {
  test(`CMD-11 A03: no mark when the recurrence is ${name}`, async ({ page }) => {
    await fakeApi(page, {
      me: me("operations"),
      order: { status: 200, body: { ...ORDER_A, staff } },
      handlers: [notesHandler(() => NOTES)],
    });
    await page.goto(`/fr/commandes/${ID_A}`);
    await expect(page.locator("main h1")).toHaveText("FG-R9XT-4MLA");
    await expect(page.locator("main")).not.toContainText("Commande récurrente");
  });
}

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`CMD-11 A03 mark in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await fakeApi(page, {
        me: me("operations"),
        order: { status: 200, body: RECURRING_ORDER },
        handlers: [notesHandler(() => NOTES)],
      });
      await page.goto(`/${locale.code}/commandes/${ID_A}`);
      const t = messages[locale.code].backoffice.orders.detail;
      await expect(header(page)).toContainText(t.recurring.mark);
      await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await checkPage(page, locale);
        const dir = process.env.SHOTS_DIR;
        if (dir && locale.code !== "en" && (theme === "light" || viewport.width === 1440))
          await page.screenshot({
            path: `${dir}/cmd11-a03-${locale.code}-${viewport.width}-${theme}.png`,
          });
      }
    });
  }
}

test("BO-03 A02 shows the driver and the time left or the lateness", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-10T12:00:00Z"));
  const items = [
    listItem({
      id: ID_A,
      tracking_number: "FG-R9XT-4MLA",
      status: "in_transit",
      eta_at: "2026-12-10T11:52:00Z",
      staff_summary: { driver_name: "Mehdi B.", hold_reasons: [] },
    }),
    listItem({
      id: ID_B,
      tracking_number: "FG-7K4M-2QXP",
      status: "confirmed",
      eta_at: "2026-12-10T12:22:00Z",
    }),
  ];
  await fakeApi(page, {
    me: me("agent"),
    orders: { status: 200, body: { items, next_cursor: null } },
  });
  await page.goto("/fr/commandes");
  const first = page.getByRole("row", { name: /FG-R9XT-4MLA/ });
  await expect(first).toContainText("Mehdi B.");
  await expect(first).toContainText(/−8\smin/);
  await expect(page.getByRole("row", { name: /FG-7K4M-2QXP/ })).toContainText(/22\smin restantes/);
});
