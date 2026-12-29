import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { alertStore, anAlert, NOW, type StaffAlert } from "./alerts-fixtures";
import { hold } from "./held";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";

// BO8 (RA7, BO-01, R407): the alerts grouped by reason and Tunis day, against a faked /v1 and /v1/live.

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(NOW);
});

const rows = (page: Page) => page.locator("main li[data-alert]");
const groups = (page: Page) => page.locator("main [data-group] button[aria-expanded]");
const announce = (page: Page) => page.locator("main p[role=status].sr-only");
const dialog = (page: Page) => page.getByRole("dialog");
const markAll = (page: Page) =>
  page.getByRole("button", { name: /^Tout marquer comme traité/ }).first();
const patches = (api: { calls: { method: string }[] }) =>
  api.calls.filter((c) => c.method === "PATCH").length;

/** `count` alerts of one kind, a minute apart from 09:00 Tunis: the last is the newest. */
const many = (count: number, over: Partial<StaffAlert> = {}) =>
  Array.from({ length: count }, (_, i) =>
    anAlert({
      tracking_number: `FG-AAAA-${String(i).padStart(4, "0")}`,
      created_at: `2026-12-18T08:${String(i).padStart(2, "0")}:00Z`,
      ...over,
    }),
  );

/** A live channel that says something changed, so the list is read again. */
async function liveList(page: Page) {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => {
    sockets.push(ws);
  });
  let n = 0;
  return async () => {
    await expect.poll(() => sockets.length).toBeGreaterThan(0);
    const send = (frame: unknown) => sockets.at(-1)!.send(JSON.stringify(frame));
    if (n === 0) send({ type: "ready", at: NOW, heartbeat_seconds: 25 });
    send({
      type: "event",
      id: `00000000-0000-4000-b000-${String(++n).padStart(12, "0")}`,
      name: "alert.updated",
      at: NOW,
      data: { alert_id: "x", state: "open", recipient_role: "agent" },
    });
  };
}

const settle = (alert: StaffAlert) =>
  Object.assign(alert, { state: "handled", handled_at: NOW, handled_by: null });
const rowButton = (page: Page, alert: StaffAlert) =>
  page.locator(`main li[data-alert="${alert.id}"] button`);

async function open(page: Page, alerts: StaffAlert[], role = "agent", pageSize = 50) {
  const { store, handler } = alertStore(alerts, pageSize);
  const api = await fakeApi(page, { me: me(role), handlers: [handler] });
  await page.goto("/fr/alertes");
  return { store, api };
}

test("BO8 groups by reason and Tunis day, by gravity; a single alert is a plain row", async ({
  page,
}) => {
  await open(page, [
    anAlert({ kind: "proofFar", rule: "R403", created_at: "2026-12-18T14:00:00Z" }),
    // 00:05 and 23:55 in Tunis: two days.
    anAlert({ created_at: "2026-12-17T23:05:00Z" }),
    anAlert({ created_at: "2026-12-17T23:20:00Z" }),
    anAlert({ created_at: "2026-12-17T22:55:00Z" }),
  ]);
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(["Aujourd'hui", "Hier"]);
  await expect(groups(page)).toHaveCount(1);
  await expect(groups(page)).toHaveAttribute("aria-expanded", "false");
  await expect(groups(page)).toContainText("2");
  await expect(groups(page)).toContainText(
    "Commandes en attente de confirmation depuis trop longtemps",
  );
  await expect(groups(page)).toContainText("La plus ancienne à 00 h 05");
  // The orders come before the hand-over that is newer; yesterday's one is a row with its own text and button.
  await expect(page.locator("main [data-group], main li[data-alert]").first()).toHaveAttribute(
    "data-group",
    "2026-12-18|confirmationWaiting",
  );
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).last()).toContainText("en attente de confirmation");
  await expect(
    rows(page)
      .last()
      .getByRole("button", { name: /^Marquer comme traitée/ }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: /^Ouvrir la liste : / })).toHaveAttribute(
    "href",
    "/fr/a-confirmer",
  );
  await expect(page.getByText("4 alertes à traiter, rangées en 3 groupes")).toBeVisible();
});

test("BO8 a group opens to its rows, stays open while live alerts arrive, and shows the others", async ({
  page,
}) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => {
    sockets.push(ws);
  });
  const { store } = await open(page, many(6));
  await groups(page).click();
  await expect(groups(page)).toHaveAttribute("aria-expanded", "true");
  await expect(rows(page)).toHaveCount(3);

  await expect.poll(() => sockets.length).toBeGreaterThan(0);
  const send = (frame: unknown) => sockets.at(-1)!.send(JSON.stringify(frame));
  send({ type: "ready", at: NOW, heartbeat_seconds: 25 });
  const fresh = anAlert({ tracking_number: "FG-ZZZZ-0001", created_at: "2026-12-18T14:20:00Z" });
  store.alerts.push(fresh);
  send({
    type: "event",
    id: "00000000-0000-4000-a000-000000000001",
    name: "alert.updated",
    at: NOW,
    data: { alert_id: fresh.id, state: "open", recipient_role: "agent" },
  });
  await expect(rows(page).first()).toContainText("FG-ZZZZ-0001");
  await expect(groups(page)).toHaveAttribute("aria-expanded", "true");
  // The three that were in sight stay, below the new one.
  await expect(rows(page)).toHaveCount(4);

  await page.getByRole("button", { name: "Voir les 3 autres" }).click();
  await expect(rows(page)).toHaveCount(7);
  await expect(rows(page).nth(4).getByRole("button")).toBeFocused();

  // One row handled: the focus goes to the next row of the group.
  await rows(page).first().getByRole("button").click();
  await expect(rows(page)).toHaveCount(6);
  await expect(rows(page).first().getByRole("button")).toBeFocused();
  await groups(page).click();
  await expect(rows(page)).toHaveCount(0);
});

test("BO8 mark all says how many, shows progress, leaves out what arrives meanwhile and moves the focus on", async ({
  page,
}) => {
  const later = anAlert({ kind: "proofFar", rule: "R403" });
  const { store, api } = await open(page, [...many(5), later]);
  await markAll(page).click();
  await expect(dialog(page).getByRole("heading")).toHaveText("Marquer 5 alertes comme traitées ?");
  await expect(dialog(page).getByRole("button", { name: "Annuler" })).toBeFocused();
  const release = await hold(page, (url) => url.pathname.startsWith("/v1/alerts/"));
  await dialog(page).getByRole("button", { name: "Marquer 5 alertes" }).click();
  await expect(dialog(page)).toContainText("0 sur 5 marquées");
  const arrived = anAlert({ tracking_number: "FG-ZZZZ-0002" });
  store.alerts.push(arrived);
  release();
  await expect(dialog(page)).toHaveCount(0);
  await expect(announce(page)).toHaveText("5 alertes marquées comme traitées.");
  await expect(rows(page)).toHaveCount(2);
  expect(patches(api)).toBe(5);
  expect(arrived.state).toBe("open");
  // The group is gone: the focus is on what followed it, not on the alert that arrived since.
  await expect(rows(page).filter({ hasText: "adresse" }).getByRole("button")).toBeFocused();
  expect(api.unexpected).toEqual([]);
});

test("BO8 a focused single row keeps the focus when a second alert makes it a group", async ({
  page,
}) => {
  const changed = await liveList(page);
  const [first] = many(1) as [StaffAlert];
  const { store } = await open(page, [first]);
  await rowButton(page, first).focus();
  store.alerts.push(anAlert({ created_at: "2026-12-18T14:20:00Z" }));
  await changed();
  await expect(groups(page)).toHaveCount(1);
  await expect(rowButton(page, first)).toBeFocused();
});

test("BO8 a focused group head left with one alert gives the focus to its row", async ({
  page,
}) => {
  const changed = await liveList(page);
  const [older, newer] = many(2) as [StaffAlert, StaffAlert];
  const { store } = await open(page, [older, newer]);
  await groups(page).focus();
  settle(store.alerts.find((a) => a.id === older.id)!);
  await changed();
  await expect(groups(page)).toHaveCount(0);
  await expect(rowButton(page, newer)).toBeFocused();
});

test("BO8 rows once shown stay shown in an open group", async ({ page }) => {
  const changed = await liveList(page);
  const alerts = many(4);
  const { store } = await open(page, alerts);
  await groups(page).click();
  await expect(rows(page)).toHaveCount(4);
  await rowButton(page, alerts[0]!).focus();
  store.alerts.push(anAlert({ created_at: "2026-12-18T14:20:00Z" }));
  await changed();
  await expect(rows(page)).toHaveCount(5);
  await expect(rowButton(page, alerts[0]!)).toBeFocused();
});

test("BO8 a focused row that leaves on live data gives the focus to its group", async ({
  page,
}) => {
  const changed = await liveList(page);
  const alerts = many(3);
  const { store } = await open(page, alerts);
  await groups(page).click();
  await rowButton(page, alerts[0]!).focus();
  settle(store.alerts.find((a) => a.id === alerts[0]!.id)!);
  await changed();
  await expect(rows(page)).toHaveCount(2);
  await expect(groups(page)).toBeFocused();
});

test("BO8 answers lost after the server saved: the number said is the one of a fresh read", async ({
  page,
}) => {
  const alerts = many(12);
  const { store } = await open(page, alerts);
  for (const a of [...alerts].reverse().slice(5)) store.lost.add(a.id);
  await markAll(page).click();
  await dialog(page).getByRole("button", { name: "Marquer 12 alertes" }).click();
  await expect(announce(page)).toContainText("Arrêté");
  const left = store.alerts.filter((a) => a.state === "open").length;
  expect(left).toBeLessThan(7);
  await expect(announce(page)).toContainText(`${12 - left} sur 12 marquées`);
  await expect(groups(page)).toContainText(String(left));
});

test("BO8 when the list cannot be read again, no number is claimed", async ({ page }) => {
  const alerts = many(12);
  const { store } = await open(page, alerts);
  for (const a of [...alerts].reverse().slice(5)) store.lost.add(a.id);
  await markAll(page).click();
  await page.route(
    (url) => url.pathname === "/v1/alerts",
    (route) => route.abort("connectionfailed"),
  );
  await dialog(page).getByRole("button", { name: "Marquer 12 alertes" }).click();
  await expect(announce(page)).toContainText(
    "Certaines des 12 alertes ont peut-être été marquées comme traitées.",
  );
  await expect(announce(page)).not.toContainText("sur 12");
});

test("BO8 a group that leaves during the run hands the focus to what followed it", async ({
  page,
}) => {
  const changed = await liveList(page);
  const later = anAlert({ kind: "proofFar", rule: "R403" });
  const { store } = await open(page, [...many(3), later]);
  await markAll(page).click();
  const release = await hold(page, (url) => url.pathname.startsWith("/v1/alerts/"));
  await dialog(page).getByRole("button", { name: "Marquer 3 alertes" }).click();
  for (const a of store.alerts) if (a.id !== later.id) settle(a);
  await changed();
  await expect(groups(page)).toHaveCount(0);
  release();
  await expect(dialog(page)).toHaveCount(0);
  await expect(rowButton(page, later)).toBeFocused();
});

test("BO8 cancelling after the group left gives the focus to what followed it", async ({
  page,
}) => {
  const changed = await liveList(page);
  const later = anAlert({ kind: "proofFar", rule: "R403" });
  const { store } = await open(page, [...many(3), later]);
  await markAll(page).click();
  for (const a of store.alerts) if (a.id !== later.id) settle(a);
  await changed();
  await expect(groups(page)).toHaveCount(0);
  await dialog(page).getByRole("button", { name: "Annuler" }).click();
  await expect(rowButton(page, later)).toBeFocused();
});

test("BO8 on a phone the two buttons of a group share a line, and texts start on one line", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await open(page, many(2));
  const list = (await page.getByRole("link", { name: /^Ouvrir la liste : / }).boundingBox())!;
  const mark = (await markAll(page).boundingBox())!;
  expect(mark.y).toBe(list.y);
  await expect(markAll(page)).toHaveText("Tout marquer", { useInnerText: true });
  await groups(page).click();
  const title = (await groups(page).locator("span.font-semibold").boundingBox())!;
  const text = (await rows(page).first().locator("p").first().boundingBox())!;
  expect(title.x).toBe(text.x);
});

for (const [name, reply, sentence] of [
  [
    "a refusal",
    { status: 403, body: {} },
    "Arrêté : votre rôle ne permet pas de modifier cette alerte.",
  ],
  ["a cut", "abort", "Arrêté : la connexion a été coupée ou le serveur a refusé."],
] as const) {
  test(`BO8 ${name} in the middle stops mark all and leaves the rest open`, async ({ page }) => {
    const alerts = many(12);
    const { store, api } = await open(page, alerts);
    // Newest first is the order they are sent in: the sixth one and all after it fail, so exactly five go through.
    for (const a of [...alerts].reverse().slice(5)) store.answers[a.id] = reply;
    await markAll(page).click();
    await dialog(page).getByRole("button", { name: "Marquer 12 alertes" }).click();
    const said = `${sentence} 5 sur 12 marquées comme traitées, le reste est à traiter.`;
    await expect(announce(page)).toHaveText(said);
    await expect(page.locator("main p:not([role])", { hasText: said })).toBeVisible();
    await expect(dialog(page)).toHaveCount(0);
    await expect(groups(page)).toContainText("7");
    await expect(groups(page)).toBeFocused();
    expect(store.alerts.filter((a) => a.state === "open")).toHaveLength(7);
    // Nothing more is sent after the first failure but the ones already on their way.
    expect(patches(api)).toBeLessThanOrEqual(9);
  });
}

test("BO8 with more pages a count is a minimum, and load more completes it", async ({ page }) => {
  await open(page, many(8), "agent", 5);
  await expect(groups(page)).toContainText("5+");
  await expect(groups(page)).toContainText("5 ou plus, la plus ancienne affichée à 09 h 03");
  await expect(page.getByText("8 alertes à traiter", { exact: true })).toBeVisible();
  await markAll(page).click();
  await expect(dialog(page)).toContainText("a peut-être d'autres alertes");
  await dialog(page).getByRole("button", { name: "Annuler" }).click();
  await page.getByRole("button", { name: "Afficher plus" }).click();
  await expect(groups(page)).toContainText("La plus ancienne à 09 h 00");
  await expect(groups(page)).not.toContainText("+");
});

for (const [role, kind, link] of [
  ["agent", "confirmationWaiting", "/fr/a-confirmer"],
  ["accountant", "ttnRejected", "/fr/factures?vue=ttnRefused"],
] as const) {
  test(`BO8 the ${role} gets the group, its list and mark all`, async ({ page }) => {
    const { api } = await open(page, many(2, { kind, recipient_role: role }), role);
    await expect(page.getByRole("link", { name: /^Ouvrir la liste : / })).toHaveAttribute(
      "href",
      link,
    );
    await markAll(page).click();
    await dialog(page).getByRole("button", { name: "Marquer 2 alertes" }).click();
    await expect(page.getByText("Aucune alerte à traiter.")).toBeVisible();
    await expect(page.locator("main h1")).toBeFocused();
    expect(patches(api)).toBe(2);
  });
}

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO8 groups in ${locale.code} at ${viewport.width}px: closed, open and confirm pass axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { handler } = alertStore([...many(6), ...many(2, { kind: "cashGap", order_id: null })]);
      await fakeApi(page, { me: me("admin"), handlers: [handler] });
      await page.goto(`/${locale.code}/alertes`);
      await expect(groups(page)).toHaveCount(2);
      await checkPage(page, locale);
      await groups(page).first().click();
      await expect(rows(page)).toHaveCount(3);
      await checkPage(page, locale);
      await page.locator("main [data-group] button:not([aria-expanded])").first().click();
      await expect(dialog(page)).toBeVisible();
      await checkPage(page, locale);
    });
  }
}
