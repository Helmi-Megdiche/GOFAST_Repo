import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import { ITEM_1, ORD_1, DRIVERS, queue } from "./dispatch-fixtures";
import { ITEMS } from "./cash-fixtures";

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
const missionStatus = () =>
  event("mission.status", {
    mission_id: uid(),
    order_id: ORD_1,
    kind: "pickup",
    status: "refused",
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

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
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
