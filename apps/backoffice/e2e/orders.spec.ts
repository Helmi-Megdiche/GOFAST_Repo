import { expect, test, type Page } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import {
  LOCALES,
  VIEWPORTS,
  alertOf,
  apiError,
  checkPage,
  fakeApi,
  me,
  stallBody,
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
  ORDER_A,
  ORDER_CONFIRMED,
  ORDER_NO_COD,
  ORDER_RECEIVED,
  order,
} from "./orders-fixtures";

// 26c-1 BO-03, DR03 (A02 list, A03 detail): read only, against a faked /v1. The fake answers are typed on the contract (orders-fixtures.ts).

const DR03_ROLES = ["operations", "agent", "logistics", "customer_service", "admin"] as const;
const OTHER_ROLES = ["management", "accountant", "cashier"] as const;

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
      await expect(page.getByLabel(t.zone, { exact: true }).locator("option")).toHaveCount(4);
      await expect(page.getByRole("button", { name: t.unassigned, exact: true })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(page.getByText("FG-R9XT-4MLA").first()).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });

    test(`DR03 A03 detail in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await fakeApi(page, { me: me("agent"), order: { status: 200, body: ORDER_A } });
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
      await expect(history).toContainText(messages[locale.code].account.closedName);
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
  await page.getByRole("button", { name: "Reçue", exact: true }).click();
  await expect(page).toHaveURL(/\/fr\/commandes\?status=received$/);
  await expect(page.getByRole("button", { name: "Reçue", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.getByRole("button", { name: "Livrée", exact: true }).click();
  await expect(page).toHaveURL(/status=received&status=delivered$/);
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

test("DR03 the detail shows parties, parcels, price lines and the history, newest first, and no confirm, assign or note button", async ({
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
  // 26c-2: Cancel is the one action (the fixture's cancel_option is withFee, the order is not `received`); no confirm, assign or note.
  await expect(main.getByRole("button")).toHaveText(["Annuler la commande"]);
});

const printLink = (page: Page) => page.locator('main a[href^="/v1/parcel-labels"]');

for (const locale of LOCALES) {
  test(`BO-08 DR10 ${locale.code}: the order page downloads the labels of the order`, async ({
    page,
  }) => {
    await fakeApi(page, { me: me("agent"), order: { status: 200, body: ORDER_A } });
    await page.goto(`/${locale.code}/commandes/${ID_A}`);
    const t = messages[locale.code].backoffice.orders.detail;
    const link = page.getByRole("link", {
      name: t.printLabelsOf.replace("{number}", "FG-R9XT-4MLA"),
    });
    await expect(link).toHaveText(t.printLabels);
    await expect(link).toHaveAttribute(
      "href",
      `/v1/parcel-labels?order_id=${ID_A}&lang=${locale.code}`,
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
  await expect(page.getByLabel("Zone", { exact: true }).locator("option")).toHaveText([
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
  await expect(zones.locator("option")).toHaveCount(5);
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

test("BO-03 A03 the history says who made each step, and a closed account has no name", async ({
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
    "Compte fermé (livreur)",
    "Mehdi K. (équipe)",
    ", système",
    "Yasmine B. (client)",
  ]);
  // No actor on the step: the date alone.
  await page.goto(`/fr/commandes/${ID_B}`);
  await expect(steps).toHaveCount(3);
  await expect(steps.filter({ hasText: /\(|système/ })).toHaveCount(0);
});
