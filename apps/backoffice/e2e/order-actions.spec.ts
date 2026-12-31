import { messages } from "@fastgo/i18n";
import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, alertOf, apiError, checkPage, fakeApi, me } from "./helpers";
import {
  ID_A,
  ID_B,
  ID_C,
  ORDER_CLAIM_ONLY,
  ORDER_CONFIRMED,
  ORDER_DELIVERED,
  ORDER_MAY_HAVE_FEE,
  ORDER_RECEIVED,
  ORDER_WITH_FEE,
  listItem,
} from "./orders-fixtures";

// 26c-2 BO-03 BO-04 DR05 DR06: A05 (orders to confirm) and confirm / cancel on A03, against a faked /v1.

const RECEIVED_ITEMS = [
  listItem({ id: ID_B, tracking_number: "FG-7K4M-2QXP", status: "received" }),
  listItem({ id: ID_C, tracking_number: "FG-D7WS-3KCN", status: "received" }),
];
const queue = { status: 200, body: { items: RECEIVED_ITEMS, next_cursor: null } };
const OK = { status: 200, body: { id: ID_B } };
const conflict = (reason: string) => ({
  status: 409,
  body: {
    error: {
      code: "STATE_CONFLICT",
      message: "SERVER TEXT, never shown",
      fields: [{ name: "status", reason }],
      trace_id: "tr-e2e",
    },
  },
});
const feeRequired = (name: string) => ({
  status: 422,
  body: {
    error: {
      code: "RULE_REFUSED",
      message: "SERVER TEXT, never shown",
      fields: [{ name, reason: "feeRequired" }],
      trace_id: "tr-e2e",
    },
  },
});

const DR05_ROLES = ["operations", "agent", "admin"] as const;
const NOT_DR05 = ["management", "logistics", "customer_service", "accountant", "cashier"] as const;
// Who may cancel a `received` order: the API's roles without logistics, whose "A" (DR06) starts once an agent confirmed.
const CANCEL_ROLES = ["operations", "agent", "admin"] as const;

const dialog = (page: Page) => page.getByRole("dialog");

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`DR05 A05 in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await fakeApi(page, { me: me("agent"), orders: queue });
      await page.goto(`/${locale.code}/a-confirmer`);
      await expect(page.getByText("FG-7K4M-2QXP").first()).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });

    test(`DR06 the cancel dialog in ${locale.code} at ${viewport.width}px: axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await fakeApi(page, {
        me: me("agent"),
        order: { status: 200, body: ORDER_WITH_FEE },
      });
      await page.goto(`/${locale.code}/commandes/${ID_A}`);
      await expect(page.locator("main h1")).toHaveText("FG-R9XT-4MLA");
      const cancel = messages[locale.code].backoffice.orders.actions.cancel;
      await page.locator("main").getByRole("button", { name: cancel, exact: true }).click();
      await expect(dialog(page)).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });

    test(`DR05 the confirm dialog in ${locale.code} at ${viewport.width}px: axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await fakeApi(page, { me: me("agent"), orders: queue });
      await page.goto(`/${locale.code}/a-confirmer`);
      await page
        .getByRole("row", { name: /FG-7K4M-2QXP/ })
        .getByRole("button")
        .first()
        .click();
      await expect(dialog(page)).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("DR05 A05 asks for the received orders only, and shows them with Confirm and a link to the detail", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("agent"), orders: queue });
  await page.goto("/fr/a-confirmer");
  await expect(page.locator("main h1")).toHaveText("À confirmer");
  await expect(page.getByText("Les plus récentes d'abord.")).toBeVisible();
  const row = page.getByRole("row", { name: /FG-7K4M-2QXP/ });
  await expect(
    row.getByRole("button", { name: "Confirmer la commande FG-7K4M-2QXP" }),
  ).toBeVisible();
  await row.getByRole("link", { name: "Voir la commande FG-7K4M-2QXP" }).click();
  await expect(page).toHaveURL(new RegExp(`/fr/commandes/${ID_B}$`));
  expect(api.calls.find((c) => c.path === "/v1/orders")?.search).toBe("?status=received");
});

test("R209 BO-05 A05 says why an order waits, since when, and can refuse it", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-10T12:00:00Z"));
  const items = [
    listItem({
      id: ID_B,
      tracking_number: "FG-7K4M-2QXP",
      status: "received",
      created_at: "2026-12-10T10:55:00Z",
      staff_summary: { driver_name: null, hold_reasons: ["addressUnpinned", "latePayment"] },
    }),
  ];
  await fakeApi(page, {
    me: me("agent"),
    orders: { status: 200, body: { items, next_cursor: null } },
  });
  await page.goto("/fr/a-confirmer");
  const row = page.getByRole("row", { name: /FG-7K4M-2QXP/ });
  await expect(row).toContainText("Adresse sans repère");
  await expect(row).toContainText("Paiement en retard");
  await expect(row).toContainText(/1\sh\s05/);
  await row.getByRole("button", { name: "Refuser la commande FG-7K4M-2QXP" }).click();
  await expect(page.getByRole("dialog")).toContainText("FG-7K4M-2QXP");
});

for (const role of DR05_ROLES) {
  test(`DR05 the ${role} opens A05`, async ({ page }) => {
    await fakeApi(page, { me: me(role), orders: queue });
    await page.goto("/fr/a-confirmer");
    await expect(page.locator("main h1")).toHaveText("À confirmer");
    await expect(page.getByRole("link", { name: /Voir la commande FG-7K4M-2QXP/ })).toBeVisible();
  });
}
for (const role of NOT_DR05) {
  test(`DR05 the ${role} gets no access to A05, and no order is requested`, async ({ page }) => {
    const api = await fakeApi(page, { me: me(role), orders: queue });
    await page.goto("/fr/a-confirmer");
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    expect(api.calls.filter((c) => c.path.startsWith("/v1/orders"))).toEqual([]);
  });
}

test("DR05 confirm from A05: a step first, one POST with no body, the list read again, the answer said", async ({
  page,
}) => {
  let confirmed = false;
  const api = await fakeApi(page, {
    me: me("operations"),
    orders: () =>
      confirmed ? { status: 200, body: { items: [RECEIVED_ITEMS[1]], next_cursor: null } } : queue,
    confirm: () => {
      confirmed = true;
      return OK;
    },
  });
  await page.goto("/fr/a-confirmer");
  await page.getByRole("button", { name: "Confirmer la commande FG-7K4M-2QXP" }).click();
  await expect(dialog(page)).toContainText("Confirmer la commande FG-7K4M-2QXP ?");
  expect(api.calls.filter((c) => c.method === "POST")).toEqual([]);
  await dialog(page).getByRole("button", { name: "Confirmer la commande" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Commande confirmée." })).toBeVisible();
  await expect(page.getByText("FG-7K4M-2QXP")).toHaveCount(0);
  await expect(page.getByText("FG-D7WS-3KCN").first()).toBeVisible();
  expect(api.calls.filter((c) => c.method === "POST")).toEqual([
    { method: "POST", path: `/v1/orders/${ID_B}/confirm`, search: "", body: null },
  ]);
  expect(api.unexpected).toEqual([]);
});

test("DR05 'Retour' closes the step and sends nothing", async ({ page }) => {
  const api = await fakeApi(page, { me: me("agent"), orders: queue });
  await page.goto("/fr/a-confirmer");
  await page.getByRole("button", { name: "Confirmer la commande FG-7K4M-2QXP" }).click();
  await dialog(page).getByRole("button", { name: "Retour" }).click();
  await expect(dialog(page)).toBeHidden();
  expect(api.calls.filter((c) => c.method === "POST")).toEqual([]);
});

test("DR05 the button is busy while the request runs: one POST, even after a second click", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("agent"),
    orders: queue,
    confirm: OK,
    actionDelayMs: 600,
  });
  await page.goto("/fr/a-confirmer");
  await page.getByRole("button", { name: "Confirmer la commande FG-7K4M-2QXP" }).click();
  const submit = dialog(page).getByRole("button", { name: "Confirmer la commande" });
  await submit.click();
  const busy = dialog(page).getByRole("button", { name: "Confirmation…" });
  await expect(busy).toBeDisabled();
  await expect(busy).toHaveAttribute("aria-busy", "true");
  await busy.click({ force: true }).catch(() => undefined);
  await expect(page.getByRole("status").filter({ hasText: "Commande confirmée." })).toBeVisible();
  expect(api.calls.filter((c) => c.method === "POST")).toHaveLength(1);
});

test("DR05 confirm on the detail: the order is read again as confirmed and the button goes", async ({
  page,
}) => {
  let confirmed = false;
  const api = await fakeApi(page, {
    me: me("agent"),
    order: () => ({ status: 200, body: confirmed ? ORDER_CONFIRMED : ORDER_RECEIVED }),
    confirm: () => {
      confirmed = true;
      return OK;
    },
  });
  await page.goto(`/fr/commandes/${ID_B}`);
  await expect(page.getByRole("button", { name: "Confirmer", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Confirmer", exact: true }).click();
  await dialog(page).getByRole("button", { name: "Confirmer la commande" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Commande confirmée." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirmer", exact: true })).toHaveCount(0);
  await expect(page.locator("main").getByText("Confirmée", { exact: true }).first()).toBeVisible();
  expect(api.calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual([
    `/v1/orders/${ID_B}/confirm`,
  ]);
});

test("DR05 no Confirm on an order that is not received", async ({ page }) => {
  await fakeApi(page, { me: me("agent"), order: { status: 200, body: ORDER_CONFIRMED } });
  await page.goto(`/fr/commandes/${ID_B}`);
  await expect(page.locator("main h1")).toHaveText("FG-7K4M-2QXP");
  await expect(page.getByRole("button", { name: "Confirmer", exact: true })).toHaveCount(0);
});

test("DR06 T29 logistics is offered Cancel once the order is confirmed", async ({ page }) => {
  await fakeApi(page, { me: me("logistics"), order: { status: 200, body: ORDER_CONFIRMED } });
  await page.goto(`/fr/commandes/${ID_B}`);
  await expect(page.locator("main h1")).toHaveText("FG-7K4M-2QXP");
  await expect(page.getByRole("button", { name: "Annuler la commande", exact: true })).toHaveCount(
    1,
  );
});

for (const role of [...DR05_ROLES, "logistics", "customer_service"] as const) {
  test(`DR05 DR06 the ${role} sees the buttons the matrix gives it on a received order`, async ({
    page,
  }) => {
    await fakeApi(page, { me: me(role), order: { status: 200, body: ORDER_RECEIVED } });
    await page.goto(`/fr/commandes/${ID_B}`);
    await expect(page.locator("main h1")).toHaveText("FG-7K4M-2QXP");
    const confirm = page.getByRole("button", { name: "Confirmer", exact: true });
    const cancel = page.getByRole("button", { name: "Annuler la commande", exact: true });
    await expect(confirm).toHaveCount((DR05_ROLES as readonly string[]).includes(role) ? 1 : 0);
    await expect(cancel).toHaveCount((CANCEL_ROLES as readonly string[]).includes(role) ? 1 : 0);
  });
}

test("DR06 no Cancel when the order is over or only a claim is possible", async ({ page }) => {
  for (const order of [ORDER_CLAIM_ONLY, ORDER_DELIVERED]) {
    await fakeApi(page, { me: me("admin"), order: { status: 200, body: order } });
    await page.goto(`/fr/commandes/${ID_C}`);
    await expect(page.locator("main h1")).toHaveText("FG-D7WS-3KCN");
    await expect(page.getByRole("button", { name: "Annuler la commande" })).toHaveCount(0);
    await page.unroute("**/v1/**");
  }
});

test("DR06 cancel free: 'Sans frais' is the default and sends accepted_fee none with no amount", async ({
  page,
}) => {
  let canceled = false;
  const api = await fakeApi(page, {
    me: me("agent"),
    order: () => ({
      status: 200,
      body: canceled
        ? {
            ...ORDER_RECEIVED,
            status: "canceled",
            cancel_option: { option: "none", fee_millimes: null },
          }
        : ORDER_RECEIVED,
    }),
    cancel: () => {
      canceled = true;
      return { status: 200, body: { status: "canceled", fee: "none" } };
    },
  });
  await page.goto(`/fr/commandes/${ID_B}`);
  await page.getByRole("button", { name: "Annuler la commande", exact: true }).click();
  await expect(dialog(page).getByRole("radio", { name: /Sans frais/ })).toBeChecked();
  await expect(dialog(page).getByRole("radio")).toHaveCount(1);
  await dialog(page).getByRole("button", { name: "Annuler la commande" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Commande annulée." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Annuler la commande" })).toHaveCount(0);
  expect(api.calls.filter((c) => c.method === "POST")).toEqual([
    {
      method: "POST",
      path: `/v1/orders/${ID_B}/cancel`,
      search: "",
      body: { accepted_fee: "none" },
    },
  ]);
});

test("T43 R505 a canceled order with a travel fee never says 'Sans frais.': it names the amount", async ({
  page,
}) => {
  await fakeApi(page, {
    me: me("agent"),
    order: () => ({
      status: 200,
      body: {
        ...ORDER_RECEIVED,
        status: "canceled",
        cancel: { at: "2026-12-10T09:00:00Z", fee: "none", fee_millimes: null },
        cancel_option: { option: "none", fee_millimes: null, travel_fees_millimes: 5000 },
      },
    }),
  });
  await page.goto(`/fr/commandes/${ID_B}`);
  await expect(page.getByText("Sans frais d'annulation.")).toBeVisible();
  await expect(page.getByText(/^Frais de déplacement, facturés ou à décider/)).toContainText(
    "5,000",
  );
  await expect(page.getByText("Sans frais.", { exact: true })).toHaveCount(0);
});

test("DR06 cancel with the fee of the order: the amount comes from cancel_option and goes back as accepted_fee_millimes", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("operations"),
    order: { status: 200, body: ORDER_WITH_FEE },
    cancel: { status: 200, body: { status: "canceled", fee: "applies" } },
  });
  await page.goto(`/fr/commandes/${ID_A}`);
  await page.getByRole("button", { name: "Annuler la commande", exact: true }).click();
  await expect(dialog(page).getByRole("radio", { name: /Sans frais/ })).toBeChecked();
  const withFee = dialog(page).getByRole("radio", { name: /Avec frais d'annulation/ });
  await expect(withFee).toBeVisible();
  await expect(dialog(page)).toContainText("5,000 TND");
  await withFee.check();
  await dialog(page).getByRole("button", { name: "Annuler la commande" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Commande annulée." })).toBeVisible();
  expect(api.calls.find((c) => c.method === "POST")?.body).toEqual({
    accepted_fee: "applies",
    accepted_fee_millimes: 5000,
  });
});

test("DR06 a fee picked then dismissed is not kept: the dialog reopens on 'Sans frais'", async ({
  page,
}) => {
  await fakeApi(page, { me: me("operations"), order: { status: 200, body: ORDER_WITH_FEE } });
  await page.goto(`/fr/commandes/${ID_A}`);
  const open = page.getByRole("button", { name: "Annuler la commande", exact: true });
  await open.click();
  await dialog(page)
    .getByRole("radio", { name: /Avec frais d'annulation/ })
    .check();
  await dialog(page)
    .getByRole("button", { name: /Garder/ })
    .click();
  await expect(dialog(page)).toBeHidden();
  await open.click();
  await expect(dialog(page).getByRole("radio", { name: /Sans frais/ })).toBeChecked();
});

test("DR05 DR06 refusals are said as text, then the order is read again", async ({ page }) => {
  const cases = [
    {
      name: "confirm 409",
      order: ORDER_RECEIVED,
      id: ID_B,
      open: "Confirmer",
      submit: "Confirmer la commande",
      api: { confirm: conflict("notWaitingForConfirmation") },
      text: "Cette commande n'attend plus de confirmation.",
    },
    {
      name: "cancel claimOnly",
      order: ORDER_WITH_FEE,
      id: ID_A,
      open: "Annuler la commande",
      submit: "Annuler la commande",
      api: { cancel: conflict("claimOnly") },
      text: "l'annulation n'est plus possible, une réclamation est nécessaire",
    },
    {
      name: "cancel notCancellable",
      order: ORDER_WITH_FEE,
      id: ID_A,
      open: "Annuler la commande",
      submit: "Annuler la commande",
      api: { cancel: conflict("notCancellable") },
      text: "Cette commande ne peut plus être annulée.",
    },
    {
      name: "cancel feeRequired",
      order: ORDER_WITH_FEE,
      id: ID_A,
      open: "Annuler la commande",
      submit: "Annuler la commande",
      api: { cancel: feeRequired("accepted_fee_millimes") },
      text: "Les frais ont changé.",
    },
  ] as const;
  for (const c of cases) {
    const api = await fakeApi(page, {
      me: me("admin"),
      order: { status: 200, body: c.order },
      ...c.api,
    });
    await page.goto(`/fr/commandes/${c.id}`);
    await page.getByRole("button", { name: c.open, exact: true }).click();
    const reads = api.calls.filter(
      (x) => x.method === "GET" && x.path === `/v1/orders/${c.id}`,
    ).length;
    await dialog(page).getByRole("button", { name: c.submit }).click();
    await expect(page.getByRole("status").filter({ hasText: c.text }), c.name).toBeVisible();
    await expect(dialog(page)).toBeHidden();
    // RV-10: the notice can show before the second read is sent.
    await expect
      .poll(
        () => api.calls.filter((x) => x.method === "GET" && x.path === `/v1/orders/${c.id}`).length,
        { message: `${c.name}: the order is read again` },
      )
      .toBeGreaterThan(reads);
    await page.unroute("**/v1/**");
  }
});

test("DR05 a 403 on the action says the person may not do it", async ({ page }) => {
  await fakeApi(page, {
    me: me("agent"),
    order: { status: 200, body: ORDER_RECEIVED },
    confirm: apiError(403, "ACCESS_DENIED"),
  });
  await page.goto(`/fr/commandes/${ID_B}`);
  await page.getByRole("button", { name: "Confirmer", exact: true }).click();
  await dialog(page).getByRole("button", { name: "Confirmer la commande" }).click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Vous n'avez pas le droit d'effectuer cette action." }),
  ).toBeVisible();
});

test("DR05 a 401 on the action sends the person to sign-in", async ({ page }) => {
  const api = await fakeApi(page, {
    me: me("agent"),
    order: { status: 200, body: ORDER_RECEIVED },
    confirm: () => {
      api.me = null;
      return apiError(401, "AUTH_REQUIRED");
    },
  });
  await page.goto(`/fr/commandes/${ID_B}`);
  await page.getByRole("button", { name: "Confirmer", exact: true }).click();
  await dialog(page).getByRole("button", { name: "Confirmer la commande" }).click();
  await expect(page).toHaveURL(/\/fr\/connexion/);
});

for (const [name, reply] of [
  ["a 500", apiError(500, "INTERNAL_ERROR")],
  ["a cut connection", "abort"],
  [
    "a 409 request busy (#139)",
    {
      status: 409,
      body: {
        error: {
          code: "STATE_CONFLICT",
          message: "SERVER TEXT, never shown",
          fields: [{ name: "request", reason: "busy" }],
          trace_id: "tr-e2e",
        },
      },
    },
  ],
] as const) {
  test(`DR05 ${name} on the action keeps the step, says so, and the same button tries again`, async ({
    page,
  }) => {
    let answers = 0;
    const api = await fakeApi(page, {
      me: me("agent"),
      order: { status: 200, body: ORDER_RECEIVED },
      confirm: () => (answers++ === 0 ? reply : OK),
    });
    await page.goto(`/fr/commandes/${ID_B}`);
    await page.getByRole("button", { name: "Confirmer", exact: true }).click();
    await dialog(page).getByRole("button", { name: "Confirmer la commande" }).click();
    await expect(dialog(page)).toBeVisible();
    await expect(alertOf(page).or(dialog(page).getByRole("alert"))).toContainText("ne répond pas");
    await expect(dialog(page).getByRole("button", { name: "Confirmer la commande" })).toBeEnabled();
    await dialog(page).getByRole("button", { name: "Confirmer la commande" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Commande confirmée." })).toBeVisible();
    const posts = api.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual(posts[0]);
  });
}

const BUSY_409 = {
  status: 409,
  body: {
    error: {
      code: "STATE_CONFLICT",
      message: "SERVER TEXT, never shown",
      fields: [{ name: "request", reason: "busy" }],
      trace_id: "tr-e2e",
    },
  },
};
for (const [name, reply] of [
  ["a 500", apiError(500, "INTERNAL_ERROR")],
  ["a cut connection", "abort"],
  ["a 409 request busy (#139)", BUSY_409],
] as const) {
  test(`DR06 ${name} on cancel keeps the step, and the retry sends the same body (fee and amount)`, async ({
    page,
  }) => {
    let answers = 0;
    const api = await fakeApi(page, {
      me: me("agent"),
      order: { status: 200, body: ORDER_WITH_FEE },
      cancel: () =>
        answers++ === 0 ? reply : { status: 200, body: { status: "canceled", fee: "applies" } },
    });
    await page.goto(`/fr/commandes/${ID_A}`);
    await page.getByRole("button", { name: "Annuler la commande", exact: true }).click();
    await dialog(page)
      .getByRole("radio", { name: /Avec frais d'annulation/ })
      .check();
    await dialog(page).getByRole("button", { name: "Annuler la commande" }).click();
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByRole("alert")).toContainText("ne répond pas");
    await expect(
      dialog(page).getByRole("radio", { name: /Avec frais d'annulation/ }),
    ).toBeChecked();
    await dialog(page).getByRole("button", { name: "Annuler la commande" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Commande annulée." })).toBeVisible();
    const posts = api.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[0]?.body).toEqual({ accepted_fee: "applies", accepted_fee_millimes: 5000 });
    expect(posts[1]?.body).toEqual(posts[0]?.body);
  });
}

test("DR06 mayHaveFee: 'frais à décider' is offered, and goes as accepted_fee backOfficeDecides with no amount", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("operations"),
    order: { status: 200, body: ORDER_MAY_HAVE_FEE },
    cancel: { status: 200, body: { status: "canceled", fee: "backOfficeDecides" } },
  });
  await page.goto(`/fr/commandes/${ID_A}`);
  await page.getByRole("button", { name: "Annuler la commande", exact: true }).click();
  await expect(dialog(page).getByRole("radio")).toHaveCount(2);
  await dialog(page)
    .getByRole("radio", { name: /Frais à décider ensuite/ })
    .check();
  await dialog(page).getByRole("button", { name: "Annuler la commande" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Commande annulée." })).toBeVisible();
  const body = api.calls.find((c) => c.method === "POST")?.body;
  expect(body).toEqual({ accepted_fee: "backOfficeDecides" });
  expect(body).not.toHaveProperty("accepted_fee_millimes");
});

test("DR05 a 400 on the action is said as a refused request (reload the page), not as a retry", async ({
  page,
}) => {
  await fakeApi(page, {
    me: me("agent"),
    order: { status: 200, body: ORDER_RECEIVED },
    confirm: apiError(400, "VALIDATION_FAILED"),
  });
  await page.goto(`/fr/commandes/${ID_B}`);
  await page.getByRole("button", { name: "Confirmer", exact: true }).click();
  await dialog(page).getByRole("button", { name: "Confirmer la commande" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "La demande a été refusée" }),
  ).toBeVisible();
  await expect(dialog(page)).toBeHidden();
});

test("DR05 A05 a 409 notWaitingForConfirmation says so and the list is read again", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("agent"),
    orders: queue,
    confirm: conflict("notWaitingForConfirmation"),
  });
  await page.goto("/fr/a-confirmer");
  await page.getByRole("button", { name: "Confirmer la commande FG-7K4M-2QXP" }).click();
  const reads = api.calls.filter((c) => c.path === "/v1/orders").length;
  await dialog(page).getByRole("button", { name: "Confirmer la commande" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Cette commande n'attend plus de confirmation." }),
  ).toBeVisible();
  await expect(dialog(page)).toBeHidden();
  await expect
    .poll(() => api.calls.filter((c) => c.path === "/v1/orders").length)
    .toBeGreaterThan(reads);
});

test("DR05 Escape does not close the step while the request runs, and the other rows cannot confirm", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("agent"),
    orders: queue,
    confirm: OK,
    actionDelayMs: 800,
  });
  await page.goto("/fr/a-confirmer");
  await page.getByRole("button", { name: "Confirmer la commande FG-7K4M-2QXP" }).click();
  await dialog(page).getByRole("button", { name: "Confirmer la commande" }).click();
  await expect(dialog(page).getByRole("button", { name: "Confirmation…" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Confirmer la commande FG-D7WS-3KCN" }),
  ).toBeDisabled();
  await expect(page.getByRole("status").filter({ hasText: "Commande confirmée." })).toBeVisible();
  expect(api.calls.filter((c) => c.method === "POST")).toHaveLength(1);
});

test("DR05 DR06 after an action the focus is on the notice, not lost on the page", async ({
  page,
}) => {
  await fakeApi(page, {
    me: me("agent"),
    orders: queue,
    confirm: OK,
  });
  await page.goto("/fr/a-confirmer");
  await page.getByRole("button", { name: "Confirmer la commande FG-7K4M-2QXP" }).click();
  await dialog(page).getByRole("button", { name: "Confirmer la commande" }).click();
  const notice = page.locator("main div[tabindex='-1']").filter({ hasText: "Commande confirmée." });
  await expect(notice).toBeFocused();
});
