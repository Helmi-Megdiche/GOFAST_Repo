import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import {
  CASH_DRIVERS,
  CHOICES,
  DRIVERS,
  D_CALL,
  D_LEAVE,
  DRV_CALL,
  DRV_LOST,
  DRV_OK,
  HELD_DRIVERS,
  ITEM_HELD,
  ITEM_1,
  ITEM_2,
  ITEM_AGAIN,
  ITEM_AGAIN_FREE,
  ORD_1,
  ORD_2,
  OVER_CASH,
  D_OVER,
  PAUSE,
  Z_BARDO,
  Z_MARSA,
  assignment,
  conflict,
  queue,
  refused,
} from "./dispatch-fixtures";
import { onToday } from "./today";

// 26c-4 BO-06 BO-07 DR07 DR08 (A06): the queue, the drivers of one order and the two ways to assign, against a faked /v1 typed on the contract.

const DR07_ROLES = ["operations", "agent", "logistics", "admin"] as const;
const DR08_ROLES = ["operations", "logistics", "admin"] as const;
const OTHER_ROLES = ["management", "customer_service", "accountant", "cashier"] as const;
const fr = messages.fr.backoffice.dispatch;

const queueReply = { status: 200, body: queue() };
const driversReply = { status: 200, body: DRIVERS };
const setup = (page: Page, over: Parameters<typeof fakeApi>[1] = {}) =>
  fakeApi(page, { me: me("logistics"), queue: queueReply, drivers: driversReply, ...over });
const open = async (page: Page, path = `/fr/dispatch?order=${ORD_1}`) => {
  await page.goto(path);
  await expect(page.locator("main h1")).toHaveText("Dispatch");
};
const card = (page: Page, name: string) =>
  page
    .getByRole("listitem")
    .filter({ has: page.getByText(name, { exact: true }) })
    .first();
const notice = (page: Page) => page.locator('main [aria-live="polite"]');
/** The confirm step of an offer: a busy or lost answer is said in it, not in the notice. */
const step = (page: Page) => page.getByRole("region", { name: "Confirmer l'offre" });
const posts = (api: Awaited<ReturnType<typeof fakeApi>>) =>
  api.calls.filter((c) => c.method === "POST" && c.path === "/v1/dispatch/assignments");
const gets = (api: Awaited<ReturnType<typeof fakeApi>>, path: string) =>
  api.calls.filter((c) => c.method === "GET" && c.path === path);

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO-06 DR07 A06 in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await setup(page);
      await page.goto(`/${locale.code}/dispatch?order=${ORD_1}`);
      await expect(page.getByText("FG-3WNA-9TZD").first()).toBeVisible();
      await expect(page.getByText("Sami T.")).toBeVisible();
      await checkPage(page, locale);
      // The confirm step too.
      await page
        .getByRole("button", { name: /Sami T\./ })
        .first()
        .click();
      await expect(
        page.getByRole("region", {
          name: messages[locale.code].backoffice.dispatch.confirm.titleOffer,
        }),
      ).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

for (const role of DR07_ROLES) {
  test(`DR07 the ${role} opens the dispatch queue`, async ({ page }) => {
    await setup(page, { me: me(role) });
    await open(page, "/fr/dispatch");
    await expect(page.getByText("FG-7K4M-2QXP")).toBeVisible();
  });
}

for (const role of OTHER_ROLES) {
  test(`DR07 the ${role} gets no access, and nothing is requested`, async ({ page }) => {
    const api = await setup(page, { me: me(role) });
    await page.goto("/fr/dispatch");
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    expect(api.calls.filter((c) => c.path.startsWith("/v1/dispatch"))).toEqual([]);
  });
}

test("DR07 DR08 the Agt sees the queue only: no drivers, no assign button, no phone", async ({
  page,
}) => {
  const api = await setup(page, { me: me("agent") });
  await open(page, `/fr/dispatch?order=${ORD_1}`);
  await expect(page.getByText("FG-7K4M-2QXP")).toBeVisible();
  await expect(page.getByText(fr.drivers.agentNote)).toBeVisible();
  await expect(page.getByRole("button", { name: /Voir les livreurs/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Proposer|téléphone/ })).toHaveCount(0);
  expect(gets(api, "/v1/dispatch/drivers")).toEqual([]);
  expect(posts(api)).toEqual([]);
  expect(await page.content()).not.toContain("21620111222");
});

for (const role of DR08_ROLES) {
  test(`DR08 the ${role} can choose an order and sees its drivers`, async ({ page }) => {
    const api = await setup(page, { me: me(role) });
    await open(page, "/fr/dispatch");
    await page.getByRole("button", { name: "Voir les livreurs, commande FG-3WNA-9TZD" }).click();
    await expect(page.getByText("Sami T.")).toBeVisible();
    expect(gets(api, "/v1/dispatch/drivers").at(-1)?.search).toBe(
      "?order_id=6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1002",
    );
    await expect(page).toHaveURL(/order=6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1002/);
  });
}

test("BO-06 the queue shows each order's facts, the counts and the refusal alert", async ({
  page,
}) => {
  await setup(page);
  await open(page, "/fr/dispatch");
  await expect(page.getByText("En attente : 2 · En course : 14 · Disponibles : 5")).toBeVisible();
  const row = page.getByRole("row", { name: /FG-7K4M-2QXP/ });
  await expect(row).toContainText("Express");
  await expect(row).toContainText("Volumineux");
  await expect(row).toContainText("Fragile");
  await expect(row).toContainText("2 colis");
  await expect(row).toContainText(/48[,\s]500/);
  await expect(row).toContainText("Lac 2 → Bardo");
  await expect(row).toContainText("3 refus");
  await expect(row).toContainText("Seuil de refus atteint");
  const other = page.getByRole("row", { name: /FG-3WNA-9TZD/ });
  await expect(other).not.toContainText("Seuil de refus atteint");
  await expect(other).toContainText("Standard");
});

test("BO-06 a null alert threshold flags nothing", async ({ page }) => {
  await setup(page, {
    queue: { status: 200, body: queue([ITEM_1, ITEM_2], { refusals_alert_after: null }) },
  });
  await open(page, "/fr/dispatch");
  await expect(page.getByText("Seuil de refus atteint")).toHaveCount(0);
});

test("BO-06 the service and zone filters are in the address and in the query", async ({ page }) => {
  const api = await setup(page);
  await open(page, "/fr/dispatch");
  await page.getByLabel("Offre", { exact: true }).selectOption("express");
  await expect(page).toHaveURL(/service=express/);
  await expect.poll(() => gets(api, "/v1/dispatch/queue").at(-1)?.search).toBe("?service=express");
  await page.getByLabel("Zone à couvrir").selectOption(Z_BARDO);
  await expect
    .poll(() => gets(api, "/v1/dispatch/queue").at(-1)?.search)
    .toBe(`?zone=${Z_BARDO}&service=express`);
});

test("BO-06 R302 R501 the zone filter is the zone to cover: the recipient's one for a delivery", async ({
  page,
}) => {
  await setup(page, { queue: { status: 200, body: queue([ITEM_1, ITEM_AGAIN]) } });
  await open(page, "/fr/dispatch");
  const filter = page.getByLabel("Zone à couvrir");
  // the recipient's zone (La Marsa), never the zone the delivery leaves from (Bardo)
  await expect(filter.getByRole("option")).toHaveText([/./, "Lac 2", "La Marsa"]);
});

test("BO-06 the queue pages by cursor", async ({ page }) => {
  const api = await setup(page, {
    queue: (q) =>
      q.get("cursor") === "c1"
        ? { status: 200, body: queue([ITEM_2]) }
        : { status: 200, body: queue([ITEM_1], { next_cursor: "c1" }) },
  });
  await open(page, "/fr/dispatch");
  await page.getByRole("button", { name: "Suivant" }).click();
  await expect(page.getByText("FG-3WNA-9TZD")).toBeVisible();
  expect(gets(api, "/v1/dispatch/queue").at(-1)?.search).toBe("?cursor=c1");
});

test("BO-06 R302 each driver shows the vehicle, last seen and last position; the dispatcher decides by hand", async ({
  page,
}) => {
  await setup(page);
  await open(page);
  const sami = card(page, "Sami T.");
  await expect(sami).toContainText("Véhicule : Moto");
  await expect(sami).toContainText("Dernière activité");
  await expect(sami).toContainText("Dernière position");
  // 07:55 UTC is 08:55 in Africa/Tunis (UTC+1 in December), 07:54 UTC is 08:54.
  await expect(sami).toContainText(/Dernière activité\s*:\s.*0?8\sh\s55/);
  await expect(sami).toContainText(/Dernière position\s*:\s.*0?8\sh\s54/);
  await expect(sami).not.toContainText(/\b0?7\sh\s5[45]/);
  await expect(sami).toContainText(fr.drivers.vehicleNote);
  await expect(card(page, "Nizar B.")).toContainText("Véhicule non renseigné");
  await expect(card(page, "Nizar B.")).toContainText("Aucune position");
  await expect(card(page, "Ali R.")).toContainText("Hors service");
  await expect(card(page, "Ali R.")).toContainText("Assurance à renouveler");
  await expect(card(page, "Mehdi K.")).toContainText("Véhicule : Scooter");
});

test("R305 callOnly and positionLost show Call and the phone assignment, no offer; a refused driver shows none", async ({
  page,
}) => {
  await setup(page);
  await open(page);
  for (const [name, phone] of [
    ["Mehdi K.", "+21650333444"],
    ["Nizar B.", "+21698555666"],
  ]) {
    const c = card(page, name!);
    await expect(c.getByRole("link", { name: `Appeler ${name}` })).toHaveAttribute(
      "href",
      `tel:${phone}`,
    );
    await expect(c.getByRole("button", { name: /Proposer/ })).toHaveCount(0);
    await expect(c.getByRole("button", { name: /par téléphone/ })).toBeVisible();
  }
  await expect(card(page, "Mehdi K.")).toContainText("Appel seulement");
  await expect(card(page, "Nizar B.")).toContainText("Position perdue (iPhone)");
  const off = card(page, "Ali R.");
  await expect(off.getByRole("button")).toHaveCount(0);
  await expect(off.getByRole("link")).toHaveCount(0);
  const ok = card(page, "Sami T.");
  await expect(ok.getByRole("button", { name: /Proposer/ })).toBeVisible();
  await expect(ok.getByRole("link")).toHaveCount(0);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`T12 R503 #437 A06 a delivery to make again, in ${locale.code} at ${viewport.width}px: badge, recipient's window, assignment`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const t = messages[locale.code].backoffice.dispatch;
      const api = await setup(page, {
        queue: { status: 200, body: queue([ITEM_AGAIN, ITEM_AGAIN_FREE, ITEM_1]) },
        assign: { status: 201, body: assignment(DRV_OK, "phone", "delivery", ITEM_AGAIN.order_id) },
      });
      await page.goto(`/${locale.code}/dispatch`);
      const row = (code: string) => page.getByRole("row").filter({ hasText: code });
      const withWindow = row(ITEM_AGAIN.tracking_number);
      await expect(withWindow).toContainText(t.queue.deliveryAgain);
      // 13:00 to 15:00 UTC is 14 h to 16 h in Tunis; the pickup window (09 h) of the order is not shown.
      await expect(withWindow).toContainText(/14(\sh\s|:)00.*16(\sh\s|:)00/);
      await expect(withWindow).not.toContainText(/0?9(\sh\s|:)00/);
      await expect(row(ITEM_AGAIN_FREE.tracking_number)).toContainText(t.queue.noSlot);
      await expect(row(ITEM_1.tracking_number)).not.toContainText(t.queue.deliveryAgain);
      await expect(row(ITEM_1.tracking_number)).toContainText(/0?9(\sh\s|:)00/);
      // The zone of a delivery, the one the filter is on, is the recipient's.
      await expect(page.locator(`option[value="${Z_MARSA}"]`)).toHaveText("La Marsa");
      await checkPage(page, locale);

      await withWindow.getByRole("button").click();
      await page
        .getByRole("button", { name: t.drivers.phoneAria.replace("{name}", "Sami T.") })
        .click();
      const panel = page.getByRole("region", { name: t.confirm.titlePhone });
      // The sentence of the delivery, from the text before the name and the code to its end.
      await expect(panel).toContainText(t.confirm.textPhoneDelivery.split("</code>")[1]!.trim());
      await checkPage(page, locale);
      await panel.getByRole("button", { name: t.confirm.confirm, exact: true }).click();
      await expect(notice(page)).toContainText(
        t.result.assignedDelivery.replace("{name}", "Sami T."),
      );
      expect(posts(api)[0]?.body).toEqual({
        order_id: ITEM_AGAIN.order_id,
        driver_id: DRV_OK,
        via: "phone",
      });
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("R501 R503 #437 the offer of a delivery and its refusal speak of the delivery", async ({
  page,
}) => {
  await setup(page, {
    queue: { status: 200, body: queue([ITEM_AGAIN]) },
    assign: refused("zoneNotCovered"),
  });
  await open(page, `/fr/dispatch?order=${ITEM_AGAIN.order_id}`);
  await page.getByRole("button", { name: "Proposer à Sami T." }).click();
  await expect(page.getByRole("region", { name: "Confirmer l'offre" })).toContainText(
    "Proposer la livraison de la commande",
  );
  await page.getByRole("button", { name: "Confirmer" }).click();
  await expect(notice(page)).toContainText(fr.refusals.zoneNotCoveredDelivery);
});

test("BO-06 DR08 offer through the app: a confirm step first, then POST via app, the notice has the focus, the queue is read again", async ({
  page,
}) => {
  const api = await setup(page, { assign: { status: 201, body: assignment(DRV_OK, "app") } });
  await open(page);
  await page.getByRole("button", { name: "Proposer à Sami T." }).click();
  const panel = page.getByRole("region", { name: "Confirmer l'offre" });
  await expect(panel).toContainText("FG-7K4M-2QXP");
  // Cancel first: nothing is sent.
  await panel.getByRole("button", { name: "Annuler" }).click();
  await expect(panel).toHaveCount(0);
  expect(posts(api)).toEqual([]);
  await page.getByRole("button", { name: "Proposer à Sami T." }).click();
  const queueReads = gets(api, "/v1/dispatch/queue").length;
  await page
    .getByRole("region", { name: "Confirmer l'offre" })
    .getByRole("button", { name: "Confirmer" })
    .click();
  await expect(notice(page)).toContainText("Offre envoyée à Sami T.");
  await expect(notice(page)).toBeFocused();
  expect(posts(api)).toHaveLength(1);
  expect(posts(api)[0]?.body).toEqual({ order_id: ORD_1, driver_id: DRV_OK, via: "app" });
  expect(posts(api)[0]?.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
  await expect.poll(() => gets(api, "/v1/dispatch/queue").length).toBeGreaterThan(queueReads);
});

test("BO-07 DR08 assigned by phone: the reason is optional and sent with via phone", async ({
  page,
}) => {
  const api = await setup(page, { assign: { status: 201, body: assignment(DRV_CALL, "phone") } });
  await open(page);
  await page.getByRole("button", { name: "Affecté par téléphone : Mehdi K." }).click();
  const panel = page.getByRole("region", { name: "Confirmer l'affectation par téléphone" });
  await panel.getByLabel("Motif (facultatif)").fill("Pas de réseau, il a accepté au téléphone");
  await panel.getByRole("button", { name: "Confirmer" }).click();
  await expect(notice(page)).toContainText("Commande affectée à Mehdi K. par téléphone.");
  expect(posts(api)[0]?.body).toEqual({
    order_id: ORD_1,
    driver_id: DRV_CALL,
    via: "phone",
    reason: "Pas de réseau, il a accepté au téléphone",
  });
});

test("BO-07 a phone assignment without a reason sends no reason", async ({ page }) => {
  const api = await setup(page, { assign: { status: 201, body: assignment(DRV_LOST, "phone") } });
  await open(page);
  await page.getByRole("button", { name: "Affecté par téléphone : Nizar B." }).click();
  await page
    .getByRole("region", { name: "Confirmer l'affectation par téléphone" })
    .getByRole("button", { name: "Confirmer" })
    .click();
  await expect(notice(page)).toContainText("affectée");
  expect(posts(api)[0]?.body).toEqual({ order_id: ORD_1, driver_id: DRV_LOST, via: "phone" });
});

test("BO-06 R302 a driver with no vehicle in service reads one badge, and no paper to renew", async ({
  page,
}) => {
  const onFoot = {
    ...DRIVERS.items[0]!,
    vehicle_kind: null,
    eligible: false,
    reasons: ["onDuty", "free", "noVehicle"],
  };
  await setup(page, { drivers: { status: 200, body: { items: [onFoot] } } });
  await open(page);
  const sami = card(page, "Sami T.");
  await expect(sami).toContainText("Sans véhicule");
  await expect(sami).not.toContainText("à renouveler");
});

const REFUSALS = [
  ["R301 notAssignable (409)", conflict("order_id", "notAssignable"), fr.refusals.notAssignable],
  ["alreadyAssigned (409)", conflict("order_id", "alreadyAssigned"), fr.refusals.alreadyAssigned],
  ["notADriver (422)", refused("notADriver"), fr.refusals.notADriver],
  ["R302 offDuty (422)", refused("offDuty"), fr.refusals.offDuty],
  ["R302 notAvailable (422)", refused("notAvailable"), fr.refusals.notAvailable],
  ["R302 zoneNotCovered (422)", refused("zoneNotCovered"), fr.refusals.zoneNotCovered],
  ["R302 noVehicle (422)", refused("noVehicle"), fr.refusals.noVehicle],
  ["R302 insuranceExpired (422)", refused("insuranceExpired"), fr.refusals.insuranceExpired],
  ["R302 inspectionExpired (422)", refused("inspectionExpired"), fr.refusals.inspectionExpired],
  ["R305 positionLost (422)", refused("positionLost"), fr.refusals.positionLost],
  ["R305 callOnly (422)", refused("callOnly"), fr.refusals.callOnly],
  ["R304 cashCeiling (422)", refused("cashCeiling"), fr.refusals.cashCeiling],
  ["R304 cashNotRemitted (422)", refused("cashNotRemitted"), fr.refusals.cashNotRemitted],
  ["an unknown reason (422)", refused("somethingNew"), fr.refusals.unknown],
] as const;

for (const [label, reply, text] of REFUSALS) {
  test(`DR08 refusal ${label}: the sentence of the catalog, then the queue and the drivers are read again`, async ({
    page,
  }) => {
    const api = await setup(page, { assign: reply });
    await open(page);
    await page.getByRole("button", { name: "Proposer à Sami T." }).click();
    const queueReads = gets(api, "/v1/dispatch/queue").length;
    const driverReads = gets(api, "/v1/dispatch/drivers").length;
    await page.getByRole("button", { name: "Confirmer" }).click();
    await expect(notice(page)).toContainText(text);
    await expect(notice(page)).not.toContainText("SERVER TEXT");
    await expect(notice(page)).toBeFocused();
    await expect(page.getByRole("region", { name: "Confirmer l'offre" })).toHaveCount(0);
    await expect.poll(() => gets(api, "/v1/dispatch/queue").length).toBeGreaterThan(queueReads);
    await expect.poll(() => gets(api, "/v1/dispatch/drivers").length).toBeGreaterThan(driverReads);
  });
}

test("DR08 409 busy: the same request goes again with the same key and the same body", async ({
  page,
}) => {
  const api = await setup(page, {
    assign: (n) =>
      n === 0 ? conflict("request", "busy") : { status: 201, body: assignment(DRV_CALL, "phone") },
  });
  await open(page);
  await page.getByRole("button", { name: "Affecté par téléphone : Mehdi K." }).click();
  const panel = page.getByRole("region", { name: "Confirmer l'affectation par téléphone" });
  await panel.getByLabel("Motif (facultatif)").fill("Appel à 9 h");
  const queueReads = gets(api, "/v1/dispatch/queue").length;
  const driverReads = gets(api, "/v1/dispatch/drivers").length;
  await panel.getByRole("button", { name: "Confirmer" }).click();
  await expect(panel).toContainText(fr.refusals.busy);
  // The step stays, the reason cannot change, the order is not read again as if it were refused.
  await expect(panel.getByLabel("Motif (facultatif)")).toBeDisabled();
  expect(gets(api, "/v1/dispatch/queue")).toHaveLength(queueReads);
  expect(gets(api, "/v1/dispatch/drivers")).toHaveLength(driverReads);
  // The focus stays in the card, so Escape still works there.
  await expect(panel.getByRole("button", { name: "Renvoyer la même demande" })).toBeFocused();
  await panel.getByRole("button", { name: "Renvoyer la même demande" }).click();
  await expect(notice(page)).toContainText("Commande affectée à Mehdi K. par téléphone.");
  const sent = posts(api);
  expect(sent).toHaveLength(2);
  expect(sent[1]?.body).toEqual(sent[0]?.body);
  expect(sent[1]?.headers["idempotency-key"]).toBe(sent[0]?.headers["idempotency-key"]);
  expect(sent[0]?.headers["idempotency-key"]).toBeDefined();
});

test("DR08 a lost answer keeps the key: the retry is the same request", async ({ page }) => {
  const api = await setup(page, {
    assign: (n) => (n === 0 ? "abort" : { status: 201, body: assignment(DRV_OK, "app") }),
  });
  await open(page);
  await page.getByRole("button", { name: "Proposer à Sami T." }).click();
  await page.getByRole("button", { name: "Confirmer" }).click();
  await expect(step(page)).toContainText(fr.refusals.unavailable);
  await page.getByRole("button", { name: "Renvoyer la même demande" }).click();
  await expect(notice(page)).toContainText("Offre envoyée à Sami T.");
  const sent = posts(api);
  expect(sent[1]?.headers["idempotency-key"]).toBe(sent[0]?.headers["idempotency-key"]);
  expect(sent[1]?.body).toEqual(sent[0]?.body);
});

test("RV-39 DR08 a lost answer then a 403 keeps the key: the next try sends the same key and body", async ({
  page,
}) => {
  const api = await setup(page, {
    assign: (n) =>
      n === 0
        ? "abort"
        : n === 1
          ? { status: 403, body: { error: { code: "ACCESS_DENIED", fields: [] } } }
          : { status: 201, body: assignment(DRV_OK, "app") },
  });
  await open(page);
  await page.getByRole("button", { name: "Proposer à Sami T." }).click();
  await page.getByRole("button", { name: "Confirmer" }).click();
  await expect(step(page)).toContainText(fr.refusals.unavailable);
  await page.getByRole("button", { name: "Renvoyer la même demande" }).click();
  await expect(notice(page)).toContainText(fr.refusals.forbidden);
  await expect.poll(() => posts(api).length).toBe(2);
  // The step closed, the key is kept: the same choice again is the same request.
  await page.getByRole("button", { name: "Proposer à Sami T." }).click();
  await page.getByRole("button", { name: "Renvoyer la même demande" }).click();
  await expect(notice(page)).toContainText("Offre envoyée à Sami T.");
  const sent = posts(api);
  expect(sent).toHaveLength(3);
  expect(new Set(sent.map((c) => c.headers["idempotency-key"] ?? null)).size).toBe(1);
  expect(sent[2]?.body).toEqual(sent[0]?.body);
});

test("DR08 a new choice after a final answer gets a new key", async ({ page }) => {
  const api = await setup(page, { assign: refused("offDuty") });
  await open(page);
  for (let i = 0; i < 2; i++) {
    await page.getByRole("button", { name: "Proposer à Sami T." }).click();
    await page.getByRole("button", { name: "Confirmer" }).click();
    await expect(notice(page)).toContainText(fr.refusals.offDuty);
    await expect.poll(() => posts(api).length).toBe(i + 1);
    await expect(page.getByRole("button", { name: "Proposer à Sami T." })).toBeEnabled();
  }
  expect(posts(api)[1]?.headers["idempotency-key"]).not.toBe(
    posts(api)[0]?.headers["idempotency-key"],
  );
});

test("DR08 Escape cancels the confirm step, but not while a request runs", async ({ page }) => {
  const api = await setup(page, { assign: { status: 201, body: assignment(DRV_OK, "app") } });
  await open(page);
  await page.getByRole("button", { name: "Proposer à Sami T." }).click();
  const panel = page.getByRole("region", { name: "Confirmer l'offre" });
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  // Hold the answer.
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/v1/dispatch/assignments", async (route) => {
    await gate;
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify(assignment(DRV_OK, "app")),
    });
  });
  await page.getByRole("button", { name: "Proposer à Sami T." }).click();
  await page
    .getByRole("region", { name: "Confirmer l'offre" })
    .getByRole("button", { name: "Confirmer" })
    .click();
  await expect(page.getByRole("button", { name: "Envoi…" })).toBeDisabled();
  await page.getByRole("region", { name: "Confirmer l'offre" }).press("Escape");
  await expect(page.getByRole("region", { name: "Confirmer l'offre" })).toBeVisible();
  release();
  await expect(notice(page)).toContainText("Offre envoyée");
  expect(api.unexpected).toEqual([]);
});

test("BO-06 A06 a refusal that arrives on another order names the order it is about", async ({
  page,
}) => {
  await setup(page);
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/v1/dispatch/assignments", async (route) => {
    await gate;
    const reply = refused("offDuty");
    await route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: JSON.stringify(reply.body),
    });
  });
  await open(page);
  await page.getByRole("button", { name: "Proposer à Sami T." }).click();
  await step(page).getByRole("button", { name: "Confirmer" }).click();
  await page.getByRole("button", { name: "Voir les livreurs, commande FG-3WNA-9TZD" }).click();
  await expect(page).toHaveURL(new RegExp(ORD_2));
  release();
  await expect(notice(page)).toContainText(fr.refusals.offDuty);
  await expect(notice(page)).toContainText("FG-7K4M-2QXP");
});

test("BO-06 A06 an order that is not on this page of the queue: what to do", async ({ page }) => {
  await setup(page);
  await open(page, "/fr/dispatch?order=6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b9999");
  await expect(
    page.getByText(
      "Cette commande n'est pas sur cette page de la file : passez à la page suivante, ou filtrez par zone et offre. Elle n'y est plus si elle n'attend plus de livreur.",
    ),
  ).toBeVisible();
});

test("BO-06 the drivers panel says when the order no longer waits (409) and when the read fails", async ({
  page,
}) => {
  await setup(page, { drivers: conflict("order_id", "notAssignable") });
  await open(page);
  await expect(page.getByText(fr.drivers.notAssignable)).toBeVisible();
});

for (const [label, reply] of [
  ["a 500", { status: 500, body: {} }],
  ["a cut", "abort"],
] as const) {
  test(`BO-06 the drivers panel offers a retry after ${label}, and the queue stays`, async ({
    page,
  }) => {
    let n = 0;
    await setup(page, { drivers: () => (n++ === 0 ? reply : driversReply) });
    await open(page);
    await expect(page.getByText(fr.drivers.error)).toBeVisible();
    await expect(page.getByText("FG-7K4M-2QXP").first()).toBeVisible();
    await page.getByRole("button", { name: "Réessayer" }).click();
    await expect(page.getByText("Sami T.")).toBeVisible();
  });
}

test("DR08 a 403 on the drivers shows a short line in the panel, not the no-access page", async ({
  page,
}) => {
  await setup(page, { drivers: { status: 403, body: { error: { code: "ACCESS_DENIED" } } } });
  await open(page);
  await expect(page.getByText(fr.drivers.forbidden)).toBeVisible();
  await expect(page.locator("main h1")).toHaveText("Dispatch");
  await expect(page.getByText("FG-7K4M-2QXP").first()).toBeVisible();
});

test("BO-06 an order that is not in this page of the queue shows no code-less title and offers nothing", async ({
  page,
}) => {
  // ORD_2 is not on this page of the queue.
  const api = await setup(page, { queue: { status: 200, body: queue([ITEM_1]) } });
  await open(page, `/fr/dispatch?order=${ORD_2}`);
  await expect(page.getByText(fr.drivers.orderNotInPage)).toBeVisible();
  await expect(page.getByRole("heading", { name: /Livreurs pour/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Proposer|téléphone/ })).toHaveCount(0);
  await expect(page.getByRole("region", { name: /Confirmer/ })).toHaveCount(0);
  const reads = gets(api, "/v1/dispatch/drivers").length;
  await page.getByRole("button", { name: fr.drivers.clearSelection }).click();
  await expect(page).not.toHaveURL(/order=/);
  await expect(page.getByText(fr.drivers.prompt)).toBeVisible();
  expect(gets(api, "/v1/dispatch/drivers")).toHaveLength(reads);
});

test("BO-06 a slot that ends on another day shows the date of its end", async ({ page }) => {
  const late = {
    ...ITEM_1,
    pickup_slot: { start_at: "2026-12-14T22:30:00Z", end_at: "2026-12-14T23:30:00Z" },
  };
  await setup(page, { queue: { status: 200, body: queue([late, ITEM_2]) } });
  await open(page, "/fr/dispatch");
  // 23:30 UTC is 00:30 on the 15th in Tunis; the start is 23:30 on the 14th.
  const row = page.getByRole("row", { name: /FG-7K4M-2QXP/ });
  await expect(row).toContainText(/15 déc/);
  const same = page.getByRole("row", { name: /FG-3WNA-9TZD/ });
  await expect(same).not.toContainText(/15 déc/);
});

test("BO-06 a failed queue read offers a retry", async ({ page }) => {
  let n = 0;
  await setup(page, { queue: () => (n++ === 0 ? { status: 500, body: {} } : queueReply) });
  await open(page, "/fr/dispatch");
  await expect(page.getByText(fr.error)).toBeVisible();
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByText("FG-7K4M-2QXP")).toBeVisible();
});

test("BO-06 Refresh reads the queue and the drivers again", async ({ page }) => {
  const api = await setup(page);
  await open(page);
  const q = gets(api, "/v1/dispatch/queue").length;
  const d = gets(api, "/v1/dispatch/drivers").length;
  await page.getByRole("button", { name: "Actualiser" }).click();
  await expect.poll(() => gets(api, "/v1/dispatch/queue").length).toBeGreaterThan(q);
  await expect.poll(() => gets(api, "/v1/dispatch/drivers").length).toBeGreaterThan(d);
});

test("BO-02 the map is our own drawing: no canvas, no iframe, no outside request", async ({
  page,
}) => {
  const hosts = new Set<string>();
  page.on("request", (r) => hosts.add(new URL(r.url()).hostname));
  await setup(page);
  await open(page);
  await expect(page.getByTestId("dispatch-map")).toBeVisible();
  await expect(page.locator("canvas, iframe")).toHaveCount(0);
  expect([...hosts].filter((h) => h && h !== "127.0.0.1")).toEqual([]);
});

// BOR6 #443: the offers nobody answered.
const offer = (over: Record<string, unknown> = {}) => ({
  mission_id: "8a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b6001",
  order_id: ORD_1,
  tracking_number: "FG-5QHD-8VNB",
  kind: "delivery",
  driver_name: "Sami T.",
  offered_at: "2026-12-14T07:00:00Z",
  expires_at: null,
  ...over,
});
const offersReply =
  (
    items: () => unknown[],
    act: () => { status: number; body?: unknown } = () => ({ status: 200, body: {} }),
  ) =>
  (call: { method: string; path: string }) =>
    call.path === "/v1/dispatch/offers"
      ? { status: 200, body: { items: items(), next_cursor: null } }
      : call.method === "DELETE" && call.path === "/v1/dispatch/assignments"
        ? act()
        : undefined;

test("DR07 DR08 #443 an unanswered offer is listed and taken back after a confirm", async ({
  page,
}) => {
  let items = [offer()];
  const api = await setup(page, {
    handlers: [
      offersReply(
        () => items,
        () => {
          items = [];
          return { status: 200, body: {} };
        },
      ),
    ],
  });
  await open(page, "/fr/dispatch");
  const card = page.getByRole("region", { name: fr.offers.title }).first();
  await expect(card).toContainText("FG-5QHD-8VNB");
  await expect(card).toContainText("Livraison");
  await expect(card).toContainText("Sami T.");
  await expect(card).toContainText("Sans limite");
  await card.getByRole("button", { name: "Retirer l'offre de la commande FG-5QHD-8VNB" }).click();
  await expect(
    page.getByRole("dialog").getByRole("button", { name: "Retirer l'offre" }),
  ).toHaveClass(/border-danger/);
  await page.getByRole("dialog").getByRole("button", { name: "Retirer l'offre" }).click();
  await expect(notice(page)).toContainText("Offre retirée.");
  await expect(page.getByRole("heading", { name: fr.offers.title })).toHaveCount(0);
  const sent = api.calls.filter((c) => c.method === "DELETE");
  expect(sent.map((c) => c.search)).toEqual([
    "?mission_id=8a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b6001&from=proposed",
  ]);
  expect(sent[0]!.headers["idempotency-key"]).toBeTruthy();
});

test("DR07 DR08 #443 the Agt sees the offers with no button; no offer, no card", async ({
  page,
}) => {
  await setup(page, {
    me: me("agent"),
    handlers: [offersReply(() => [offer({ kind: "pickup" })])],
  });
  await open(page, "/fr/dispatch");
  await expect(page.getByRole("heading", { name: fr.offers.title })).toBeVisible();
  await expect(page.getByRole("button", { name: /Retirer/ })).toHaveCount(0);
});

test("DR07 #443 with no offer the card is not shown", async ({ page }) => {
  await setup(page);
  await open(page, "/fr/dispatch");
  await expect(page.getByText("FG-7K4M-2QXP")).toBeVisible();
  await expect(page.getByRole("heading", { name: fr.offers.title })).toHaveCount(0);
});

for (const locale of LOCALES) {
  test(`DR08 #443 the offers card and its confirm step in ${locale.code} at 360px: axe`, async ({
    page,
  }) => {
    await page.setViewportSize(VIEWPORTS[1]);
    const api = await setup(page, { handlers: [offersReply(() => [offer()])] });
    await page.goto(`/${locale.code}/dispatch`);
    await expect(page.getByText("FG-5QHD-8VNB")).toBeVisible();
    await checkPage(page, locale);
    expect(api.unexpected).toEqual([]);
  });
}

// RA11 R304 D8: one mission approved over the cash ceiling by the logistics manager.
const cashReply = { status: 200, body: CASH_DRIVERS };
const amount = (text: string) => new RegExp(text.replace(",", "[,\\s]"));
const approvalPanel = (page: Page) => page.getByRole("region", { name: fr.confirm.titleApproval });
const approveOffer = (page: Page) =>
  page.getByRole("button", { name: "Approuver et proposer à Sami T." });

test("T14 R304 D8 A06 the card shows the driver's cash, the excess and who may approve it", async ({
  page,
}) => {
  await setup(page, { drivers: cashReply });
  await open(page);
  const sami = card(page, "Sami T.");
  const cash = sami.getByRole("group", { name: fr.drivers.cash.label });
  await expect(cash).toContainText(/Espèces en main\s*380[,\s]000/);
  await expect(cash).toContainText(/Cette mission\s*48[,\s]500/);
  await expect(cash).toContainText(/Avec cette mission\s*428[,\s]500/);
  await expect(cash).toContainText(/Plafond commerçants\s*400[,\s]000/);
  await expect(cash).toContainText(/Dépasse le plafond de\s*28[,\s]500/);
  await expect(approveOffer(page)).toBeVisible();
  await expect(sami.getByRole("button", { name: /Approuver, affecté par/ })).toBeVisible();
  // Only the phone reaches him: the call link and the phone approval, no offer.
  const mehdi = card(page, "Mehdi K.");
  await expect(mehdi.getByRole("link", { name: "Appeler Mehdi K." })).toBeVisible();
  await expect(mehdi.getByRole("button")).toHaveCount(1);
  await expect(mehdi.getByRole("button", { name: /Approuver, affecté par/ })).toBeVisible();
  const room = card(page, "Nizar B.");
  await expect(room).toContainText(amount("168,500"));
  await expect(room).not.toContainText("Dépasse le plafond");
});

test("T14 R304 D8 logistics approves: figures again, reason, request body and success notice", async ({
  page,
}) => {
  const api = await setup(page, {
    drivers: cashReply,
    assign: { status: 201, body: { ...assignment(DRV_OK, "app"), cash_approved: true } },
  });
  await open(page);
  await approveOffer(page).click();
  const panel = approvalPanel(page);
  await expect(panel).toContainText("Sami T.");
  await expect(panel).toContainText("FG-7K4M-2QXP");
  await expect(panel).toContainText(/Dépassement\s*28[,\s]500/);
  await expect(panel).toContainText(fr.confirm.approvalScope);
  await panel.getByRole("textbox", { name: fr.confirm.approvalReason }).fill("  Client régulier ");
  await panel.getByRole("button", { name: fr.confirm.approve, exact: true }).click();
  await expect(notice(page)).toContainText(
    "Mission approuvée au-dessus du plafond et proposée à Sami T.",
  );
  expect(posts(api)).toHaveLength(1);
  expect(posts(api)[0]?.body).toEqual({
    order_id: ORD_1,
    driver_id: DRV_OK,
    via: "app",
    cash_approval: { reason: "Client régulier", total_millimes: 428_500 },
  });
});

test("T14 R304 D8 a phone approval says so; a lost answer retries the same request, the reason locked", async ({
  page,
}) => {
  const api = await setup(page, {
    drivers: cashReply,
    assign: (n) =>
      n === 0
        ? "abort"
        : { status: 201, body: { ...assignment(DRV_CALL, "phone"), cash_approved: true } },
  });
  await open(page);
  await page.getByRole("button", { name: "Approuver, affecté par téléphone : Mehdi K." }).click();
  const panel = approvalPanel(page);
  const reason = panel.getByRole("textbox", { name: fr.confirm.approvalReason });
  await reason.fill("Vu avec le livreur");
  await panel.getByRole("button", { name: fr.confirm.approve, exact: true }).click();
  await expect(panel).toContainText(fr.refusals.unavailable);
  await expect(reason).toBeDisabled();
  await panel.getByRole("button", { name: fr.confirm.retry }).click();
  await expect(notice(page)).toContainText(
    "Mission approuvée au-dessus du plafond et affectée à Mehdi K. par téléphone.",
  );
  const sent = posts(api);
  expect(sent[1]?.body).toEqual(sent[0]?.body);
  expect(sent[1]?.headers["idempotency-key"]).toBe(sent[0]?.headers["idempotency-key"]);
});

test("T14 R304 D8 a blank reason shows the field error, takes the focus and sends nothing", async ({
  page,
}) => {
  const api = await setup(page, { drivers: cashReply });
  await open(page);
  await approveOffer(page).click();
  const panel = approvalPanel(page);
  const reason = panel.getByRole("textbox", { name: fr.confirm.approvalReason });
  for (const value of ["", "   "]) {
    await reason.fill(value);
    await panel.getByRole("button", { name: fr.confirm.approve, exact: true }).click();
    await expect(panel.getByText(fr.confirm.approvalRequired)).toBeVisible();
    await expect(reason).toHaveAttribute("aria-invalid", "true");
    await expect(reason).toBeFocused();
  }
  expect(posts(api)).toEqual([]);
});

test("T14 R304 D8 an outdated amount says so, reads the drivers again and shows the new figures", async ({
  page,
}) => {
  let reads = 0;
  await setup(page, {
    drivers: () => ({
      status: 200,
      body: {
        items: [
          reads++ === 0 ? D_OVER : { ...D_OVER, cash: { ...OVER_CASH, held_millimes: 390_000 } },
        ],
      },
    }),
    assign: refused("cashApprovalOutdated"),
  });
  await open(page);
  await approveOffer(page).click();
  const panel = approvalPanel(page);
  await panel.getByRole("textbox", { name: fr.confirm.approvalReason }).fill("Accord");
  await panel.getByRole("button", { name: fr.confirm.approve, exact: true }).click();
  await expect(notice(page)).toContainText(fr.refusals.cashApprovalOutdated);
  await expect(panel).toHaveCount(0);
  await expect(card(page, "Sami T.")).toContainText(amount("438,500"));
});

for (const role of ["operations", "admin"] as const) {
  test(`T14 R304 D8 the ${role} sees the note and no approval button`, async ({ page }) => {
    // The role admin reads no cash figures (DR27).
    const items = CASH_DRIVERS.items.map((d) => (role === "admin" ? { ...d, cash: null } : d));
    await setup(page, { me: me(role), drivers: { status: 200, body: { items } } });
    await open(page);
    await expect(card(page, "Sami T.")).toContainText(fr.drivers.managerOnly);
    await expect(card(page, "Sami T.").getByRole("button")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Approuver/ })).toHaveCount(0);
  });
}

test("T14 R304 D8 cash not handed in has no approval, even over the ceiling", async ({ page }) => {
  await setup(page, { drivers: cashReply });
  await open(page);
  const ali = card(page, "Ali R.");
  await expect(ali).toContainText(fr.reasons.cashNotRemitted);
  await expect(ali.getByRole("button")).toHaveCount(0);
  await expect(ali).not.toContainText(fr.drivers.managerOnly);
});

for (const locale of LOCALES) {
  test(`T14 R304 D8 A06 ${locale.code} at 360px: card and approval step, axe, no horizontal scroll`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await setup(page, { drivers: cashReply });
    await page.goto(`/${locale.code}/dispatch?order=${ORD_1}`);
    const t = messages[locale.code].backoffice.dispatch;
    await expect(page.getByText("Sami T.")).toBeVisible();
    await checkPage(page, locale);
    await page
      .getByRole("button", { name: t.drivers.approveOfferAria.replace("{name}", "Sami T.") })
      .click();
    const panel = page.getByRole("region", { name: t.confirm.titleApproval });
    await panel.getByRole("button", { name: t.confirm.approve, exact: true }).click();
    await expect(panel.getByText(t.confirm.approvalRequired)).toBeVisible();
    await checkPage(page, locale);
  });
}

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`T14 R304 D8 A06 the parcels stay with the pickup driver, in ${locale.code} at ${viewport.width}px: badges, committed cash, approval total`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const d = messages[locale.code].backoffice.dispatch;
      const api = await setup(page, {
        queue: { status: 200, body: queue([ITEM_HELD]) },
        drivers: { status: 200, body: HELD_DRIVERS },
        assign: {
          status: 201,
          body: {
            ...assignment(DRV_OK, "app", "delivery", ITEM_HELD.order_id),
            cash_approved: true,
          },
        },
      });
      await page.goto(`/${locale.code}/dispatch?order=${ITEM_HELD.order_id}`);
      // The name is isolated (FSI, PDI) in the sentence.
      const badge = page.getByText(d.queue.heldBy.replace("{name}", "\u2068Sami T.\u2069"), {
        exact: true,
      });
      await expect(badge).toBeVisible();
      await expect(page.getByText(d.queue.deliveryAgain)).toHaveCount(0);
      const sami = card(page, "Sami T.");
      await expect(sami.getByText(d.drivers.hasParcels)).toBeVisible();
      await expect(card(page, "Nizar B.").getByText(d.drivers.hasParcels)).toHaveCount(0);
      const cash = sami.getByRole("group", { name: d.drivers.cash.label });
      await expect(cash.getByText(d.drivers.cash.committed)).toBeVisible();
      // 330 + 50 + 48,5 = 428,5 TND, over 400 by 28,5 only thanks to the missions already given.
      await expect(cash).toContainText(/428[,.\s]500/);
      // With nothing already given the row is there too, at 0.
      await expect(card(page, "Nizar B.").getByText(d.drivers.cash.committed)).toBeVisible();
      await checkPage(page, locale);

      await page
        .getByRole("button", { name: d.drivers.approveOfferAria.replace("{name}", "Sami T.") })
        .click();
      const panel = page.getByRole("region", { name: d.confirm.titleApproval });
      await expect(panel.getByText(d.drivers.cash.committed)).toBeVisible();
      await panel.getByRole("textbox", { name: d.confirm.approvalReason }).fill("Client");
      await panel.getByRole("button", { name: d.confirm.approve, exact: true }).click();
      await expect.poll(() => posts(api).length).toBe(1);
      expect(posts(api)[0]?.body).toMatchObject({
        cash_approval: { reason: "Client", total_millimes: 428_500 },
      });
    });
  }
}

// BO-15 XA6: automatic dispatch on A06. The line under the counts, the badges of the queue, the offers it made and why.
const autoQueue = (minutes: number | null) => ({
  status: 200,
  body: queue(
    [
      { ...ITEM_1, auto_dispatch: "nobody" },
      { ...ITEM_2, auto_dispatch: "searching" },
      { ...ITEM_AGAIN, auto_dispatch: "manual" },
      { ...ITEM_AGAIN_FREE, auto_dispatch: "recurring" },
      { ...ITEM_HELD, auto_dispatch: "slotOver" },
    ],
    { auto_dispatch_lead_minutes: minutes },
  ),
});
const choicesReply =
  (items: unknown[] = CHOICES) =>
  (call: { method: string; path: string }) =>
    call.path === "/v1/dispatch/choices" ? { status: 200, body: { items } } : undefined;
const section = (page: Page, locale: "fr" | "ar" | "en" = "fr") =>
  page.getByRole("region", { name: messages[locale].backoffice.dispatch.choices.title });

test("BO-15 the line under the counts says on with the lead, at 0 the start of the slot, else off", async ({
  page,
}) => {
  let minutes: number | null = 30;
  await setup(page, { queue: () => autoQueue(minutes) });
  await open(page, "/fr/dispatch");
  const main = page.locator("main");
  await expect(main).toContainText(
    "Dispatch automatique : activé, à partir de 30 min avant le créneau.",
  );
  minutes = 0;
  await page.getByRole("button", { name: fr.refresh }).click();
  await expect(main).toContainText("Dispatch automatique : activé, au début du créneau.");
  minutes = null;
  await page.getByRole("button", { name: fr.refresh }).click();
  await expect(main).toContainText("Dispatch automatique : désactivé.");
  // the agent reads this page too and offers nothing: the line does not tell them to
  await expect(main).not.toContainText("Vous proposez chaque commande");
});

test("BO-15 an answer without the setting reads as off and shows no badge", async ({ page }) => {
  await setup(page);
  await open(page, "/fr/dispatch");
  await expect(page.locator("main")).toContainText(fr.auto.off);
  for (const label of Object.values(fr.auto.state))
    await expect(page.getByRole("table").getByText(label)).toHaveCount(0);
});

test("BO-15 each row of the queue shows what automatic dispatch does, without widening the table", async ({
  page,
}) => {
  await page.setViewportSize(VIEWPORTS[0]);
  let on = false;
  const plain = {
    status: 200,
    body: queue([ITEM_1, ITEM_2, ITEM_AGAIN, ITEM_AGAIN_FREE, ITEM_HELD]),
  };
  await setup(page, { queue: () => (on ? autoQueue(30) : plain) });
  await open(page, "/fr/dispatch");
  const width = () =>
    page
      .locator("main table")
      .first()
      .evaluate((t) => t.scrollWidth);
  await expect(page.getByText("FG-2KDM-7PQX")).toBeVisible();
  const before = await width();
  on = true;
  await page.getByRole("button", { name: fr.refresh }).click();
  const expected = {
    "FG-7K4M-2QXP": fr.auto.state.nobody,
    "FG-3WNA-9TZD": fr.auto.state.searching,
    "FG-5HRC-4MVD": "À proposer à la main",
    "FG-8QTB-6NKE": fr.auto.state.recurring,
    "FG-2KDM-7PQX": fr.auto.state.slotOver,
  };
  for (const [code, label] of Object.entries(expected))
    await expect(page.getByRole("row", { name: new RegExp(code) })).toContainText(label);
  expect(await width()).toBeLessThanOrEqual(before);
});

test("BO-15 the choices of the selected order: newest open, older closed, with every driver and why", async ({
  page,
}) => {
  const api = await setup(page, { queue: autoQueue(30), handlers: [choicesReply()] });
  await open(page);
  const list = section(page);
  await expect(list).toContainText(/Proposée à \u2068Sami T\.\u2069/);
  const [newest, older] = [list.locator("details").nth(0), list.locator("details").nth(1)];
  await expect(newest).toHaveAttribute("open", "");
  await expect(older).not.toHaveAttribute("open");
  await expect(newest.locator("summary")).toContainText("Collecte");
  const drivers = newest.locator("ol > li");
  await expect(drivers).toHaveCount(3);
  await expect(drivers.nth(0)).toContainText("Choisi");
  await expect(drivers.nth(0)).toContainText("À 1,2 km de la collecte");
  await expect(drivers.nth(1)).toContainText("Possible mais moins bien classé");
  await expect(drivers.nth(1)).toContainText("À environ 2,8 km de la collecte");
  await expect(drivers.nth(1)).toContainText("1 mission en cours");
  await expect(drivers.nth(2)).toContainText("Écarté");
  await expect(drivers.nth(2)).toContainText("–");
  await expect(drivers.nth(2)).toContainText("Déjà sollicité pour cette commande");
  await expect(drivers.nth(2)).toContainText("A déjà une offre sans réponse");
  await expect(drivers.nth(2)).not.toContainText("km");
  await expect(older.locator("summary")).toContainText("Aucun livreur possible");
  await older.locator("summary").click();
  await expect(older).toContainText("Assurance à renouveler");
  expect(gets(api, "/v1/dispatch/choices").at(-1)?.search).toBe(`?order_id=${ORD_1}`);
});

test("BO-15 no choice, no section; a failed read says so and retries", async ({ page }) => {
  let status = 200;
  await setup(page, {
    handlers: [
      (call) =>
        call.path === "/v1/dispatch/choices"
          ? { status, body: status === 200 ? { items: [] } : {} }
          : undefined,
    ],
  });
  await open(page);
  await expect(page.getByText("Sami T.")).toBeVisible();
  await expect(section(page)).toHaveCount(0);
  status = 500;
  await page.getByRole("button", { name: fr.refresh }).click();
  await expect(page.getByText(fr.choices.error)).toBeVisible();
});

test("BO-15 the driver card shows the distance to the pickup, pin or zone, nothing without it", async ({
  page,
}) => {
  const [first, second, third] = DRIVERS.items;
  await setup(page, {
    drivers: {
      status: 200,
      body: {
        items: [
          { ...first, distance_m: 1200, distance_precision: "pin" },
          { ...second, distance_m: 3000, distance_precision: "zone" },
          { ...third, distance_m: null, distance_precision: null },
        ],
      },
    },
  });
  await open(page);
  await expect(card(page, "Sami T.")).toContainText("À 1,2 km de la collecte");
  await expect(card(page, "Mehdi K.")).toContainText("À environ 3 km de la collecte");
  await expect(card(page, "Nizar B.")).not.toContainText("km de la collecte");
});

test("BO-15 DR08 an automatic offer says so and opens its choices in a dialog", async ({
  page,
}) => {
  const api = await setup(page, {
    queue: autoQueue(30),
    handlers: [
      offersReply(() => [
        offer({ automatic: true }),
        offer({
          mission_id: "8a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b6002",
          tracking_number: "FG-9PLM-3RTY",
          automatic: false,
        }),
      ]),
      choicesReply(),
    ],
  });
  await open(page, "/fr/dispatch");
  const offers = page.getByRole("region", { name: fr.offers.title }).first();
  await expect(offers.getByRole("row", { name: /FG-5QHD-8VNB/ })).toContainText("Automatique");
  await expect(offers.getByRole("row", { name: /FG-9PLM-3RTY/ })).not.toContainText("Automatique");
  await expect(offers.getByRole("button", { name: /Voir le choix/ })).toHaveCount(1);
  expect(gets(api, "/v1/dispatch/choices")).toEqual([]);
  await offers.getByRole("button", { name: "Voir le choix, commande FG-5QHD-8VNB" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("FG-5QHD-8VNB");
  await expect(dialog).toContainText(/Proposée à \u2068Sami T\.\u2069/);
  expect(gets(api, "/v1/dispatch/choices").map((c) => c.search)).toEqual([`?order_id=${ORD_1}`]);
  await dialog.getByRole("button", { name: fr.choices.close }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("BO-15 DR07 the Agt sees the line and the badges, no choices and no request for them", async ({
  page,
}) => {
  const api = await setup(page, {
    me: me("agent"),
    queue: autoQueue(30),
    handlers: [offersReply(() => [offer({ automatic: true })]), choicesReply()],
  });
  await open(page, `/fr/dispatch?order=${ORD_1}`);
  await expect(page.locator("main")).toContainText("à partir de 30 min");
  await expect(page.getByRole("row", { name: /FG-7K4M-2QXP/ })).toContainText(fr.auto.state.nobody);
  await expect(page.getByRole("region", { name: fr.offers.title }).first()).toContainText(
    "Automatique",
  );
  await expect(page.getByRole("button", { name: /Voir le choix/ })).toHaveCount(0);
  await expect(section(page)).toHaveCount(0);
  expect(gets(api, "/v1/dispatch/choices")).toEqual([]);
});

for (const code of ["fr", "ar", "en"] as const) {
  for (const viewport of VIEWPORTS) {
    test(`BO-15 A06 automatic dispatch in ${code} at ${viewport.width}px: choices, dialog, no horizontal scroll, axe`, async ({
      page,
    }) => {
      const locale = LOCALES.find((l) => l.code === code)!;
      const t = messages[code].backoffice.dispatch;
      await page.setViewportSize(viewport);
      const api = await setup(page, {
        queue: autoQueue(30),
        handlers: [offersReply(() => [offer({ automatic: true })]), choicesReply()],
      });
      await page.goto(`/${code}/dispatch?order=${ORD_1}`);
      const list = section(page, code);
      await expect(list.locator("details")).toHaveCount(2);
      await list.locator("summary").nth(1).click();
      await checkPage(page, locale);
      await page.getByRole("button", { name: new RegExp(t.offers.seeChoice) }).click();
      await expect(page.getByRole("dialog").locator("details")).toHaveCount(2);
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("BO-15 GES-06 A06 a driver on leave is flagged, each way of giving warns and still gives", async ({
  page,
}) => {
  const api = await setup(page, {
    drivers: { status: 200, body: { items: [D_LEAVE, D_CALL] } },
    assign: { status: 201, body: assignment(DRV_OK, "app") },
  });
  await open(page);
  await expect(card(page, "Sami T.").getByText(fr.reasons.onLeave)).toBeVisible();
  await page.getByRole("button", { name: "Affecté par téléphone : Sami T." }).click();
  const phone = page.getByRole("region", { name: fr.confirm.titlePhone });
  await expect(phone).toContainText(fr.confirm.onLeave);
  await phone.getByRole("button", { name: fr.confirm.cancel }).click();
  await page.getByRole("button", { name: "Affecté par téléphone : Mehdi K." }).click();
  await expect(phone).toBeVisible();
  await expect(phone).not.toContainText(fr.confirm.onLeave);
  await phone.getByRole("button", { name: fr.confirm.cancel }).click();
  await page.getByRole("button", { name: "Proposer à Sami T." }).click();
  const offer = page.getByRole("region", { name: fr.confirm.titleOffer });
  await expect(offer).toContainText(fr.confirm.onLeave);
  // The orange badge and the warning, in both themes.
  await checkPage(page, LOCALES[0]!);
  await offer.getByRole("button", { name: fr.confirm.confirm }).click();
  await expect(notice(page)).toContainText("Offre envoyée à Sami T.");
  expect(posts(api)).toHaveLength(1);
});

test("GES-06 R304 A06 the cash approval of a driver on leave warns too", async ({ page }) => {
  const over = CASH_DRIVERS.items[0]!;
  await setup(page, {
    drivers: {
      status: 200,
      body: { items: [{ ...over, reasons: [...over.reasons, "onLeave"] }] },
    },
  });
  await open(page);
  await approveOffer(page).click();
  await expect(approvalPanel(page)).toContainText(fr.confirm.onLeave);
});

// BO-15 ZA6: staff pause automatic dispatch at once; a band on the screen says it is paused.
type Pause = typeof PAUSE | null;
type Server = { pause: Pause; minutes: number | null; queueDown: boolean };
const PAUSES = "/v1/dispatch/pauses";
const writes = (api: Awaited<ReturnType<typeof fakeApi>>) =>
  api.calls.filter((c) => c.path.startsWith(PAUSES)).map((c) => `${c.method} ${c.path}`);
const band = (page: Page, locale: "fr" | "ar" | "en" = "fr") =>
  page.getByRole("region", { name: messages[locale].backoffice.dispatch.auto.pause.title });
const pauseButton = (page: Page) => page.getByRole("button", { name: fr.auto.pause.button });
const resumeButton = (page: Page) => page.getByRole("button", { name: fr.auto.pause.resume });

/** A server with a pause or none: the queue says it, the two calls change it. `reply` overrides what a call answers. */
async function pausable(
  page: Page,
  options: {
    role?: string;
    pause?: Pause;
    minutes?: number | null;
    reply?: (method: string, server: Server) => unknown;
  } = {},
) {
  await onToday(page);
  const server: Server = {
    pause: options.pause ?? null,
    minutes: options.minutes === undefined ? 30 : options.minutes,
    queueDown: false,
  };
  const api = await setup(page, {
    me: me(options.role ?? "logistics"),
    queue: () =>
      server.queueDown
        ? "abort"
        : {
            status: 200,
            body: queue([{ ...ITEM_1, auto_dispatch: server.pause ? "paused" : "searching" }], {
              auto_dispatch_lead_minutes: server.minutes,
              auto_dispatch_pause: server.pause,
            }),
          },
    handlers: [
      (call) => {
        if (!call.path.startsWith(PAUSES)) return undefined;
        const other = options.reply?.(call.method, server);
        if (other) return other as never;
        if (call.method === "POST") {
          server.pause = PAUSE;
          return { status: 200, body: PAUSE };
        }
        server.pause = null;
        return { status: 204 };
      },
    ],
  });
  return { api, server };
}

for (const role of ["logistics", "operations"] as const) {
  test(`BO-15 ZA6 ${role} pauses with one click and resumes with one click`, async ({ page }) => {
    const { api } = await pausable(page, { role });
    await open(page, "/fr/dispatch");
    await expect(page.locator("main")).toContainText("Dispatch automatique : activé");
    await expect(band(page)).toHaveCount(0);
    await pauseButton(page).dblclick();
    await expect(band(page)).toContainText("Nadia B.");
    await expect(band(page)).toContainText(/10\sh\s05/);
    await expect(band(page)).not.toContainText("déc");
    await expect(band(page)).toContainText(fr.auto.pause.effect);
    await expect(page.locator("main")).not.toContainText("Dispatch automatique : activé");
    await expect(page.getByRole("row", { name: /FG-7K4M-2QXP/ })).toContainText("En pause");
    await expect(notice(page)).toContainText(fr.auto.pause.paused);
    await expect(notice(page)).toBeFocused();
    expect(writes(api)).toEqual([`POST ${PAUSES}`]);
    expect(api.calls.find((c) => c.path === PAUSES)?.body).toBeFalsy();
    // above the notice, the counts and the filters: nothing but the title comes before it
    expect(
      await page.evaluate(() => {
        const h1 = document.querySelector("main h1")!;
        const live = document.querySelector('main [aria-live="polite"]')!;
        const section = document.querySelector("main section[aria-labelledby]")!;
        const after = (a: Node, b: Node) =>
          Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
        return after(h1, section) && after(section, live);
      }),
    ).toBe(true);

    await resumeButton(page).click();
    await expect(band(page)).toHaveCount(0);
    await expect(notice(page)).toContainText(fr.auto.pause.resumed);
    await expect(page.locator("main")).toContainText("Dispatch automatique : activé");
    await expect(pauseButton(page)).toBeVisible();
    expect(writes(api)).toEqual([`POST ${PAUSES}`, `DELETE ${PAUSES}/${PAUSE.id}`]);
    expect(api.unexpected).toEqual([]);
  });
}

test("BO-15 ZA6 the agent sees the band, of another day and with no name, and no button", async ({
  page,
}) => {
  const { api, server } = await pausable(page, {
    role: "agent",
    pause: { ...PAUSE, paused_at: "2026-12-22T13:20:00Z", paused_by_name: null },
    // the band shows whatever the setting says
    minutes: null,
  });
  await open(page, "/fr/dispatch");
  await expect(band(page)).toContainText(/22.*14\sh\s20/);
  await expect(band(page)).not.toContainText("Mis en pause par");
  await expect(band(page).getByRole("button")).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("Dispatch automatique : désactivé");
  server.pause = null;
  server.minutes = 30;
  await page.getByRole("button", { name: fr.refresh }).click();
  await expect(band(page)).toHaveCount(0);
  await expect(page.locator("main")).toContainText("Dispatch automatique : activé");
  await expect(pauseButton(page)).toHaveCount(0);
  expect(writes(api)).toEqual([]);
});

test("BO-15 ZA6 automatic dispatch off: no button to pause it", async ({ page }) => {
  await pausable(page, { minutes: null });
  await open(page, "/fr/dispatch");
  await expect(page.locator("main")).toContainText(fr.auto.off);
  await expect(pauseButton(page)).toHaveCount(0);
  await expect(band(page)).toHaveCount(0);
});

test("BO-15 ZA6 another screen's pause shows on a live event, without a reload", async ({
  page,
}) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => void sockets.push(ws));
  const { api, server } = await pausable(page);
  const send = (frame: object) => sockets.at(-1)!.send(JSON.stringify(frame));
  const at = "2026-12-23T09:05:00Z";
  await open(page, "/fr/dispatch");
  await expect(pauseButton(page)).toBeVisible();
  await expect.poll(() => sockets.length).toBeGreaterThan(0);
  send({ type: "ready", at, heartbeat_seconds: 25 });
  server.pause = PAUSE;
  send({
    type: "event",
    id: "00000000-0000-4000-8000-000000000001",
    name: "dispatch.pause",
    at,
    data: {},
  });
  await expect(band(page)).toContainText("Nadia B.");
  expect(writes(api)).toEqual([]);
});

test("BO-15 ZA6 409 says automatic dispatch is off and reads the queue again", async ({ page }) => {
  const { api } = await pausable(page, {
    reply: (_method, server) => {
      server.minutes = null;
      return conflict("auto_dispatch", "autoDispatchOff");
    },
  });
  await open(page, "/fr/dispatch");
  await pauseButton(page).click();
  await expect(notice(page)).toContainText(fr.auto.pause.off);
  await expect(page.locator("main")).toContainText(fr.auto.off);
  await expect(pauseButton(page)).toHaveCount(0);
  await expect(band(page)).toHaveCount(0);
  expect(writes(api)).toHaveLength(1);
});

test("BO-15 ZA6 404 on resume reads the queue again", async ({ page }) => {
  await pausable(page, {
    pause: PAUSE,
    reply: (_method, server) => {
      server.pause = null;
      return { status: 404 };
    },
  });
  await open(page, "/fr/dispatch");
  await resumeButton(page).click();
  await expect(notice(page)).toContainText(fr.auto.pause.gone);
  await expect(band(page)).toHaveCount(0);
});

test("BO-15 ZA6 a cut connection says it may have been done and reads again; a failed read keeps the band", async ({
  page,
}) => {
  const { server } = await pausable(page, {
    reply: (method, server) => {
      if (method === "POST") server.pause = PAUSE;
      else server.queueDown = true;
      return "abort";
    },
  });
  await open(page, "/fr/dispatch");
  await pauseButton(page).click();
  await expect(notice(page)).toContainText(fr.auto.pause.unavailable);
  await expect(band(page)).toBeVisible();
  await resumeButton(page).click();
  await expect(notice(page)).toContainText(fr.auto.pause.unavailable);
  await expect(resumeButton(page)).toBeEnabled();
  await expect(band(page)).toBeVisible();
  // the button "Actualiser" shows a loading state and then an error: the band stays
  await page.getByRole("button", { name: fr.refresh }).click();
  await expect(page.getByText(fr.error)).toBeVisible();
  await expect(band(page)).toBeVisible();
  server.queueDown = false;
});

test("BO-15 ZA6 a queue read that started before the pause and lands after it keeps the band", async ({
  page,
}) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => void sockets.push(ws));
  const { server } = await pausable(page);
  await open(page, "/fr/dispatch");
  await expect(pauseButton(page)).toBeVisible();
  await expect.poll(() => sockets.length).toBeGreaterThan(0);
  const at = "2026-12-23T09:05:00Z";
  const send = (frame: object) => sockets.at(-1)!.send(JSON.stringify(frame));
  // the next queue read is held with the answer of before the pause; the ones after it fail
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  let reads = 0;
  await page.route(/\/v1\/dispatch\/queue/, async (route) => {
    reads += 1;
    if (reads > 1) return route.abort();
    await held;
    return route.fulfill({
      json: queue([ITEM_1], { auto_dispatch_lead_minutes: 30, auto_dispatch_pause: null }),
    });
  });
  send({ type: "ready", at, heartbeat_seconds: 25 });
  send({
    type: "event",
    id: "00000000-0000-4000-8000-000000000002",
    name: "order.status",
    at,
    data: {},
  });
  await expect.poll(() => reads).toBe(1);
  await pauseButton(page).click();
  await expect(band(page)).toBeVisible();
  expect(server.pause).not.toBeNull();
  const landed = page.waitForResponse(/\/v1\/dispatch\/queue/);
  release();
  await (await landed).finished();
  // the old answer is drawn: its row says nothing of a pause
  await expect(page.getByRole("table").getByText(fr.auto.state.searching)).toHaveCount(0);
  await expect(band(page)).toBeVisible();
  await expect(pauseButton(page)).toHaveCount(0);
});

test("BO-15 ZA6 the answer of a pause shows even when the queue cannot be read again", async ({
  page,
}) => {
  await pausable(page, {
    reply: (_method, server) => {
      server.queueDown = true;
      return { status: 200, body: PAUSE };
    },
  });
  await open(page, "/fr/dispatch");
  await pauseButton(page).click();
  await expect(band(page)).toContainText("Nadia B.");
});

for (const code of ["fr", "ar", "en"] as const) {
  for (const viewport of VIEWPORTS) {
    test(`BO-15 ZA6 A06 paused in ${code} at ${viewport.width}px: band, no horizontal scroll, axe`, async ({
      page,
    }) => {
      const locale = LOCALES.find((l) => l.code === code)!;
      await page.setViewportSize(viewport);
      const { api } = await pausable(page, { pause: PAUSE });
      await page.goto(`/${code}/dispatch`);
      await expect(band(page, code)).toContainText("Nadia B.");
      // both themes (packages/config/e2e/axe.ts)
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

const ROUND = {
  id: "8e1d7c1e-0a52-4c0e-9b6a-1c1a1f5b4001",
  name: "Boutique Yasmine",
  start_at: "2026-12-18T14:00:00Z",
};
/** One row of every kind: bulky and fragile with an alert, plain, delivery again (with and without a slot), held by, automatic, round. */
const MIXED = queue([
  { ...ITEM_1, auto_dispatch: "nobody" },
  { ...ITEM_2, auto_dispatch: "recurring", round: ROUND },
  { ...ITEM_AGAIN, refusals: 4, bulky: true, fragile: true, auto_dispatch: "slotOver" },
  ITEM_AGAIN_FREE,
  { ...ITEM_HELD, auto_dispatch: "searching" },
]);

for (const locale of LOCALES) {
  test(`BO-06 DR07 A06 in ${locale.code}: the queue shows every column and its button, with no sideways scroll`, async ({
    page,
  }) => {
    await page.clock.setFixedTime(new Date("2026-12-18T10:00:00Z"));
    await setup(page, { queue: { status: 200, body: MIXED } });
    const caption = messages[locale.code].backoffice.dispatch.queue.caption;
    for (const width of [1440, 1100, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/${locale.code}/dispatch?order=${ORD_1}`);
      const region = page.getByRole("region", { name: caption });
      await expect(region.locator("tbody tr")).toHaveCount(5);
      const sizes = await region.evaluate((el) => [el.scrollWidth, el.clientWidth]);
      expect.soft(sizes[0], `${width}px: the table fits its region`).toBeLessThanOrEqual(sizes[1]!);
      const outside = await region.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return [...el.querySelectorAll("tbody button")].filter((b) => {
          const at = b.getBoundingClientRect();
          return at.left < box.left - 0.5 || at.right > box.right + 0.5;
        }).length;
      });
      expect.soft(outside, `${width}px: buttons outside the region`).toBe(0);
    }
    await page.setViewportSize({ width: 360, height: 800 });
    await checkPage(page, locale);
  });
}
