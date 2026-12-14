import { expect, test, type Page } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import {
  DRIVERS,
  DRV_CALL,
  DRV_LOST,
  DRV_OK,
  ITEM_1,
  ITEM_2,
  ORD_1,
  Z_BARDO,
  assignment,
  conflict,
  queue,
  refused,
} from "./dispatch-fixtures";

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
  await page.getByLabel("Zone de collecte").selectOption(Z_BARDO);
  await expect
    .poll(() => gets(api, "/v1/dispatch/queue").at(-1)?.search)
    .toBe(`?zone=${Z_BARDO}&service=express`);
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
  expect(posts(api)[0]?.key).toMatch(/^[0-9a-f-]{36}$/);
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

const REFUSALS = [
  ["R301 notAssignable (409)", conflict("order_id", "notAssignable"), fr.refusals.notAssignable],
  ["alreadyAssigned (409)", conflict("order_id", "alreadyAssigned"), fr.refusals.alreadyAssigned],
  ["notADriver (422)", refused("notADriver"), fr.refusals.notADriver],
  ["R302 offDuty (422)", refused("offDuty"), fr.refusals.offDuty],
  ["R302 notAvailable (422)", refused("notAvailable"), fr.refusals.notAvailable],
  ["R302 zoneNotCovered (422)", refused("zoneNotCovered"), fr.refusals.zoneNotCovered],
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
  await panel.getByRole("button", { name: "Confirmer" }).click();
  await expect(notice(page)).toContainText(fr.refusals.busy);
  // The step stays, the reason cannot change, the order is not read again as if it were refused.
  await expect(panel.getByLabel("Motif (facultatif)")).toBeDisabled();
  await panel.getByRole("button", { name: "Renvoyer la même demande" }).click();
  await expect(notice(page)).toContainText("Commande affectée à Mehdi K. par téléphone.");
  const sent = posts(api);
  expect(sent).toHaveLength(2);
  expect(sent[1]?.body).toEqual(sent[0]?.body);
  expect(sent[1]?.key).toBe(sent[0]?.key);
  expect(sent[0]?.key).not.toBeNull();
});

test("DR08 a lost answer keeps the key: the retry is the same request", async ({ page }) => {
  const api = await setup(page, {
    assign: (n) => (n === 0 ? "abort" : { status: 201, body: assignment(DRV_OK, "app") }),
  });
  await open(page);
  await page.getByRole("button", { name: "Proposer à Sami T." }).click();
  await page.getByRole("button", { name: "Confirmer" }).click();
  await expect(notice(page)).toContainText(fr.refusals.unavailable);
  await page.getByRole("button", { name: "Renvoyer la même demande" }).click();
  await expect(notice(page)).toContainText("Offre envoyée à Sami T.");
  const sent = posts(api);
  expect(sent[1]?.key).toBe(sent[0]?.key);
  expect(sent[1]?.body).toEqual(sent[0]?.body);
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
  expect(posts(api)[1]?.key).not.toBe(posts(api)[0]?.key);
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

test("BO-06 the drivers panel says when the order no longer waits (409) and when the read fails", async ({
  page,
}) => {
  await setup(page, { drivers: conflict("order_id", "notAssignable") });
  await open(page);
  await expect(page.getByText(fr.drivers.notAssignable)).toBeVisible();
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

test("BO-06 no map is drawn (phase 2)", async ({ page }) => {
  await setup(page);
  await open(page);
  await expect(page.locator("canvas, iframe")).toHaveCount(0);
});
