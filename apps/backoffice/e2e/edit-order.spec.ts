import { spills } from "@fastgo/config/e2e/spills";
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
import { ID_B, ITEMS, ORDER_CONFIRMED, ORDER_RECEIVED, order } from "./orders-fixtures";
import { CATALOG, ZONE_BARDO, ZONE_LAC } from "./phone-order-fixtures";

// BO-04 DR06 (the edit screen): the edit screen of an order, against a faked /v1. Two PATCHes on one route: a null total asks the price, the total of
// that answer writes. The fake answers are the contract shapes (OrderEditResult).

type Reply = { status: number; body?: unknown } | "abort";
const PREVIEW = {
  applied: false,
  changed: ["parcel.parcels", "recipient.address"],
  previous_total_millimes: 16660,
  total_millimes: 19000,
  lines: [
    { kind: "base", unit_millimes: 12000, count: 1, millimes: 12000 },
    { kind: "distance", unit_millimes: 5000, count: 1, millimes: 5000 },
    { kind: "vat", unit_millimes: null, count: 1, millimes: 2000 },
  ],
  address_unconfirmed: false,
};
const WRITTEN = { ...PREVIEW, applied: true };
const reasons = (status: number, code: string, name: string, reason: string): Reply => ({
  status,
  body: {
    error: { code, message: "SERVER TEXT, never shown", fields: [{ name, reason }], trace_id: "t" },
  },
});

type Options = {
  role?: string;
  order?: Reply;
  /** The answer of the nth PATCH (0 is the first). Default: the preview for a null total, the written change for a total. */
  patch?: (n: number, body: { accepted_total_millimes: number | null }) => Reply | undefined;
};

async function setup(page: Page, options: Options = {}) {
  let n = 0;
  return fakeApi(page, {
    me: me(options.role ?? "agent"),
    orders: { status: 200, body: { items: ITEMS, next_cursor: null } },
    order: options.order ?? { status: 200, body: ORDER_RECEIVED },
    handlers: [
      (call: Call) => {
        if (call.method === "GET" && call.path === "/v1/services")
          return { status: 200, body: CATALOG };
        if (call.method === "PATCH" && call.path === `/v1/orders/${ID_B}`) {
          const body = call.body as { accepted_total_millimes: number | null };
          const pick = options.patch?.(n++, body);
          if (pick) return pick;
          return { status: 200, body: body.accepted_total_millimes === null ? PREVIEW : WRITTEN };
        }
        return undefined;
      },
    ],
  });
}

const patches = (api: Awaited<ReturnType<typeof setup>>) =>
  api.calls.filter((c) => c.method === "PATCH");
const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
const label = (scope: Page | ReturnType<typeof region>, text: string) =>
  scope.getByLabel(new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\*?$`));
const aside = (page: Page) => page.getByRole("complementary");
const preview = (page: Page) => aside(page).getByRole("button", { name: "Voir le nouveau prix" });
const confirm = (page: Page) =>
  aside(page).getByRole("button", { name: /^Confirmer la modification/ });
const url = `/fr/commandes/${ID_B}/modifier`;

/** The change most tests make: the delivery address and the weight of the first parcel. */
async function edit(page: Page) {
  await label(region(page, "Livraison"), "Adresse de livraison").fill("Rue du Bardo 12");
  await label(region(page, "Colis et service"), "Poids du colis 1 (kg)").fill("3");
}

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO-04 DR06 edit screen in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe, with the preview open`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await setup(page);
      await page.goto(`/${locale.code}/commandes/${ID_B}/modifier`);
      await expect(page.locator("#eo-form")).toBeVisible();
      await checkPage(page, locale);
      await page.locator("#eo-form input[inputmode=decimal]").first().fill("3");
      await page.locator("button[type=submit][form=eo-form]").click();
      await expect(aside(page).getByRole("list")).toBeVisible();
      await checkPage(page, locale);
      expect(patches(api)).toHaveLength(1);
      expect(api.unexpected).toEqual([]);
    });
  }
}

const ORDERS = {
  received: ORDER_RECEIVED,
  confirmed: ORDER_CONFIRMED,
};
for (const role of ["agent", "operations", "logistics", "admin"]) {
  for (const status of ["received", "confirmed"] as const) {
    if (role === "logistics" && status === "received") continue; // DR06 T29: tested below
    test(`BO-04 DR06 A03 shows Modifier to ${role} on a ${status} order, and it opens the edit screen`, async ({
      page,
    }) => {
      const api = await setup(page, { role, order: { status: 200, body: ORDERS[status] } });
      await page.goto(`/fr/commandes/${ID_B}`);
      await page.getByRole("link", { name: "Modifier", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/commandes/${ID_B}/modifier$`));
      await expect(page.locator("main h1")).toHaveText("Modifier la commande");
      expect(patches(api)).toEqual([]);
    });
  }
}

test("DR06 T29 A03 hides Modifier from logistics on an order that waits for an agent", async ({
  page,
}) => {
  await setup(page, { role: "logistics", order: { status: 200, body: ORDER_RECEIVED } });
  await page.goto(`/fr/commandes/${ID_B}`);
  await expect(page.locator("main h1")).toHaveText("FG-7K4M-2QXP");
  await expect(page.getByRole("link", { name: "Modifier", exact: true })).toHaveCount(0);
});

const NOT_YOURS = {
  fr: "Cette commande attend un agent",
  ar: "هذا الطلب في انتظار موافقة أحد الأعوان",
  en: "This order is waiting for an agent",
} as const;
for (const locale of LOCALES) {
  const title = NOT_YOURS[locale.code];
  test(`DR06 T29 logistics opening the edit screen of a received order in ${locale.code}: its own card, axe, no form, no PATCH`, async ({
    page,
  }) => {
    const api = await setup(page, {
      role: "logistics",
      order: { status: 200, body: ORDER_RECEIVED },
    });
    await page.goto(`/${locale.code}/commandes/${ID_B}/modifier`);
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await expect(page.locator("#eo-form")).toHaveCount(0);
    await checkPage(page, locale);
    expect(patches(api)).toEqual([]);
  });
}

test("BO-04 DR06 A03 hides Modifier from customer service and on an order that was picked up", async ({
  page,
}) => {
  await setup(page, { role: "customer_service" });
  await page.goto(`/fr/commandes/${ID_B}`);
  await expect(page.locator("main h1")).toBeVisible();
  await expect(page.getByRole("link", { name: "Modifier", exact: true })).toHaveCount(0);

  const picked = order({ id: ID_B, tracking_number: "FG-7K4M-2QXP", status: "picked_up" });
  await setup(page, { role: "agent", order: { status: 200, body: picked } });
  await page.goto(`/fr/commandes/${ID_B}`);
  await expect(page.locator("main h1")).toBeVisible();
  await expect(page.getByRole("link", { name: "Modifier", exact: true })).toHaveCount(0);
});

test("BO-04 DR06 customer service opening the edit screen gets the refused page, and nothing is asked", async ({
  page,
}) => {
  const api = await setup(page, { role: "customer_service" });
  await page.goto(url);
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
  expect(patches(api)).toEqual([]);
  expect(api.calls.filter((c) => c.path.startsWith("/v1/orders/"))).toEqual([]);
});

test("BO-04 DR06 an agent changes the address and a weight, sees the new price, then confirms", async ({
  page,
}) => {
  const api = await setup(page);
  await page.goto(url);
  // The form starts as the order is stored.
  await expect(label(region(page, "Livraison"), "Nom du destinataire")).toHaveValue("Rim A.");
  await expect(label(region(page, "Colis et service"), "Poids du colis 1 (kg)")).toHaveValue("2");
  await expect(label(region(page, "Colis et service"), "Poids du colis 2 (kg)")).toHaveValue("0.5");
  await expect(label(region(page, "Livraison"), "Délégation")).toHaveValue(ZONE_BARDO);
  await expect(label(region(page, "Collecte"), "Délégation")).toHaveValue(ZONE_LAC);
  await expect(label(region(page, "Colis et service"), "Nombre de colis")).not.toBeEditable();
  await expect(confirm(page)).toHaveCount(0);
  await expect(region(page, "Colis et service")).toContainText("Moins de 12 h après l'enlèvement");

  await edit(page);
  await preview(page).click();
  await expect(aside(page).getByText("19,000 TND").first()).toBeVisible();
  await expect(aside(page).getByText(/16,660/)).toBeVisible();
  // The longest button of the back office stays inside its edges, on two lines.
  await expect(confirm(page)).toBeVisible();
  expect(await spills(page)).toEqual([]);
  await expect(aside(page).getByText("Adresse de livraison")).toBeVisible();
  await expect(aside(page).getByText("Poids des colis")).toBeVisible();
  const groups = {
    recipient: { address: { text: "Rue du Bardo 12", landmark: "", zone_id: ZONE_BARDO } },
    parcel: { parcels: [{ weight_g: 3000 }, { weight_g: 500 }] },
  };
  expect(patches(api).map((c) => c.body)).toEqual([{ ...groups, accepted_total_millimes: null }]);
  // Nothing was written yet: the screen still shows the form.
  await expect(page.locator("#eo-form")).toBeVisible();

  await confirm(page).click();
  const notice = page.getByRole("status").filter({ hasText: "Commande modifiée" });
  await expect(notice).toBeVisible();
  await expect(notice).toBeFocused();
  await expect(notice).toContainText("19,000 TND");
  expect(patches(api).map((c) => c.body)).toEqual([
    { ...groups, accepted_total_millimes: null },
    { ...groups, accepted_total_millimes: 19000 },
  ]);
  // No Idempotency-Key: the route replays by state.
  expect(patches(api).map((c) => c.headers["idempotency-key"])).toEqual([undefined, undefined]);
  await expect(page.locator("#eo-form")).toHaveCount(0);
  await notice.getByRole("link", { name: "Retour à la commande" }).click();
  await expect(page).toHaveURL(new RegExp(`/commandes/${ID_B}$`));
  expect(api.unexpected).toEqual([]);
});

test("CMD-10 the preview of a discounted order names the code on its discount line", async ({
  page,
}) => {
  const line = { kind: "discount" as const, unit_millimes: -2000, count: 1, millimes: -2000 };
  const api = await setup(page, {
    order: { status: 200, body: { ...ORDER_RECEIVED, promo_code: "BIENVENUE" } },
    patch: () => ({ status: 200, body: { ...PREVIEW, lines: [...PREVIEW.lines, line] } }),
  });
  await page.goto(url);
  await edit(page);
  await preview(page).click();
  const row = aside(page).locator("dt", { hasText: "Remise (BIENVENUE)" }).last();
  await expect(row.locator("xpath=..")).toContainText(/-2,000/);
  expect(api.unexpected).toEqual([]);
});

test("T38 BO-04 a new pickup slot: every surcharge of the new price is named with its amount and ceiling before confirming (R207)", async ({
  page,
}) => {
  const priced = {
    ...PREVIEW,
    changed: ["sender.slot"],
    total_millimes: 18060,
    lines: [
      { kind: "base", unit_millimes: 16660, count: 1, millimes: 16660 },
      { kind: "surcharge", unit_millimes: 1400, count: 1, millimes: 1400 },
    ],
    surcharges: [
      { code: "night", millimes: 500, ceiling_millimes: 900 },
      { code: "rain", millimes: 900, ceiling_millimes: 3000 },
    ],
  };
  const api = await setup(page, {
    patch: (_, body) => ({
      status: 200,
      body: { ...priced, applied: body.accepted_total_millimes !== null },
    }),
  });
  await page.goto(url);
  await label(region(page, "Collecte"), "Créneau de collecte").selectOption({ index: 1 });
  await preview(page).click();
  const row = (name: string) =>
    aside(page)
      .locator("dt", { hasText: `Majoration ${name}` })
      .locator("xpath=..");
  await expect(row("nuit")).toContainText("0,500");
  await expect(row("nuit")).toContainText("0,900");
  await expect(row("pluie")).toContainText("0,900");
  await expect(row("pluie")).toContainText("3,000");
  // One row per surcharge, no lump line beside them.
  await expect(aside(page).getByText("Majoration", { exact: true })).toHaveCount(0);
  await confirm(page).click();
  await expect(page.getByRole("status").filter({ hasText: "Commande modifiée" })).toBeVisible();
  const [asked, accepted] = patches(api).map((call) => call.body) as {
    sender: { slot: { start_at: string } };
    accepted_total_millimes: number | null;
  }[];
  expect(asked!.sender.slot.start_at).toBeTruthy();
  expect(accepted).toEqual({ ...asked, accepted_total_millimes: 18060 });
});

test("BO-04 DR06 a new recipient phone is sent normalised, nothing else, with a warning under the field", async ({
  page,
}) => {
  const api = await setup(page);
  await page.goto(url);
  await expect(page.getByText(/met fin aux anciens liens de suivi/)).toBeVisible();
  await label(region(page, "Livraison"), "Téléphone").fill("55 123 456");
  await preview(page).click();
  await expect(aside(page).getByText("Nouveau total")).toBeVisible();
  expect(patches(api).map((c) => c.body)).toEqual([
    { recipient: { phone: "+21655123456" }, accepted_total_millimes: null },
  ]);
  expect(page.url()).not.toContain("55");
});

test("BO-04 DR06 a form with nothing changed says there is nothing to change and sends nothing", async ({
  page,
}) => {
  const api = await setup(page);
  await page.goto(url);
  await preview(page).click();
  await expect(aside(page).getByText("Rien à modifier.")).toBeVisible();
  expect(patches(api)).toEqual([]);
  await label(region(page, "Livraison"), "Nom du destinataire").fill("Rim B.");
  await expect(aside(page).getByText("Rien à modifier.")).toHaveCount(0);
});

test("BO-04 DR06 a field with a problem shows it on the field and sends nothing", async ({
  page,
}) => {
  const api = await setup(page);
  await page.goto(url);
  await label(region(page, "Colis et service"), "Poids du colis 1 (kg)").fill("abc");
  await preview(page).click();
  await expect(page.getByText("Indiquez un poids en kg, par exemple 2 ou 2,5.")).toBeVisible();
  expect(patches(api)).toEqual([]);
});

test("BO-04 DR06 editing a field after the preview clears the panel and the confirm button", async ({
  page,
}) => {
  await setup(page);
  await page.goto(url);
  await edit(page);
  await preview(page).click();
  await expect(confirm(page)).toBeVisible();
  await label(region(page, "Colis et service"), "Poids du colis 1 (kg)").fill("4");
  await expect(confirm(page)).toHaveCount(0);
  await expect(aside(page).getByText("Nouveau total")).toHaveCount(0);
  await expect(aside(page).getByText(/Modifiez ce qu'il faut/)).toBeVisible();
});

test("BO-04 DR06 a changed address that the answer says has no pin shows the warning in the panel", async ({
  page,
}) => {
  await setup(page, {
    patch: () => ({ status: 200, body: { ...PREVIEW, address_unconfirmed: true } }),
  });
  await page.goto(url);
  await edit(page);
  await preview(page).click();
  await expect(aside(page).getByText(/n'a pas de repère sur la carte/)).toBeVisible();
});

test("BO-04 DR06 409 missionOpen says to remove the driver first, and keeps the form", async ({
  page,
}) => {
  await setup(page, {
    patch: () => reasons(409, "STATE_CONFLICT", "status", "missionOpen"),
  });
  await page.goto(url);
  await edit(page);
  await preview(page).click();
  await expect(alertOf(page)).toContainText("Retirez d'abord le livreur");
  await expect(page.locator("#eo-form")).toBeVisible();
  await expect(label(region(page, "Colis et service"), "Poids du colis 1 (kg)")).toHaveValue("3");
  await expect(confirm(page)).toHaveCount(0);
});

test("BO-04 DR06 409 notEditable on confirm clears the preview and says the order can no longer be changed", async ({
  page,
}) => {
  await setup(page, {
    patch: (n) => (n === 0 ? undefined : reasons(409, "STATE_CONFLICT", "status", "notEditable")),
  });
  await page.goto(url);
  await edit(page);
  await preview(page).click();
  await confirm(page).click();
  await expect(alertOf(page)).toContainText("ne peut plus être modifiée");
  await expect(confirm(page)).toHaveCount(0);
  await expect(page.locator("#eo-form")).toBeVisible();
});

test("BO-04 DR06 422 quoteChanged on confirm clears the preview and asks to see the price again", async ({
  page,
}) => {
  const api = await setup(page, {
    patch: (n) =>
      n === 1 ? reasons(422, "RULE_REFUSED", "accepted_total_millimes", "quoteChanged") : undefined,
  });
  await page.goto(url);
  await edit(page);
  await preview(page).click();
  await confirm(page).click();
  await expect(alertOf(page)).toContainText("Le prix a changé");
  await expect(confirm(page)).toHaveCount(0);
  // Seeing the price again works from the same form.
  await preview(page).click();
  await expect(confirm(page)).toBeVisible();
  expect(patches(api)).toHaveLength(3);
});

test("BO-04 R211 422 creditLimitExceeded on the price says the company passes its limit, and nothing can be confirmed", async ({
  page,
}) => {
  const api = await setup(page, {
    patch: () => reasons(422, "RULE_REFUSED", "accepted_total_millimes", "creditLimitExceeded"),
  });
  await page.goto(url);
  await edit(page);
  await preview(page).click();
  await expect(alertOf(page)).toContainText("dépasse le plafond de son contrat");
  await expect(confirm(page)).toHaveCount(0);
  expect(patches(api)).toHaveLength(1);
});

test("BO-04 DR06 422 on a field is shown on that field (out of zone, a weight that is too heavy)", async ({
  page,
}) => {
  await setup(page, {
    patch: () => ({
      status: 422,
      body: {
        error: {
          code: "RULE_REFUSED",
          message: "SERVER TEXT, never shown",
          fields: [
            { name: "recipient.address", reason: "outOfZone" },
            { name: "parcel.parcels.0.weight_g", reason: "tooHeavy" },
          ],
          trace_id: "t",
        },
      },
    }),
  });
  await page.goto(url);
  await edit(page);
  await preview(page).click();
  await expect(
    label(region(page, "Livraison"), "Adresse de livraison").locator("xpath=../.."),
  ).toContainText("pas encore desservie");
  await expect(
    label(region(page, "Colis et service"), "Poids du colis 1 (kg)").locator("xpath=../.."),
  ).toContainText("dépasse le poids maximal");
});

test("BO-04 DR06 a 5xx or a cut on confirm says the change is not applied twice, and the retry sends the same body", async ({
  page,
}) => {
  const api = await setup(page, {
    patch: (n) => (n === 1 ? apiError(503, "UNAVAILABLE") : undefined),
  });
  await page.goto(url);
  await edit(page);
  await preview(page).click();
  await confirm(page).click();
  await expect(alertOf(page)).toContainText("n'est pas appliquée deux fois");
  await expect(confirm(page)).toBeVisible();
  await confirm(page).click();
  await expect(page.getByRole("status").filter({ hasText: "Commande modifiée" })).toBeVisible();
  const bodies = patches(api).map((c) => c.body);
  expect(bodies).toHaveLength(3);
  expect(bodies[2]).toEqual(bodies[1]);
});

test("BO-04 DR06 a 404 shows the not found card and a 403 the refused page", async ({ page }) => {
  await setup(page, { patch: () => apiError(404, "NOT_FOUND") });
  await page.goto(url);
  await edit(page);
  await preview(page).click();
  await expect(page.locator("main h1")).toHaveText("Commande introuvable");

  await setup(page, { patch: () => apiError(403, "ACCESS_DENIED") });
  await page.goto(url);
  await edit(page);
  await preview(page).click();
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
});

for (const status of ["picked_up", "canceled", "pickup_failed"] as const) {
  test(`BO-04 DR06 an order that is ${status} shows the card "can no longer be changed", no form and no PATCH`, async ({
    page,
  }) => {
    const body = order({ id: ID_B, tracking_number: "FG-7K4M-2QXP", status });
    const api = await setup(page, { order: { status: 200, body } });
    await page.goto(url);
    await expect(page.getByText("Cette commande ne peut plus être modifiée")).toBeVisible();
    await expect(page.locator("#eo-form")).toHaveCount(0);
    await page.getByRole("link", { name: "Retour à la commande" }).click();
    await expect(page).toHaveURL(new RegExp(`/commandes/${ID_B}$`));
    expect(patches(api)).toEqual([]);
  });
}
