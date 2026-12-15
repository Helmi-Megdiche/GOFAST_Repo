import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, apiError, checkPage, fakeApi, me } from "./helpers";
import { ID_B, ID_C, failedPickup } from "./orders-fixtures";

// 26c-5 BO-08 BO-09 DR09 DR10: A09, the failed pickups (new window, cancel), against a faked /v1.
// The "Remises ratées" tab is not built: its read route does not exist (#26 plan 26c-5).

const ITEMS = [
  failedPickup(ID_B, "FG-7K4M-2QXP"),
  failedPickup(ID_C, "FG-D7WS-3KCN", { cancel_option: { option: "withFee", fee_millimes: 5000 } }),
];
const queue = { status: 200, body: { items: ITEMS, next_cursor: null } };
const OK = { status: 200, body: { id: ID_B, status: "confirmed", pickup_slot: {} } };
const refusal = (status: number, code: string, name: string, reason: string) => ({
  status,
  body: {
    error: {
      code,
      message: "SERVER TEXT, never shown",
      fields: [{ name, reason }],
      trace_id: "tr-e2e",
    },
  },
});
const BUSY_409 = refusal(409, "STATE_CONFLICT", "request", "busy");

const ACT_ROLES = ["operations", "agent", "logistics", "admin"] as const;
const VIEW_ONLY = ["customer_service"] as const;
const NO_ACCESS = ["management", "accountant", "cashier"] as const;

const dialog = (page: Page) => page.getByRole("dialog");
const fill = async (page: Page, date = "2026-12-15", start = "09:00", end = "11:00") => {
  await dialog(page).getByLabel("Date de collecte (heure de Tunis)").fill(date);
  await dialog(page).getByLabel("Début de la fenêtre").fill(start);
  await dialog(page).getByLabel("Fin de la fenêtre").fill(end);
};
const open = async (page: Page, code = "FG-7K4M-2QXP") => {
  await page.getByRole("button", { name: `Nouvelle fenêtre pour la commande ${code}` }).click();
};
const send = (page: Page) => dialog(page).getByRole("button", { name: "Donner cette fenêtre" });

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`DR09 A09 in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await fakeApi(page, { me: me("agent"), orders: queue });
      await page.goto(`/${locale.code}/incidents`);
      await expect(page.getByText("FG-7K4M-2QXP").first()).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });

    test(`DR10 the new-window dialog in ${locale.code} at ${viewport.width}px: axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await fakeApi(page, { me: me("agent"), orders: queue });
      await page.goto(`/${locale.code}/incidents`);
      await page.locator("main table button").first().click();
      await expect(dialog(page)).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });

    test(`DR10 the cancel dialog from A09 in ${locale.code} at ${viewport.width}px: axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await fakeApi(page, { me: me("agent"), orders: queue });
      await page.goto(`/${locale.code}/incidents`);
      await page.locator("main table button").nth(1).click();
      await expect(dialog(page)).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("DR09 A09 asks for the pickup_failed orders only, and no failed-deliveries tab is drawn", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("agent"), orders: queue });
  await page.goto("/fr/incidents?tab=deliveries");
  await expect(page.locator("main h1")).toHaveText("Incidents");
  await expect(page.getByRole("row", { name: /FG-7K4M-2QXP/ })).toBeVisible();
  await expect(page.getByRole("tab")).toHaveCount(0);
  expect(api.calls.find((c) => c.path === "/v1/orders")?.search).toBe("?status=pickup_failed");
});

for (const role of ACT_ROLES) {
  test(`DR10 the ${role} sees New window and Cancel`, async ({ page }) => {
    await fakeApi(page, { me: me(role), orders: queue });
    await page.goto("/fr/incidents");
    const row = page.getByRole("row", { name: /FG-7K4M-2QXP/ });
    await expect(row.getByRole("button", { name: /Nouvelle fenêtre/ })).toBeVisible();
    await expect(row.getByRole("button", { name: /Annuler la commande/ })).toBeVisible();
  });
}
for (const role of VIEW_ONLY) {
  test(`DR09 DR10 the ${role} sees the list and no action`, async ({ page }) => {
    await fakeApi(page, { me: me(role), orders: queue });
    await page.goto("/fr/incidents");
    await expect(page.getByRole("row", { name: /FG-7K4M-2QXP/ })).toBeVisible();
    await expect(page.locator("main table button")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Voir la commande FG-7K4M-2QXP" })).toBeVisible();
  });
}
for (const role of NO_ACCESS) {
  test(`DR09 the ${role} gets no access to A09, and no order is requested`, async ({ page }) => {
    const api = await fakeApi(page, { me: me(role), orders: queue });
    await page.goto("/fr/incidents");
    await expect(page.getByText("FG-7K4M-2QXP")).toHaveCount(0);
    expect(api.calls.filter((c) => c.path === "/v1/orders")).toEqual([]);
  });
}

test("DR10 new window: Tunis times go as UTC, from is pickup_failed, one POST, the list read again", async ({
  page,
}) => {
  let done = false;
  const api = await fakeApi(page, {
    me: me("agent"),
    orders: () => (done ? { status: 200, body: { items: [ITEMS[1]], next_cursor: null } } : queue),
    reschedule: () => {
      done = true;
      return OK;
    },
  });
  await page.goto("/fr/incidents");
  await open(page);
  await fill(page);
  await dialog(page).getByLabel("Motif (facultatif, interne)").fill("Client absent");
  await send(page).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Nouvelle fenêtre enregistrée" }),
  ).toBeVisible();
  await expect(page.getByText("FG-7K4M-2QXP")).toHaveCount(0);
  const posts = api.calls.filter((c) => c.method === "POST");
  expect(posts).toHaveLength(1);
  expect(posts[0]!.headers["idempotency-key"]).toBeUndefined(); // x-replay is state: no key
  expect(posts[0]).toMatchObject({
    path: `/v1/orders/${ID_B}/reschedule`,
    body: {
      from: "pickup_failed",
      slot: { start_at: "2026-12-15T08:00:00.000Z", end_at: "2026-12-15T10:00:00.000Z" },
      reason: "Client absent",
    },
  });
});

test("DR10 an incomplete window sends nothing and says what is missing", async ({ page }) => {
  const api = await fakeApi(page, { me: me("agent"), orders: queue });
  await page.goto("/fr/incidents");
  await open(page);
  await send(page).click();
  await expect(dialog(page)).toContainText("Renseignez la date et les deux heures.");
  await expect(dialog(page).getByLabel("Date de collecte (heure de Tunis)")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await expect(dialog(page).getByLabel("Début de la fenêtre")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await fill(page, "2026-12-15", "09:00", "");
  await send(page).click();
  await expect(dialog(page).getByLabel("Date de collecte (heure de Tunis)")).not.toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await expect(dialog(page).getByLabel("Début de la fenêtre")).not.toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await expect(dialog(page).getByLabel("Fin de la fenêtre")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  expect(api.calls.filter((c) => c.method === "POST")).toEqual([]);
});

test("DR10 'Retour' closes the step and sends nothing", async ({ page }) => {
  const api = await fakeApi(page, { me: me("agent"), orders: queue });
  await page.goto("/fr/incidents");
  await open(page);
  await dialog(page).getByRole("button", { name: "Retour" }).click();
  await expect(dialog(page)).toBeHidden();
  expect(api.calls.filter((c) => c.method === "POST")).toEqual([]);
});

test("DR10 422 slotInvalid: the server's reason is said in the step, the window can be changed and sent again", async ({
  page,
}) => {
  let answers = 0;
  const api = await fakeApi(page, {
    me: me("agent"),
    orders: queue,
    reschedule: () => (answers++ === 0 ? refusal(422, "RULE_REFUSED", "slot", "slotInvalid") : OK),
  });
  await page.goto("/fr/incidents");
  await open(page);
  await fill(page, "2026-12-15", "11:00", "09:00");
  await send(page).click();
  await expect(dialog(page)).toContainText("Le serveur refuse cette fenêtre");
  await expect(dialog(page).getByLabel("Fin de la fenêtre")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await expect(dialog(page).getByLabel("Début de la fenêtre")).toHaveAttribute(
    "aria-describedby",
    /.+/,
  );
  await dialog(page).getByLabel("Fin de la fenêtre").fill("12:00");
  await expect(dialog(page)).not.toContainText("Le serveur refuse cette fenêtre");
  await fill(page, "2026-12-15", "09:00", "11:00");
  await send(page).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Nouvelle fenêtre enregistrée" }),
  ).toBeVisible();
  const posts = api.calls.filter((c) => c.method === "POST");
  expect(posts).toHaveLength(2);
  expect(posts[1]!.body).not.toEqual(posts[0]!.body);
});

test("DR10 422 on service.slot: the delivery slot is over, the step says to cancel", async ({
  page,
}) => {
  await fakeApi(page, {
    me: me("agent"),
    orders: queue,
    reschedule: refusal(422, "RULE_REFUSED", "service.slot", "slotInvalid"),
  });
  await page.goto("/fr/incidents");
  await open(page);
  await fill(page);
  await send(page).click();
  await expect(dialog(page)).toContainText("créneau de livraison");
  await expect(dialog(page)).toContainText("annulez la commande");
});

test("DR10 409 staleFrom: said as text, the step closes and the list is read again", async ({
  page,
}) => {
  let reads = 0;
  const api = await fakeApi(page, {
    me: me("agent"),
    orders: () => {
      reads++;
      return queue;
    },
    reschedule: refusal(409, "STATE_CONFLICT", "from", "staleFrom"),
  });
  await page.goto("/fr/incidents");
  await open(page);
  await fill(page);
  await send(page).click();
  await expect(dialog(page)).toBeHidden();
  await expect(
    page.getByRole("status").filter({ hasText: "n'est plus une collecte ratée" }),
  ).toBeVisible();
  await expect.poll(() => reads).toBe(2);
  expect(api.unexpected).toEqual([]);
});

for (const [name, reply] of [
  ["a 500", apiError(500, "INTERNAL_ERROR")],
  ["a cut connection", "abort"],
  ["a 409 request busy (#139)", BUSY_409],
] as const) {
  test(`DR10 ${name} keeps the step, and the retry sends the same body`, async ({ page }) => {
    let answers = 0;
    const api = await fakeApi(page, {
      me: me("agent"),
      orders: queue,
      reschedule: () => (answers++ === 0 ? reply : OK),
    });
    await page.goto("/fr/incidents");
    await open(page);
    await fill(page);
    await dialog(page).getByLabel("Motif (facultatif, interne)").fill("Porte fermée");
    await send(page).click();
    await expect(dialog(page)).toContainText("ne répond pas");
    await expect(send(page)).toBeEnabled();
    await send(page).click();
    await expect(
      page.getByRole("status").filter({ hasText: "Nouvelle fenêtre enregistrée" }),
    ).toBeVisible();
    const posts = api.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[1]!.body).toEqual(posts[0]!.body);
  });
}

test("DR10 403 and 404 and 400 on the action are said as text", async ({ page }) => {
  const replies = [
    [apiError(403, "ACCESS_DENIED"), "pas le droit"],
    [apiError(404, "NOT_FOUND"), "n'existe plus"],
    [apiError(400, "VALIDATION_FAILED"), "refusée par le serveur"],
  ] as const;
  let n = 0;
  await fakeApi(page, { me: me("agent"), orders: queue, reschedule: () => replies[n++]![0] });
  await page.goto("/fr/incidents");
  for (const [, text] of replies) {
    await open(page);
    await fill(page);
    await send(page).click();
    await expect(page.getByRole("status").filter({ hasText: text })).toBeVisible();
  }
});

test("DR10 a 401 on the reschedule reads the session again and sends the person to sign-in", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("agent"),
    orders: queue,
    reschedule: () => {
      api.me = null;
      return apiError(401, "AUTH_REQUIRED");
    },
  });
  await page.goto("/fr/incidents");
  await open(page);
  await fill(page);
  await send(page).click();
  await expect(page).toHaveURL(/\/fr\/connexion/);
});

test("DR10 Escape does not close the step while the request runs; the button is busy and one POST goes", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("agent"),
    orders: queue,
    reschedule: OK,
    actionDelayMs: 600,
  });
  await page.goto("/fr/incidents");
  await open(page);
  await fill(page);
  await send(page).click();
  const busy = dialog(page).getByRole("button", { name: "Envoi…" });
  await expect(busy).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toBeVisible();
  await expect(
    page.getByRole("status").filter({ hasText: "Nouvelle fenêtre enregistrée" }),
  ).toBeVisible();
  expect(api.calls.filter((c) => c.method === "POST")).toHaveLength(1);
});

test("DR10 after an action the focus is on the notice", async ({ page }) => {
  await fakeApi(page, { me: me("agent"), orders: queue, reschedule: OK });
  await page.goto("/fr/incidents");
  await open(page);
  await fill(page);
  await send(page).click();
  const notice = page.getByRole("status").filter({ hasText: "Nouvelle fenêtre enregistrée" });
  await expect(notice).toBeVisible();
  await expect(notice.locator("xpath=..")).toBeFocused();
});

test("DR10 cancel from A09: the 26c-2 step, the fee of the order goes back, the list is read again", async ({
  page,
}) => {
  let done = false;
  const api = await fakeApi(page, {
    me: me("agent"),
    orders: () => ({
      status: 200,
      body: { items: done ? [ITEMS[0]] : ITEMS, next_cursor: null },
    }),
    cancel: () => {
      done = true;
      return { status: 200, body: { id: ID_C, status: "canceled", fee: "applies" } };
    },
  });
  await page.goto("/fr/incidents");
  await page.getByRole("button", { name: "Annuler la commande FG-D7WS-3KCN" }).click();
  await dialog(page)
    .getByRole("radio", { name: /Avec frais d'annulation/ })
    .check();
  await dialog(page).getByRole("button", { name: "Annuler la commande" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Commande annulée." })).toBeVisible();
  await expect(page.getByText("FG-D7WS-3KCN")).toHaveCount(0);
  const posts = api.calls.filter((c) => c.method === "POST");
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({
    path: `/v1/orders/${ID_C}/cancel`,
    body: { accepted_fee: "applies", accepted_fee_millimes: 5000 },
  });
});

test("DR10 cancel from A09 busy 409: the retry sends the same body", async ({ page }) => {
  let answers = 0;
  const api = await fakeApi(page, {
    me: me("agent"),
    orders: queue,
    cancel: () =>
      answers++ === 0
        ? BUSY_409
        : { status: 200, body: { id: ID_B, status: "canceled", fee: "none" } },
  });
  await page.goto("/fr/incidents");
  await page.getByRole("button", { name: "Annuler la commande FG-7K4M-2QXP" }).click();
  await dialog(page).getByRole("button", { name: "Annuler la commande" }).click();
  await expect(dialog(page)).toContainText("ne répond pas");
  await dialog(page).getByRole("button", { name: "Annuler la commande" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Commande annulée." })).toBeVisible();
  const posts = api.calls.filter((c) => c.method === "POST");
  expect(posts[1]!.body).toEqual(posts[0]!.body);
});

test("DR09 the list: empty, error with a retry", async ({ page }) => {
  let n = 0;
  await fakeApi(page, {
    me: me("agent"),
    orders: () =>
      n++ === 0
        ? apiError(500, "INTERNAL_ERROR")
        : { status: 200, body: { items: [], next_cursor: null } },
  });
  await page.goto("/fr/incidents");
  await expect(page.getByText("Impossible de charger les collectes ratées.")).toBeVisible();
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByText("Aucune collecte ratée à traiter.")).toBeVisible();
});
