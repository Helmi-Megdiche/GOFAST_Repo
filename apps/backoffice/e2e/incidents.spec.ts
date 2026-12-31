import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, apiError, checkPage, fakeApi, me } from "./helpers";
import { ID_B, ID_C, failedPickup, pendingFee } from "./orders-fixtures";

// 26c-5 BO-08 BO-09 DR09 DR10: A09, the failed pickups (new window, cancel), against a faked /v1.
// T18 BO-09 R501 R502: the "Remises ratées" tab (failed deliveries: reason, photo, new try or return) is at the end of this file.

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
// The windows typed here are judged against this day, never the real one.
test.beforeEach(({ page }) => page.clock.setFixedTime(new Date("2026-12-10T12:00:00Z")));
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

test("DR09 A09 asks for the pickup_failed orders only, and the two tabs are links", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("agent"), orders: queue });
  await page.goto("/fr/incidents?tab=deliveries");
  await page.goto("/fr/incidents");
  await expect(page.locator("main h1")).toHaveText("Incidents");
  await expect(page.getByRole("row", { name: /FG-7K4M-2QXP/ })).toBeVisible();
  await expect(page.getByRole("link", { name: "Collectes ratées" })).toHaveAttribute(
    "aria-current",
    "page",
  );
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
  await fill(page);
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
  await fill(page, "2026-12-15", "09:00", "12:00");
  await send(page).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Nouvelle fenêtre enregistrée" }),
  ).toBeVisible();
  const posts = api.calls.filter((c) => c.method === "POST");
  expect(posts).toHaveLength(2);
  expect(posts[1]!.body).not.toEqual(posts[0]!.body);
});

test("R505 a window that is over or ends before it starts says why, and nothing is sent", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("agent"), orders: queue });
  await page.goto("/fr/incidents");
  await open(page);
  await fill(page, "2026-12-15", "11:00", "09:00");
  await send(page).click();
  await expect(dialog(page)).toContainText("La fin doit être après le début");
  await fill(page, "2026-12-09");
  await send(page).click();
  await expect(dialog(page)).toContainText("Cette fenêtre est déjà passée");
  expect(api.calls.filter((c) => c.method === "POST")).toEqual([]);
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

// T18 BO-09 R501 R502 DR09 DR10: the failed deliveries tab.
const P1 = "5c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c01";
const P2 = "5c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c02";
const PHOTO = "4c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d01";
const failedParcel = (
  id: string,
  barcode: string,
  attempts: number,
  failure: Record<string, unknown> | null,
) => ({
  parcel_id: id,
  barcode,
  order_id: ID_B,
  tracking_number: "FG-7K4M-2QXP",
  status: "delivery_failed",
  attempts,
  attempts_max: 2,
  last_failure: failure && {
    reason_code: "recipientAbsent",
    reason_note: null,
    at: "2026-12-14T09:30:00Z",
    photo_id: null,
    ...failure,
  },
});
const first = failedParcel(P1, "FG-7K4M-2QXP-01", 1, {
  reason_note: "Sonnette en panne",
  photo_id: PHOTO,
});
const last = failedParcel(P2, "FG-7K4M-2QXP-02", 2, { reason_code: "addressIncorrect" });
const parcels = { status: 200, body: { items: [first, last], next_cursor: null } };
const MOVED = { status: 200, body: { id: P1, status: "at_depot", attempts: 1 } };
const TAB = "/fr/incidents?tab=deliveries";
const rowOf = (page: Page, code: string) => page.getByRole("row", { name: new RegExp(code) });

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`T18 DR09 the failed deliveries tab in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await fakeApi(page, { me: me("agent"), parcels });
      await page.goto(`/${locale.code}/incidents?tab=deliveries`);
      await expect(page.getByText("FG-7K4M-2QXP-01").first()).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });

    test(`T18 DR10 the photo, new try and return dialogs in ${locale.code} at ${viewport.width}px: axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await fakeApi(page, { me: me("agent"), parcels });
      await page.goto(`/${locale.code}/incidents?tab=deliveries`);
      await expect(page.getByText("FG-7K4M-2QXP-01").first()).toBeVisible();
      // Buttons of the table, in order: photo, new try, return (first row); return (second row).
      for (const index of [0, 1, 2]) {
        await page.locator("main table button").nth(index).click();
        await expect(dialog(page)).toBeVisible();
        await checkPage(page, locale);
        await page.keyboard.press("Escape");
        await expect(dialog(page)).toBeHidden();
      }
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("T18 BO-09 the failed delivery shows its reason, note, attempts and photo", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("agent"), parcels });
  await page.goto(TAB);
  const row = rowOf(page, "FG-7K4M-2QXP-01");
  await expect(row).toContainText("Destinataire absent");
  await expect(row).toContainText("Sonnette en panne");
  await expect(row).toContainText("1 sur 2");
  await expect(page.getByText(/colis sur cette page/)).toBeVisible();
  await expect(
    row.getByRole("link", { name: "Voir la commande du colis FG-7K4M-2QXP-01" }),
  ).toHaveAttribute("href", `/fr/commandes/${ID_B}`);
  await row.getByRole("button", { name: "Voir la photo du colis FG-7K4M-2QXP-01" }).click();
  const image = dialog(page).getByRole("img", {
    name: "Photo de la remise ratée du colis FG-7K4M-2QXP-01",
  });
  await expect(image).toBeVisible();
  await expect(image).toHaveAttribute("src", `/v1/photos/${PHOTO}`);
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
  // No photo: said as text, no button.
  const bare = rowOf(page, "FG-7K4M-2QXP-02");
  await expect(bare).toContainText("Aucune photo");
  await expect(bare).toContainText("Adresse incorrecte ou introuvable");
  expect(api.calls.find((c) => c.path === "/v1/parcels")?.search).toBe("?status=delivery_failed");
});

test("R501 ZA3 an order with three tries still offers one after the second", async ({ page }) => {
  const third = { ...last, attempts_max: 3 };
  await fakeApi(page, {
    me: me("agent"),
    parcels: { status: 200, body: { items: [third], next_cursor: null } },
  });
  await page.goto(TAB);
  const row = rowOf(page, "FG-7K4M-2QXP-02");
  await expect(row).toContainText("2 sur 3");
  await expect(
    row.getByRole("button", { name: "Nouvel essai pour le colis FG-7K4M-2QXP-02" }),
  ).toBeVisible();
});

// T12 R503 SUI-03: the window the recipient picked shows on the failed delivery row, in Tunis time (UTC+1).
test("T12 the window chosen by the recipient shows on the failed delivery, in Tunis time", async ({
  page,
}) => {
  const chosen = {
    ...first,
    recipient_slot: {
      start_at: "2026-12-15T07:00:00Z",
      end_at: "2026-12-15T09:00:00Z",
      chosen_at: "2026-12-14T10:00:00Z",
    },
  };
  const api = await fakeApi(page, {
    me: me("agent"),
    parcels: { status: 200, body: { items: [chosen, last], next_cursor: null } },
  });
  await page.goto(TAB);
  const row = rowOf(page, "FG-7K4M-2QXP-01");
  await expect(row.getByTestId("recipient-slot")).toContainText(
    "Créneau choisi par le destinataire : 15 décembre 2026, 08 h 00 à 10 h 00",
  );
  // a parcel with no choice shows nothing
  await expect(rowOf(page, "FG-7K4M-2QXP-02").getByTestId("recipient-slot")).toHaveCount(0);
  expect(api.unexpected).toEqual([]);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`T12 the chosen window in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const chosen = {
        ...first,
        recipient_slot: {
          start_at: "2026-12-15T07:00:00Z",
          end_at: "2026-12-15T09:00:00Z",
          chosen_at: "2026-12-14T10:00:00Z",
        },
      };
      await fakeApi(page, {
        me: me("agent"),
        parcels: { status: 200, body: { items: [chosen, last], next_cursor: null } },
      });
      await page.goto(`/${locale.code}/incidents?tab=deliveries`);
      await expect(page.getByTestId("recipient-slot")).toBeVisible();
      await checkPage(page, locale);
    });
  }
}

test("T18 BO-09 a photo that does not load says so in text", async ({ page }) => {
  await fakeApi(page, { me: me("agent"), parcels, photo: { status: 404, body: {} } });
  await page.goto(TAB);
  await rowOf(page, "FG-7K4M-2QXP-01")
    .getByRole("button", { name: "Voir la photo du colis FG-7K4M-2QXP-01" })
    .click();
  await expect(dialog(page).getByText("La photo ne peut pas être chargée.")).toBeVisible();
  await expect(dialog(page).getByRole("img")).toHaveCount(0);
});

test("T18 the tab is in the address and the links switch it", async ({ page }) => {
  await fakeApi(page, { me: me("agent"), orders: queue, parcels });
  await page.goto(TAB);
  const deliveries = page.getByRole("link", { name: "Remises ratées" });
  await expect(deliveries).toHaveAttribute("aria-current", "page");
  await page.getByRole("link", { name: "Collectes ratées" }).click();
  await expect(page).toHaveURL(/tab=pickups/);
  await expect(page.getByRole("row", { name: /FG-7K4M-2QXP/ })).toBeVisible();
  await deliveries.click();
  await expect(page).toHaveURL(/tab=deliveries/);
  await expect(rowOf(page, "FG-7K4M-2QXP-01")).toBeVisible();
  await page.goto("/fr/incidents?tab=x");
  await expect(page.getByRole("link", { name: "Collectes ratées" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("T18 R501 after the last try only the return is proposed", async ({ page }) => {
  let done = false;
  const api = await fakeApi(page, {
    me: me("agent"),
    parcels: () => ({
      status: 200,
      body: { items: done ? [first] : [first, last], next_cursor: null },
    }),
    parcelMove: () => {
      done = true;
      return { status: 200, body: { id: P2, status: "returning", attempts: 2 } };
    },
  });
  await page.goto(TAB);
  const row = rowOf(page, "FG-7K4M-2QXP-02");
  await expect(row).toContainText("2 sur 2");
  await expect(row).toContainText("Retour proposé : dernier essai atteint");
  await expect(row.getByRole("button", { name: /Nouvel essai/ })).toHaveCount(0);
  await row.getByRole("button", { name: /Retour à l'expéditeur/ }).click();
  const send = dialog(page).getByRole("button", { name: "Renvoyer à l'expéditeur" });
  await send.click();
  await expect(dialog(page)).toContainText("Indiquez le motif du retour.");
  expect(api.calls.filter((c) => c.method === "POST")).toEqual([]);
  await dialog(page)
    .getByLabel(/Motif du retour/)
    .fill("  Adresse introuvable, expéditeur prévenu ");
  await send.click();
  await expect(page.getByRole("status").filter({ hasText: "Retour enregistré" })).toBeVisible();
  await expect(page.getByText("FG-7K4M-2QXP-02")).toHaveCount(0);
  const posts = api.calls.filter((c) => c.method === "POST");
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({
    path: `/v1/parcels/${P2}/return`,
    body: { from: "delivery_failed", reason: "Adresse introuvable, expéditeur prévenu" },
  });
});

test("T18 a first failure offers a new try and a return", async ({ page }) => {
  const api = await fakeApi(page, { me: me("agent"), parcels, parcelMove: MOVED });
  await page.goto(TAB);
  const row = rowOf(page, "FG-7K4M-2QXP-01");
  await expect(row.getByRole("button", { name: /Nouvel essai/ })).toBeVisible();
  await expect(row.getByRole("button", { name: /Retour à l'expéditeur/ })).toBeVisible();
  await expect(row).not.toContainText("Retour proposé");
  await row.getByRole("button", { name: /Nouvel essai/ }).click();
  await dialog(page).getByRole("button", { name: "Lancer un nouvel essai" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Nouvel essai enregistré" }),
  ).toBeVisible();
  const posts = api.calls.filter((c) => c.method === "POST");
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({
    path: `/v1/parcels/${P1}/retry`,
    body: { from: "delivery_failed" },
  });
  expect(posts[0]!.headers["idempotency-key"]).toBeUndefined(); // x-replay is state: no key
});

test("T18 R501 422 attemptsExhausted is said as text and the list is read again", async ({
  page,
}) => {
  let reads = 0;
  await fakeApi(page, {
    me: me("agent"),
    parcels: () => {
      reads++;
      return parcels;
    },
    parcelMove: refusal(422, "RULE_REFUSED", "attempts", "attemptsExhausted"),
  });
  await page.goto(TAB);
  await rowOf(page, "FG-7K4M-2QXP-01")
    .getByRole("button", { name: /Nouvel essai/ })
    .click();
  await dialog(page).getByRole("button", { name: "Lancer un nouvel essai" }).click();
  await expect(dialog(page)).toBeHidden();
  await expect(
    page.getByRole("status").filter({ hasText: "seul le retour à l'expéditeur reste possible" }),
  ).toBeVisible();
  await expect.poll(() => reads).toBe(2);
});

test("T18 409 staleFrom is said as text and the list is read again", async ({ page }) => {
  let reads = 0;
  await fakeApi(page, {
    me: me("agent"),
    parcels: () => {
      reads++;
      return parcels;
    },
    parcelMove: refusal(409, "STATE_CONFLICT", "from", "staleFrom"),
  });
  await page.goto(TAB);
  await rowOf(page, "FG-7K4M-2QXP-02")
    .getByRole("button", { name: /Retour à l'expéditeur/ })
    .click();
  await dialog(page)
    .getByLabel(/Motif du retour/)
    .fill("Adresse fausse");
  await dialog(page).getByRole("button", { name: "Renvoyer à l'expéditeur" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "n'est plus en remise ratée" }),
  ).toBeVisible();
  await expect.poll(() => reads).toBe(2);
});

for (const [name, reply] of [
  ["a 500", apiError(500, "INTERNAL_ERROR")],
  ["a cut connection", "abort"],
  ["a 409 request busy (#139)", BUSY_409],
] as const) {
  test(`T18 ${name} keeps the return step, and the retry sends the same body`, async ({ page }) => {
    let answers = 0;
    const api = await fakeApi(page, {
      me: me("agent"),
      parcels,
      parcelMove: () => (answers++ === 0 ? reply : MOVED),
    });
    await page.goto(TAB);
    await rowOf(page, "FG-7K4M-2QXP-01")
      .getByRole("button", { name: /Retour à l'expéditeur/ })
      .click();
    await dialog(page)
      .getByLabel(/Motif du retour/)
      .fill("Adresse fausse");
    const send = dialog(page).getByRole("button", { name: "Renvoyer à l'expéditeur" });
    await send.click();
    await expect(dialog(page)).toContainText("ne répond pas");
    await send.click();
    await expect(page.getByRole("status").filter({ hasText: "Retour enregistré" })).toBeVisible();
    const posts = api.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[1]!.body).toEqual(posts[0]!.body);
  });
}

for (const role of ACT_ROLES) {
  test(`T18 DR10 the ${role} sees New try and Return on a first failure, Return only after the last`, async ({
    page,
  }) => {
    await fakeApi(page, { me: me(role), parcels });
    await page.goto(TAB);
    await expect(rowOf(page, "FG-7K4M-2QXP-01").locator("button")).toHaveCount(3);
    await expect(rowOf(page, "FG-7K4M-2QXP-02").locator("button")).toHaveCount(1);
  });
}
for (const role of VIEW_ONLY) {
  test(`T18 DR09 DR10 the ${role} sees the failed deliveries and no action`, async ({ page }) => {
    await fakeApi(page, { me: me(role), parcels });
    await page.goto(TAB);
    const row = rowOf(page, "FG-7K4M-2QXP-01");
    await expect(row).toContainText("Destinataire absent");
    await expect(row.getByRole("button", { name: /Nouvel essai|Retour/ })).toHaveCount(0);
    await expect(row.getByRole("button", { name: /photo/ })).toHaveCount(1);
  });
}
for (const role of NO_ACCESS) {
  test(`T18 DR09 the ${role} gets no access to the failed deliveries, and no parcel is requested`, async ({
    page,
  }) => {
    const api = await fakeApi(page, { me: me(role), parcels });
    await page.goto(TAB);
    await expect(page.getByText("FG-7K4M-2QXP-01")).toHaveCount(0);
    expect(api.calls.filter((c) => c.path === "/v1/parcels")).toEqual([]);
  });
}

test("T18 DR09 the failed deliveries: empty, error with a retry", async ({ page }) => {
  let n = 0;
  await fakeApi(page, {
    me: me("agent"),
    parcels: () =>
      n++ === 0
        ? apiError(500, "INTERNAL_ERROR")
        : { status: 200, body: { items: [], next_cursor: null } },
  });
  await page.goto(TAB);
  await expect(page.getByText("Impossible de charger les remises ratées.")).toBeVisible();
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByText("Aucune remise ratée à traiter.")).toBeVisible();
});

// T43 R505 BOR5 DR09 DR10: the travel fees to decide, above the failed pickups.
const FEE_A = pendingFee();
const FEE_B = pendingFee({
  id: "9c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e02",
  order_id: ID_C,
  tracking_number: "FG-D7WS-3KCN",
  order_status: "canceled",
  sender_name: null,
  driver_name: null,
  failure: {
    reason_code: "phoneUnreachable",
    reason_note: null,
    at: "2026-12-13T14:05:00Z",
    photo_id: null,
  },
});
const fees = { status: 200, body: { items: [FEE_A, FEE_B], next_cursor: null } };
const decided = (fee: "charged" | "waived") => ({
  status: 200,
  body: { id: FEE_A.id, order_id: ID_B, fee, fee_millimes: fee === "charged" ? 5000 : 0 },
});
const card = (page: Page) => page.getByRole("region", { name: /Frais de déplacement à décider/ });
const feeRow = (page: Page, code: string) =>
  card(page).getByRole("row", { name: new RegExp(code) });
const decide = async (page: Page, choice: RegExp) => {
  await card(page)
    .getByRole("button", { name: "Décider des frais de la commande FG-7K4M-2QXP" })
    .click();
  await dialog(page).getByRole("radio", { name: choice }).check();
  await dialog(page).getByRole("button", { name: "Enregistrer la décision" }).click();
};

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`T43 R505 the travel fees card and its dialog in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await fakeApi(page, { me: me("agent"), orders: queue, failedPickups: fees });
      await page.goto(`/${locale.code}/incidents`);
      await expect(page.getByText("FG-D7WS-3KCN").first()).toBeVisible();
      const region = page.locator("section[aria-labelledby=fees-title]");
      await expect(region.locator("tbody tr")).toHaveCount(2);
      await expect(page.locator("main table")).toHaveCount(2);
      await checkPage(page, locale);
      // The first row's buttons: the photo, then the decision.
      await region.locator("tbody tr").first().getByRole("button").nth(1).click();
      await expect(dialog(page).getByRole("radio")).toHaveCount(2);
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("T43 R505 DR09 the card asks for the pending fees and shows each failed pickup", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("agent"), orders: queue, failedPickups: fees });
  await page.goto("/fr/incidents");
  const row = feeRow(page, "FG-7K4M-2QXP");
  await expect(row).toContainText("Yasmine B.");
  await expect(row).toContainText("Client absent");
  await expect(row).toContainText("Boutique fermée à l'heure prévue");
  await expect(row).toContainText("14 déc");
  await expect(row).toContainText("10 h 30");
  await expect(row).toContainText("Livreur : Sami T.");
  await expect(row).toContainText("5,000");
  await expect(
    row.getByRole("link", { name: "Voir la commande FG-7K4M-2QXP des frais de déplacement" }),
  ).toHaveAttribute("href", `/fr/commandes/${ID_B}`);
  await expect(feeRow(page, "FG-D7WS-3KCN")).toContainText("Annulée");
  await expect(feeRow(page, "FG-D7WS-3KCN")).toContainText("Aucune photo");
  await row
    .getByRole("button", { name: "Voir la photo de la collecte de la commande FG-7K4M-2QXP" })
    .click();
  await expect(
    dialog(page).getByRole("img", {
      name: "Photo de la collecte ratée de la commande FG-7K4M-2QXP",
    }),
  ).toHaveAttribute("src", `/v1/photos/${FEE_A.failure.photo_id}`);
  expect(api.calls.find((c) => c.path === "/v1/failed-pickups")?.search).toBe("?fee=pending");
});

for (const [choice, decision, fee, notice] of [
  [/Facturer les frais/, "charge", "charged", "Frais de déplacement facturés."],
  [/Ne rien facturer/, "waive", "waived", "Aucuns frais : décision enregistrée."],
] as const) {
  test(`T43 R505 DR10 ${decision}: nothing preselected, one POST, both lists read again`, async ({
    page,
  }) => {
    let done = false;
    let orderReads = 0;
    const api = await fakeApi(page, {
      me: me("agent"),
      orders: () => {
        orderReads++;
        return queue;
      },
      failedPickups: () => ({
        status: 200,
        body: { items: done ? [FEE_B] : [FEE_A, FEE_B], next_cursor: null },
      }),
      pickupFee: () => {
        done = true;
        return decided(fee);
      },
    });
    await page.goto("/fr/incidents");
    await card(page)
      .getByRole("button", { name: "Décider des frais de la commande FG-7K4M-2QXP" })
      .click();
    await expect(dialog(page).getByRole("radio", { checked: true })).toHaveCount(0);
    await expect(dialog(page)).toContainText("La décision est définitive.");
    await expect(dialog(page)).toContainText("5,000");
    const submit = dialog(page).getByRole("button", { name: "Enregistrer la décision" });
    await expect(submit).toBeDisabled();
    await dialog(page).getByRole("radio", { name: choice }).check();
    await submit.click();
    const status = page.getByRole("status").filter({ hasText: notice });
    await expect(status).toBeVisible();
    await expect(status.locator("xpath=..")).toBeFocused();
    await expect(feeRow(page, "FG-7K4M-2QXP")).toHaveCount(0);
    await expect.poll(() => orderReads).toBe(2);
    const posts = api.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      path: `/v1/failed-pickups/${FEE_A.id}/fee`,
      body: { decision },
    });
    expect(posts[0]!.headers["idempotency-key"]).toBeUndefined();
  });
}

for (const [reason, text] of [
  ["alreadyDecided", "Une autre décision est déjà enregistrée."],
  ["notBillable", "La commande est terminée sans ces frais"],
] as const) {
  test(`T43 R505 409 ${reason} is said as text and the list is read again`, async ({ page }) => {
    let reads = 0;
    await fakeApi(page, {
      me: me("agent"),
      failedPickups: () => {
        reads++;
        return fees;
      },
      pickupFee: refusal(409, "STATE_CONFLICT", "decision", reason),
    });
    await page.goto("/fr/incidents");
    await decide(page, /Facturer les frais/);
    await expect(dialog(page)).toBeHidden();
    await expect(page.getByRole("status").filter({ hasText: text })).toBeVisible();
    await expect.poll(() => reads).toBe(2);
  });
}

for (const [name, reply] of [
  ["a 500", apiError(500, "INTERNAL_ERROR")],
  ["a cut connection", "abort"],
  ["a 409 request busy (#139)", BUSY_409],
] as const) {
  test(`T43 R505 ${name} keeps the decision step, and the retry sends the same body`, async ({
    page,
  }) => {
    let answers = 0;
    const api = await fakeApi(page, {
      me: me("agent"),
      failedPickups: fees,
      pickupFee: () => (answers++ === 0 ? reply : decided("charged")),
    });
    await page.goto("/fr/incidents");
    await decide(page, /Facturer les frais/);
    await expect(dialog(page)).toContainText("ne répond pas");
    await dialog(page).getByRole("button", { name: "Enregistrer la décision" }).click();
    await expect(page.getByRole("status").filter({ hasText: "facturés" })).toBeVisible();
    const posts = api.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[1]!.body).toEqual(posts[0]!.body);
  });
}

test("T43 R505 403, 404 and 400 on the decision are said as text", async ({ page }) => {
  const replies = [
    [apiError(403, "ACCESS_DENIED"), "pas le droit"],
    [apiError(404, "NOT_FOUND"), "n'existe plus"],
    [apiError(400, "VALIDATION_FAILED"), "refusée par le serveur"],
  ] as const;
  let n = 0;
  await fakeApi(page, {
    me: me("agent"),
    failedPickups: fees,
    pickupFee: () => replies[n++]![0],
  });
  await page.goto("/fr/incidents");
  for (const [, text] of replies) {
    await decide(page, /Ne rien facturer/);
    await expect(page.getByRole("status").filter({ hasText: text })).toBeVisible();
  }
});

test("T43 R505 a 401 on the decision sends the person to sign-in", async ({ page }) => {
  const api = await fakeApi(page, {
    me: me("agent"),
    failedPickups: fees,
    pickupFee: () => {
      api.me = null;
      return apiError(401, "AUTH_REQUIRED");
    },
  });
  await page.goto("/fr/incidents");
  await decide(page, /Facturer les frais/);
  await expect(page).toHaveURL(/\/fr\/connexion/);
});

for (const role of ACT_ROLES) {
  test(`T43 DR10 the ${role} can decide a travel fee`, async ({ page }) => {
    await fakeApi(page, { me: me(role), failedPickups: fees });
    await page.goto("/fr/incidents");
    await expect(card(page).getByRole("button", { name: /Décider des frais/ })).toHaveCount(2);
  });
}
for (const role of VIEW_ONLY) {
  test(`T43 DR09 DR10 the ${role} sees the travel fees and no action`, async ({ page }) => {
    await fakeApi(page, { me: me(role), failedPickups: fees });
    await page.goto("/fr/incidents");
    await expect(feeRow(page, "FG-7K4M-2QXP")).toBeVisible();
    await expect(card(page).getByRole("button", { name: /Décider/ })).toHaveCount(0);
  });
}

test("T43 R505 the card: unavailable with a retry, then empty", async ({ page }) => {
  let n = 0;
  await fakeApi(page, {
    me: me("agent"),
    failedPickups: () =>
      n++ === 0
        ? apiError(500, "INTERNAL_ERROR")
        : { status: 200, body: { items: [], next_cursor: null } },
  });
  await page.goto("/fr/incidents");
  await expect(card(page)).toContainText("Impossible de charger les frais à décider.");
  await card(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(card(page)).toContainText("Aucuns frais de déplacement à décider.");
});

test("T43 R505 the travel fees are paged by cursor", async ({ page }) => {
  const api = await fakeApi(page, {
    me: me("agent"),
    failedPickups: (query) => ({
      status: 200,
      body: query.get("cursor")
        ? { items: [FEE_B], next_cursor: null }
        : { items: [FEE_A], next_cursor: "c2" },
    }),
  });
  await page.goto("/fr/incidents");
  await expect(feeRow(page, "FG-7K4M-2QXP")).toBeVisible();
  await card(page).getByRole("button", { name: "Suivant" }).click();
  await expect(feeRow(page, "FG-D7WS-3KCN")).toBeVisible();
  await card(page).getByRole("button", { name: "Précédent" }).click();
  await expect(feeRow(page, "FG-7K4M-2QXP")).toBeVisible();
  expect(api.calls.some((c) => c.search === "?fee=pending&cursor=c2")).toBe(true);
});

for (const [option, travel] of [
  ["mayHaveFee", 10000],
  ["free", 5000],
] as const) {
  test(`T43 R505 DR06 the cancel dialog (${option}) shows the travel fees left to pay`, async ({
    page,
  }) => {
    const items = [
      failedPickup(ID_B, "FG-7K4M-2QXP", {
        cancel_option: { option, fee_millimes: null, travel_fees_millimes: travel },
      }),
    ];
    await fakeApi(page, {
      me: me("agent"),
      orders: { status: 200, body: { items, next_cursor: null } },
    });
    await page.goto("/fr/incidents");
    await page.getByRole("button", { name: "Annuler la commande FG-7K4M-2QXP" }).click();
    await expect(dialog(page)).toContainText(
      new RegExp(`Frais de déplacement pouvant rester à payer[^]*${travel / 1000},000`),
    );
    if (option === "mayHaveFee") {
      await expect(dialog(page)).toContainText("Les frais de déplacement en attente sont aussi");
      await expect(dialog(page)).toContainText("se prend dans Incidents");
    }
  });
}
