import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import { ITEM_1, ORD_1, DRIVERS, queue } from "./dispatch-fixtures";
import { ITEMS } from "./cash-fixtures";
import { D_NEW, D_SAMI, driversFake, Z_BARDO } from "./drivers-fixtures";
import {
  ID_A,
  ID_B,
  ITEMS as ORDERS,
  ORDER_A,
  ORDER_RECEIVED,
  ORDER_CONFIRMED,
  ORDER_WITH_FEE,
} from "./orders-fixtures";

// LIVE2 (BO-05, BO-06, R303, R701; docs/spec/recette.md T42, T45): the back-office reads /v1/live (packages/contract/live.md) with the
// socket faked by page.routeWebSocket and /v1 faked as in the other specs. Frames are typed on schemas/live.yaml.

const DRIVER = "5f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b2001";
let n = 0;
const uid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
const at = "2026-12-18T10:00:00Z";

const ready = { type: "ready", at, heartbeat_seconds: 25 };
const event = (name: string, data: Record<string, unknown>, id = uid()) => ({
  type: "event",
  id,
  name,
  at,
  data,
});
const alertFrame = (kind: string, over: Record<string, unknown> = {}) =>
  event("alert.created", {
    alert_id: uid(),
    kind,
    rule: "R303",
    recipient_role: "logistics",
    driver_id: null,
    order_id: ORD_1,
    tracking_number: "FG-7K4M-2QXP",
    created_at: at,
    ...over,
  });
const missionStatus = (status = "refused") =>
  event("mission.status", {
    mission_id: uid(),
    order_id: ORD_1,
    kind: "pickup",
    status,
    from_status: "proposed",
  });

/** Every socket the page opens, so the test can talk to the latest one. */
async function fakeLive(page: Page) {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => {
    sockets.push(ws);
  });
  return {
    sockets,
    last: () => sockets[sockets.length - 1]!,
    send: (frame: unknown) => sockets[sockets.length - 1]!.send(JSON.stringify(frame)),
  };
}
const reads = (api: { calls: { method: string; path: string }[] }, path: string) =>
  api.calls.filter((c) => c.method === "GET" && c.path === path).length;
const dispatch = (page: Page) =>
  fakeApi(page, {
    me: me("logistics"),
    queue: { status: 200, body: queue([ITEM_1]) },
    drivers: { status: 200, body: DRIVERS },
  });

test("T42 R303 logistics sees a missionRefusals alert live on A06 and the queue reads again", async ({
  page,
}) => {
  const live = await fakeLive(page);
  const api = await dispatch(page);
  await page.goto("/fr/dispatch");
  await expect(page.getByText("FG-7K4M-2QXP").first()).toBeVisible();
  await expect.poll(() => live.sockets.length).toBe(1);
  live.send(ready);
  // The socket can open before the first read of the queue: count from that read on.
  await expect.poll(() => reads(api, "/v1/dispatch/queue")).toBeGreaterThan(0);
  const before = reads(api, "/v1/dispatch/queue");

  live.send(alertFrame("missionRefusals"));
  const tray = page.getByRole("list", { name: "Alertes" });
  await expect(tray).toContainText("Commande FG-7K4M-2QXP : refusée plusieurs fois, à réaffecter");
  await expect(tray.locator("bdi[dir=ltr]")).toHaveText("FG-7K4M-2QXP");
  await expect(tray.getByRole("link", { name: "Voir la commande" })).toHaveAttribute(
    "href",
    `/fr/commandes/${ORD_1}`,
  );

  live.send(missionStatus());
  await expect.poll(() => reads(api, "/v1/dispatch/queue")).toBeGreaterThan(before);
  // A quiet read: the list never went back to "loading".
  await expect(page.getByText("FG-7K4M-2QXP").first()).toBeVisible();

  await tray.getByRole("button", { name: "Fermer l'alerte" }).click();
  await expect(tray).toHaveCount(0);
  expect(api.unexpected).toEqual([]);
});

test("T45 R701 logistics sees a ceilingWarn alert live on A22 and the list reads again", async ({
  page,
}) => {
  const live = await fakeLive(page);
  const api = await fakeApi(page, {
    me: me("logistics"),
    cash: { status: 200, body: { items: ITEMS, next_cursor: null } },
  });
  await page.goto("/fr/caisses");
  await expect(page.locator("main h1")).toBeVisible();
  await expect.poll(() => live.sockets.length).toBe(1);
  live.send(ready);
  // The socket can open before the first read of the list: count from that read on.
  await expect.poll(() => reads(api, "/v1/cash-sessions")).toBeGreaterThan(0);
  const before = reads(api, "/v1/cash-sessions");

  live.send(
    alertFrame("ceilingWarn", {
      rule: "R701",
      order_id: null,
      tracking_number: null,
      driver_id: DRIVER,
    }),
  );
  const tray = page.getByRole("list", { name: "Alertes" });
  await expect(tray).toContainText("Un livreur approche de son plafond d'espèces");
  await expect(tray.getByRole("link", { name: "Voir le livreur" })).toHaveAttribute(
    "href",
    `/fr/livreurs/${DRIVER}`,
  );
  await expect.poll(() => reads(api, "/v1/cash-sessions")).toBeGreaterThan(before);
});

test("T42 R303 an event id seen twice reads once, and at most five notices stay, newest first", async ({
  page,
}) => {
  const live = await fakeLive(page);
  const api = await dispatch(page);
  await page.goto("/fr/dispatch");
  await expect.poll(() => live.sockets.length).toBe(1);
  live.send(ready);
  const again = missionStatus();
  // The socket can open before the first read of the queue: count from that read on.
  await expect.poll(() => reads(api, "/v1/dispatch/queue")).toBeGreaterThan(0);
  const before = reads(api, "/v1/dispatch/queue");
  live.send(again);
  await expect.poll(() => reads(api, "/v1/dispatch/queue")).toBe(before + 1);
  // The repeat comes after the debounce (300 ms) has run: only the seen-ids set can stop it from reading again.
  await page.waitForTimeout(700);
  live.send(again);
  await page.waitForTimeout(700);
  expect(reads(api, "/v1/dispatch/queue")).toBe(before + 1);

  for (const t of [
    "FG-AAAA-0001",
    "FG-AAAA-0002",
    "FG-AAAA-0003",
    "FG-AAAA-0004",
    "FG-AAAA-0005",
    "FG-AAAA-0006",
  ])
    live.send(alertFrame("missionRefusals", { tracking_number: t }));
  const items = page.getByRole("list", { name: "Alertes" }).locator("bdi");
  await expect(items).toHaveCount(5);
  await expect(items.first()).toHaveText("FG-AAAA-0006");
  await expect(items.last()).toHaveText("FG-AAAA-0002");
});

test("T42 R303 after the socket drops the page connects again and reads the queue again", async ({
  page,
}) => {
  const live = await fakeLive(page);
  const api = await dispatch(page);
  await page.goto("/fr/dispatch");
  await expect.poll(() => live.sockets.length).toBe(1);
  live.send(ready);
  // The socket can open before the first read of the queue: count from that read on.
  await expect.poll(() => reads(api, "/v1/dispatch/queue")).toBeGreaterThan(0);
  const before = reads(api, "/v1/dispatch/queue");

  await live.last().close({ code: 1001, reason: "stopping" });
  await expect.poll(() => live.sockets.length, { timeout: 5_000 }).toBe(2);
  // Nothing is replayed: the screen reads again once `ready` of the new socket is in.
  expect(reads(api, "/v1/dispatch/queue")).toBe(before);
  live.send(ready);
  await expect.poll(() => reads(api, "/v1/dispatch/queue")).toBeGreaterThan(before);

  // A resync reads again too.
  const mid = reads(api, "/v1/dispatch/queue");
  live.send({ type: "resync", at });
  await expect.poll(() => reads(api, "/v1/dispatch/queue")).toBeGreaterThan(mid);
});

test("T42 a close with 4401 ends the session: no new socket, the person goes to sign-in", async ({
  page,
}) => {
  const live = await fakeLive(page);
  const api = await dispatch(page);
  await page.goto("/fr/dispatch");
  await expect.poll(() => live.sockets.length).toBe(1);
  live.send(ready);
  api.me = null;
  await live.last().close({ code: 4401, reason: "session ended" });
  await expect(page).toHaveURL(/\/fr\/connexion/);
  expect(live.sockets.length).toBe(1);
});

const orderStatus = (orderId: string) =>
  event("order.status", {
    order_id: orderId,
    tracking_number: "FG-7K4M-2QXP",
    status: "confirmed",
    from_status: "received",
  });
const parcelStatus = (orderId: string) =>
  event("parcel.status", {
    parcel_id: uid(),
    order_id: orderId,
    status: "picked_up",
    from_status: "created",
  });
const position = (driverId: string, onDuty = true) =>
  event("driver.position", { driver_id: driverId, on_duty: onDuty });

/** Longer than the 300 ms debounce: what has not been read by then is not going to be. */
const PAST_DEBOUNCE_MS = 800;

/** The page is on screen, the socket is open and `ready`. */
async function connected(page: Page, live: Awaited<ReturnType<typeof fakeLive>>, path: string) {
  await page.goto(path);
  await expect(page.locator("main h1")).toBeVisible();
  await expect.poll(() => live.sockets.length).toBe(1);
  live.send(ready);
}

test("BO-03 A03 reads again for its own order only, whatever the case of the id, and on a resync", async ({
  page,
}) => {
  const live = await fakeLive(page);
  let current = ORDER_RECEIVED;
  const api = await fakeApi(page, {
    me: me("agent"),
    order: () => ({ status: 200, body: current }),
  });
  await connected(page, live, `/fr/commandes/${ID_B}`);
  const main = page.locator("main");
  await expect(main.getByText("Reçue").filter({ visible: true }).first()).toBeVisible();
  const path = `/v1/orders/${ID_B}`;
  const before = reads(api, path);

  live.send(orderStatus(ID_A));
  live.send(parcelStatus(ID_A));
  await page.waitForTimeout(PAST_DEBOUNCE_MS);
  expect(reads(api, path)).toBe(before);

  current = ORDER_CONFIRMED;
  live.send(orderStatus(ID_B.toUpperCase()));
  await expect(
    main.getByText("Confirmée", { exact: true }).filter({ visible: true }).first(),
  ).toBeVisible();
  expect(reads(api, path)).toBe(before + 1);

  live.send(parcelStatus(ID_B));
  await expect.poll(() => reads(api, path)).toBe(before + 2);

  live.send({ type: "resync", at });
  await expect.poll(() => reads(api, path)).toBe(before + 3);
  expect(api.unexpected).toEqual([]);
});

test("BO-03 DR06 A03 an open cancel dialog stays open over a live re-read, and a fee choice that is gone is not replaced by another", async ({
  page,
}) => {
  const live = await fakeLive(page);
  let current = ORDER_WITH_FEE;
  const api = await fakeApi(page, {
    me: me("agent"),
    order: () => ({ status: 200, body: current }),
  });
  await connected(page, live, `/fr/commandes/${ID_A}`);
  await page.getByRole("button", { name: "Annuler la commande" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("radio", { name: /Avec frais d'annulation/ }).check();
  const path = `/v1/orders/${ID_A}`;
  const before = reads(api, path);

  live.send(parcelStatus(ID_A));
  await expect.poll(() => reads(api, path)).toBe(before + 1);
  await expect(dialog.getByRole("radio", { name: /Avec frais d'annulation/ })).toBeChecked();

  // The pickup failed meanwhile: the fee of the order is no longer a choice. Nothing is picked for the person, nothing can be sent.
  current = { ...ORDER_WITH_FEE, cancel_option: { option: "mayHaveFee", fee_millimes: null } };
  live.send(orderStatus(ID_A));
  await expect(dialog.getByRole("radio", { name: /Avec frais d'annulation/ })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Annuler la commande" })).toBeDisabled();
  await expect(dialog.locator("input[type=radio]:checked")).toHaveCount(0);
  expect(api.unexpected).toEqual([]);
});

test("BO-03 DR06 A03 the driver arrives at the pickup: the open cancel dialog offers the fee", async ({
  page,
}) => {
  const live = await fakeLive(page);
  let current = {
    ...ORDER_WITH_FEE,
    cancel_option: { ...ORDER_WITH_FEE.cancel_option, option: "free", fee_millimes: null },
  } as typeof ORDER_WITH_FEE;
  await fakeApi(page, { me: me("agent"), order: () => ({ status: 200, body: current }) });
  await connected(page, live, `/fr/commandes/${ID_A}`);
  await page.getByRole("button", { name: "Annuler la commande" }).click();
  const fee = page.getByRole("dialog").getByRole("radio", { name: /Avec frais d'annulation/ });
  await expect(page.getByRole("dialog").getByRole("radio")).toHaveCount(1);

  // Only a mission event says it: neither the order nor a parcel changes state.
  current = ORDER_WITH_FEE;
  live.send(
    event("mission.status", {
      mission_id: uid(),
      order_id: ID_A,
      kind: "pickup",
      status: "arrived",
      from_status: "accepted",
    }),
  );
  await expect(fee).toBeVisible();
  await expect(fee).not.toBeChecked();
});

test("BO-03 A02 reads again on a mission change while only the orders with no driver are asked", async ({
  page,
}) => {
  const live = await fakeLive(page);
  let taken = false;
  await fakeApi(page, {
    me: me("agent"),
    orders: () => ({ status: 200, body: { items: taken ? [] : ORDERS, next_cursor: null } }),
  });
  await connected(page, live, "/fr/commandes?unassigned=1");
  await expect(page.getByRole("link", { name: "FG-R9XT-4MLA" })).toBeVisible();
  // An offer leaves the order `confirmed`: no order event comes with it.
  taken = true;
  live.send(missionStatus("proposed"));
  await expect(page.getByText("Aucune commande ne correspond à ces filtres.")).toBeVisible();
});

async function driverPage(page: Page, id: string, options: Parameters<typeof driversFake>[0] = {}) {
  const live = await fakeLive(page);
  const fake = driversFake(options);
  const api = await fakeApi(page, { me: me("logistics"), handlers: [fake.handler] });
  await connected(page, live, `/fr/livreurs/${id}`);
  await expect(page.locator("main form").first()).toBeVisible();
  const driver = () => fake.state.drivers.find((d) => d.driver_id === id)!;
  return { live, fake, api, driver, path: `/v1/drivers/${id}` };
}

test("BO-11 DR19 A13 shows its driver going on duty live, and does not read for another driver", async ({
  page,
}) => {
  const { live, api, driver, path } = await driverPage(page, D_NEW);
  await expect(page.locator("main").getByText("Hors service")).toBeVisible();
  const before = reads(api, path);
  const phones = reads(api, "/v1/devices");

  live.send(position(D_SAMI));
  await page.waitForTimeout(PAST_DEBOUNCE_MS);
  expect(reads(api, path)).toBe(before);
  expect(reads(api, "/v1/devices")).toBe(phones);

  driver().on_duty = true;
  live.send(position(D_NEW.toUpperCase()));
  await expect(page.locator("main").getByText("En service")).toBeVisible();
  await expect.poll(() => reads(api, "/v1/devices")).toBe(phones + 1);
  expect(api.unexpected).toEqual([]);
});

test("BO-11 DR27 A13 reads the cash again on a mission or a cash alert of its driver, the figures on a finished mission, both on a resync", async ({
  page,
}) => {
  const { live, api, path } = await driverPage(page, D_SAMI);
  await expect(page.getByRole("meter")).toHaveCount(2);
  await expect(page.getByTestId("driver-activity")).toContainText("Réussite");
  // `ready` itself may read again: count once that is over.
  await page.waitForTimeout(PAST_DEBOUNCE_MS);
  const now = () => [reads(api, `${path}/cash`), reads(api, `${path}/performance`)] as const;
  let [cash, figures] = now();

  live.send(alertFrame("ceilingWarn", { driver_id: D_NEW }));
  await page.waitForTimeout(PAST_DEBOUNCE_MS);
  expect(now()).toEqual([cash, figures]);

  live.send(alertFrame("ceilingWarn", { driver_id: D_SAMI }));
  await expect.poll(now).toEqual([++cash, figures]);

  live.send(missionStatus());
  await expect.poll(now).toEqual([++cash, figures]);

  live.send(missionStatus("finished"));
  await expect.poll(now).toEqual([++cash, ++figures]);

  live.send({ type: "resync", at });
  await expect.poll(now).toEqual([cash + 1, figures + 1]);
  expect(api.unexpected).toEqual([]);
});

test("BO-11 DR19 A13 keeps typed edits while a colleague's change arrives, then sends only the edited field", async ({
  page,
}) => {
  const { live, fake, driver } = await driverPage(page, D_SAMI);
  const licence = page.getByLabel("Permis valable jusqu'au");
  const bardo = page.getByLabel("Le Bardo, Tunis");
  await licence.fill("2031-01-31");

  driver().vehicle_kind = "voiture";
  driver().zones = [...driver().zones, Z_BARDO];
  live.send(position(D_SAMI));
  // The new profile is on screen, the form still holds what the person started from plus what they typed.
  await expect(page.getByRole("region", { name: /Véhicule/ }).getByText("Voiture")).toBeVisible();
  await expect(licence).toHaveValue("2031-01-31");
  await expect(bardo).not.toBeChecked();

  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect.poll(() => fake.state.patches).toEqual([{ licence_until: "2031-01-31" }]);
  // After its own save the form starts again from the saved profile.
  await expect(bardo).toBeChecked();
  await expect(licence).toHaveValue("2031-01-31");
});

test("BO-11 DR19 A13 an untouched form takes a colleague's change", async ({ page }) => {
  const { live, fake, driver } = await driverPage(page, D_SAMI);
  driver().zones = [...driver().zones, Z_BARDO];
  live.send(position(D_SAMI));
  await expect(page.getByLabel("Le Bardo, Tunis")).toBeChecked();
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.getByText("Aucun changement")).toBeVisible();
  expect(fake.state.patches).toEqual([]);
});

test("BO-11 DR19 A13 an edit put back leaves nothing typed: the form takes the colleague's change", async ({
  page,
}) => {
  const { live, driver } = await driverPage(page, D_SAMI);
  const licence = page.getByLabel("Permis valable jusqu'au");
  const bardo = page.getByLabel("Le Bardo, Tunis");
  const start = await licence.inputValue();
  await licence.fill("2031-01-31");
  driver().vehicle_kind = "voiture";
  driver().zones = [...driver().zones, Z_BARDO];
  live.send(position(D_SAMI));
  await expect(page.getByRole("region", { name: /Véhicule/ }).getByText("Voiture")).toBeVisible();
  await expect(bardo).not.toBeChecked();
  await licence.fill(start);
  await expect(bardo).toBeChecked();
});

test("BO-11 DR19 A13 a date typed in part counts as an edit", async ({ page }) => {
  const { live, driver } = await driverPage(page, D_NEW);
  const licence = page.getByLabel("Permis valable jusqu'au");
  await licence.focus();
  await page.keyboard.type("12");
  const partial = () => licence.evaluate((el: HTMLInputElement) => el.validity.badInput);
  expect(await partial()).toBe(true);

  driver().vehicle_kind = "voiture";
  driver().zones = [Z_BARDO];
  live.send(position(D_NEW));
  await expect(page.getByRole("region", { name: /Véhicule/ }).getByText("Voiture")).toBeVisible();
  expect(await partial()).toBe(true);
  await expect(page.getByLabel("Le Bardo, Tunis")).not.toBeChecked();
});

test("BO-11 DR20 A13 an open revoke confirmation stays over a live re-read", async ({ page }) => {
  const { live, api, path } = await driverPage(page, D_SAMI);
  await page.getByRole("button", { name: "Révoquer ce téléphone" }).click();
  const confirm = page.getByRole("group", { name: "Révoquer ce téléphone ?" });
  await expect(confirm).toBeVisible();
  const before = reads(api, path);
  const phones = reads(api, "/v1/devices");
  live.send(position(D_SAMI, false));
  await expect.poll(() => reads(api, path)).toBe(before + 1);
  await expect.poll(() => reads(api, "/v1/devices")).toBe(phones + 1);
  await expect(confirm).toBeVisible();
});

test("BO-11 DR19 A13 an open phone registration form stays over a live re-read", async ({
  page,
}) => {
  const { live, api, path } = await driverPage(page, D_NEW, { devices: [] });
  await page.getByRole("button", { name: "Enregistrer le téléphone" }).click();
  const number = page.getByLabel("Numéro du téléphone");
  await number.fill("98 111 222");
  const before = reads(api, path);
  const phones = reads(api, "/v1/devices");
  live.send(position(D_NEW));
  await expect.poll(() => reads(api, path)).toBe(before + 1);
  await expect.poll(() => reads(api, "/v1/devices")).toBe(phones + 1);
  await expect(number).toHaveValue("98 111 222");
});

test("R701 A22 does not read again for an alert that is not about cash", async ({ page }) => {
  const live = await fakeLive(page);
  const api = await fakeApi(page, {
    me: me("logistics"),
    cash: { status: 200, body: { items: ITEMS, next_cursor: null } },
  });
  await connected(page, live, "/fr/caisses");
  // The socket can open before the first read of the list: count from that read on.
  await expect.poll(() => reads(api, "/v1/cash-sessions")).toBeGreaterThan(0);
  const before = reads(api, "/v1/cash-sessions");
  live.send(alertFrame("missionRefusals"));
  await expect(page.getByRole("list", { name: "Alertes" })).toBeVisible();
  await page.waitForTimeout(PAST_DEBOUNCE_MS);
  expect(reads(api, "/v1/cash-sessions")).toBe(before);
  live.send(alertFrame("cashGap", { order_id: null, tracking_number: null, driver_id: DRIVER }));
  await expect.poll(() => reads(api, "/v1/cash-sessions")).toBe(before + 1);
});

/** Every accessible name of the buttons and links of the tray. */
const trayNames = (tray: ReturnType<Page["getByRole"]>) =>
  tray.locator("button, a").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));

for (const locale of LOCALES) {
  test(`#342 in ${locale.code}: two cash alerts of the same kind are told apart by their time, then by a rank, and axe passes`, async ({
    page,
  }) => {
    const live = await fakeLive(page);
    await dispatch(page);
    await page.goto(`/${locale.code}/dispatch`);
    await expect.poll(() => live.sockets.length).toBe(1);
    live.send(ready);
    const ceiling = (created_at: string) =>
      alertFrame("ceilingWarn", {
        rule: "R701",
        order_id: null,
        tracking_number: null,
        driver_id: uid(),
        created_at,
      });
    live.send(ceiling("2026-12-18T10:00:00Z"));
    live.send(ceiling("2026-12-18T10:05:00Z"));
    live.send(ceiling("2026-12-18T10:05:30Z"));
    const tray = page.getByRole("status").filter({ has: page.getByRole("button") });
    await expect(tray.getByRole("listitem")).toHaveCount(3);

    // The time on screen is Tunis time (UTC+1), left-to-right in every language; the rank is in the names only.
    const times = tray.locator("time[dir=ltr]");
    await expect(times).toHaveText([/11\D+05/, /11\D+05/, /11\D+00/]);
    await expect(tray).not.toContainText("(2)");

    const names = await trayNames(tray);
    expect(names).toHaveLength(6);
    expect(new Set(names).size).toBe(6);
    for (const name of names) expect(name).toMatch(/11\D+0[05]/);
    // Newest first: the later one of the two at 11:05 carries the rank, the older one does not.
    expect(names.map((n) => /\(2\)$/.test(n!))).toEqual([true, true, false, false, false, false]);
    await checkPage(page, locale);
  });
}

test("#342 dismissing one of two alerts of the same minute leaves the other", async ({ page }) => {
  const live = await fakeLive(page);
  await dispatch(page);
  await connected(page, live, "/fr/dispatch");
  const other = "5f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b2002";
  for (const driver_id of [DRIVER, other])
    live.send(alertFrame("ceilingWarn", { order_id: null, tracking_number: null, driver_id }));
  const tray = page.getByRole("list", { name: "Alertes" });
  await expect(tray.getByRole("listitem")).toHaveCount(2);
  // The second to arrive is on top and carries the rank.
  await tray.getByRole("button", { name: /\(2\)$/ }).click();
  await expect(tray.getByRole("listitem")).toHaveCount(1);
  await expect(tray.getByRole("link")).toHaveAttribute("href", `/fr/livreurs/${DRIVER}`);
  await expect(tray.getByRole("button", { name: /\(2\)$/ })).toHaveCount(0);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`T42 R303 the alert tray in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const live = await fakeLive(page);
      await dispatch(page);
      await page.goto(`/${locale.code}/dispatch`);
      await expect.poll(() => live.sockets.length).toBe(1);
      live.send(ready);
      live.send(alertFrame("missionRefusals"));
      live.send(
        alertFrame("ceilingWarn", { order_id: null, tracking_number: null, driver_id: DRIVER }),
      );
      const tray = page.getByRole("status").filter({ has: page.getByRole("button") });
      await expect(tray.getByRole("button")).toHaveCount(2);
      await expect(tray.locator("bdi[dir=ltr]")).toHaveText("FG-7K4M-2QXP");
      await checkPage(page, locale);
      await tray.getByRole("button").first().focus();
      await expect(tray.getByRole("button").first()).toBeFocused();
    });
  }
}

test("LIV-11 R302 A13 reads its planning again when this driver reports being unavailable", async ({
  page,
}) => {
  const { live, api, path } = await driverPage(page, D_NEW);
  const planning = `${path}/planning`;
  await expect(page.locator('section[aria-labelledby="planning-title"] [data-day]')).toHaveCount(2);
  const before = reads(api, planning);
  const alert = (driver_id: string) =>
    alertFrame("driverUnavailable", {
      rule: "R302",
      driver_id,
      order_id: null,
      tracking_number: null,
    });

  live.send(alert(D_SAMI));
  await page.waitForTimeout(PAST_DEBOUNCE_MS);
  expect(reads(api, planning)).toBe(before);
  live.send(alert(D_NEW));
  await expect.poll(() => reads(api, planning)).toBe(before + 1);
  await expect(page.getByRole("list", { name: "Alertes" })).toContainText(
    "Un livreur signale une indisponibilité",
  );
});

// BO10: "Affecter" for a delivery comes from the parcel reads, which the order's own read does not replace.
for (const [what, second] of [
  [
    "a parcel now to recover from its driver",
    { status: 200, body: { status: "taken", attempts: 0, attempts_max: 2, recover_from: {} } },
  ],
  ["a parcel read that now fails", { status: 500, body: {} }],
] as const) {
  test(`BO10 R503 live: ${what} takes Affecter away`, async ({ page }) => {
    const live = await fakeLive(page);
    let changed = false;
    const order = {
      ...ORDER_A,
      staff: { channel: "web" as const, driver: null, active_mission: null, hold_reasons: [] },
      parcels: ORDER_A.parcels.map((p, i) => (i === 0 ? { ...p, status: "taken" as const } : p)),
    };
    await fakeApi(page, {
      me: me("logistics"),
      order: { status: 200, body: order },
      handlers: [
        ({ method, path }) =>
          method === "GET" && path.startsWith("/v1/parcels/")
            ? changed
              ? second
              : {
                  status: 200,
                  body: { status: "taken", attempts: 0, attempts_max: 2, recover_from: null },
                }
            : undefined,
      ],
    });
    await page.goto(`/fr/commandes/${ID_A}`);
    const assign = page.getByRole("link", { name: "Affecter", exact: true });
    await expect(assign).toBeVisible();
    await expect.poll(() => live.sockets.length).toBe(1);
    live.send(ready);
    changed = true;
    live.send({ ...missionStatus(), data: { ...missionStatus().data, order_id: ID_A } });
    await expect(assign).toHaveCount(0);
  });
}

