import { mkdirSync } from "node:fs";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import { DRIVERS, DRV_CALL, DRV_LOST, DRV_OK, ORD_1, ORD_2, queue } from "./dispatch-fixtures";
import { M_FREE, M_LOST, M_RUN, ZONES, dispatchMap } from "./dispatch-map-fixtures";

// BOR1 BO-02 DR07 (A06): the live map of the dispatch screen, against a faked /v1 typed on the contract.

const fr = messages.fr.backoffice.dispatch.map;
const ok = (body: unknown) => ({ status: 200, body });
const setup = (page: Page, over: Parameters<typeof fakeApi>[1] = {}) =>
  fakeApi(page, {
    me: me("logistics"),
    queue: ok(queue()),
    drivers: ok(DRIVERS),
    map: ok(dispatchMap()),
    zones: ok(ZONES),
    ...over,
  });
const marker = (page: Page, id: string) => page.locator(`button[data-driver="${id}"]`);
const box = (page: Page) => page.getByTestId("dispatch-map");
const span = async (page: Page) =>
  Number((await box(page).getAttribute("data-view"))!.split(" ")[2]);
const chosen = (page: Page, locale: "fr" | "ar" | "en" = "fr") =>
  page.getByRole("region", { name: messages[locale].backoffice.dispatch.map.driver.label });

const SHOTS = process.env.MAP_SHOTS;
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
};

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
  for (const viewport of VIEWPORTS) {
    test(`BO-02 DR07 the map in ${locale.code} at ${viewport.width}px: drivers, rides, axe, no horizontal scroll`, async ({
      page,
    }) => {
      const m = messages[locale.code].backoffice.dispatch.map;
      await page.setViewportSize(viewport);
      const api = await setup(page);
      await page.goto(`/${locale.code}/dispatch`);
      await expect(marker(page, DRV_OK)).toBeVisible();
      // Four have a position; the fifth is in the list only.
      await expect(page.locator("button[data-driver]")).toHaveCount(4);
      await expect(page.getByRole("list", { name: m.onDutyTitle })).toContainText("Nizar B.");
      await expect(page.getByRole("list", { name: m.onDutyTitle })).toContainText(m.age.none);
      await expect(box(page).locator("[data-stop][data-small]")).toHaveCount(2);
      await expect(box(page).locator("path").first()).toBeAttached();
      await expect(box(page).locator("..")).toHaveAttribute("dir", "ltr");
      await expect(
        page.getByRole("link", { name: "© OpenStreetMap contributors" }),
      ).toHaveAttribute("href", "https://www.openstreetmap.org/copyright");
      // The selected driver: his card and his ride drawn in full.
      await marker(page, DRV_OK).click();
      await expect(chosen(page, locale.code)).toContainText("FG-J8RC-5MEH");
      await expect(page.getByTestId("map-route")).toHaveCount(1);
      await expect(
        chosen(page, locale.code).getByRole("link", { name: /FG-J8RC-5MEH/ }),
      ).toHaveAttribute("href", `/${locale.code}/commandes/${ORD_2}`);
      await checkPage(page, locale);
      await shot(page, `${locale.code}-${viewport.width}-driver`);
      // The selected order: its two délégations are linked, the suggestions take the place of the list.
      await chosen(page, locale.code).getByRole("button", { name: m.driver.close }).click();
      await page.getByRole("button", { name: /FG-7K4M-2QXP/ }).click();
      await expect(page.getByTestId("map-route")).toHaveCount(1);
      await expect(page.getByRole("list", { name: m.onDutyTitle })).toHaveCount(0);
      await expect(
        page.getByRole("list", { name: messages[locale.code].backoffice.dispatch.drivers.list }),
      ).toBeVisible();
      await checkPage(page, locale);
      await shot(page, `${locale.code}-${viewport.width}-order`);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("BO-02 DR07 the agent sees the map and the list, no phone and no driver file read", async ({
  page,
}) => {
  const api = await setup(page, { me: me("agent") });
  await page.goto(`/fr/dispatch?order=${ORD_1}`);
  await expect(marker(page, DRV_OK)).toBeVisible();
  await expect(page.getByRole("list", { name: fr.onDutyTitle })).toContainText("Sami T.");
  await expect(page.getByText(messages.fr.backoffice.dispatch.drivers.agentNote)).toBeVisible();
  expect(await page.locator("main").innerHTML()).not.toMatch(/\+216|tel:/);
  expect(api.calls.filter((c) => c.path === "/v1/dispatch/drivers")).toEqual([]);
});

test("BO-02 DR07 a lost position is said in words and drawn apart, and one gets lost with time alone", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2026-12-18T10:00:00Z") });
  await setup(page);
  await page.goto("/fr/dispatch");
  await expect(marker(page, DRV_LOST)).toHaveAccessibleName(
    /^Yassine H\., Libre, Position perdue, vue il y a 12 min$/,
  );
  await expect(marker(page, DRV_LOST).locator("[data-state=free][data-lost]")).toBeVisible();
  await expect(marker(page, DRV_CALL).locator("[data-state=free]:not([data-lost])")).toBeVisible();
  // Mehdi's position is 2 minutes old: after 4 more minutes it is older than the 300 s of the answer.
  await page.route("**/v1/dispatch/map", (route) => route.abort("connectionfailed"));
  await page.clock.fastForward("04:00");
  await expect(marker(page, DRV_CALL).locator("[data-state=free][data-lost]")).toBeVisible();
  await expect(marker(page, DRV_CALL)).toHaveAccessibleName(/vue il y a 6 min/);
});

test("BO-02 DR07 a live driver.position event reads the map again and the marker moves", async ({
  page,
}) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => {
    sockets.push(ws);
  });
  const moved = dispatchMap({
    drivers: [
      { ...M_RUN, position: { ...M_RUN.position!, lat: 36.82, lng: 10.2 } },
      M_FREE,
      M_LOST,
    ],
  });
  const api = await setup(page, { map: (n) => ok(n === 0 ? dispatchMap() : moved) });
  await page.goto("/fr/dispatch");
  await expect(marker(page, DRV_OK)).toBeVisible();
  const before = (await marker(page, DRV_OK).boundingBox())!;
  await expect.poll(() => sockets.length).toBe(1);
  const at = "2026-12-18T10:00:10Z";
  sockets[0]!.send(JSON.stringify({ type: "ready", at, heartbeat_seconds: 25 }));
  sockets[0]!.send(
    JSON.stringify({
      type: "event",
      id: "00000000-0000-4000-8000-000000000001",
      name: "driver.position",
      at,
      data: { driver_id: DRV_OK, on_duty: true },
    }),
  );
  await expect
    .poll(async () => Math.abs((await marker(page, DRV_OK).boundingBox())!.x - before.x))
    .toBeGreaterThan(20);
  expect(api.calls.filter((c) => c.path === "/v1/dispatch/map")).toHaveLength(2);
  // The outlines are read once.
  expect(api.calls.filter((c) => c.path === "/v1/dispatch/zones")).toHaveLength(1);
});

test("BO-02 DR07 BO-07 a map error stays in its card: the queue and the assignment work, retry reads again", async ({
  page,
}) => {
  let broken = true;
  const api = await setup(page, {
    map: () => (broken ? { status: 500, body: {} } : ok(dispatchMap())),
    assign: { status: 201, body: {} },
  });
  await page.goto("/fr/dispatch");
  await expect(page.getByText(fr.error)).toBeVisible();
  await page.getByRole("button", { name: /FG-7K4M-2QXP/ }).click();
  await page.getByRole("button", { name: "Proposer à Sami T." }).click();
  await page.getByRole("button", { name: "Confirmer" }).click();
  await expect.poll(() => api.calls.filter((c) => c.method === "POST").length).toBe(1);
  // The assignment reads the map again: that read must be over, or it would repair the card before the click.
  await expect.poll(() => api.calls.filter((c) => c.path === "/v1/dispatch/map").length).toBe(2);
  await expect(page.getByText(fr.error)).toBeVisible();
  broken = false;
  await page.getByRole("button", { name: fr.retry }).click();
  await expect(marker(page, DRV_OK)).toBeVisible();
});

test("BO-02 DR07 outlines that cannot be read leave the drivers on the map, with their own retry", async ({
  page,
}) => {
  await setup(page, { zones: { status: 500, body: {} } });
  await page.goto("/fr/dispatch");
  await expect(page.getByText(fr.zonesError)).toBeVisible();
  await expect(marker(page, DRV_OK)).toBeVisible();
  await expect(page.getByRole("button", { name: fr.zonesRetry })).toBeVisible();
});

test("BO-02 DR07 the keyboard zooms, pans, sees everything and selects a driver; a plain wheel does not zoom", async ({
  page,
}) => {
  await setup(page);
  await page.goto("/fr/dispatch");
  await expect(marker(page, DRV_OK)).toBeVisible();
  const first = await span(page);
  await box(page).focus();
  await page.keyboard.press("+");
  await expect.poll(() => span(page)).toBeLessThan(first);
  await page.keyboard.press("-");
  await expect.poll(() => span(page)).toBeCloseTo(first, 0);
  const view = await box(page).getAttribute("data-view");
  await page.keyboard.press("ArrowRight");
  await expect(box(page)).not.toHaveAttribute("data-view", view!);
  await page.getByRole("button", { name: fr.zoomIn, exact: true }).press("Enter");
  await expect.poll(() => span(page)).toBeLessThan(first);
  await page.getByRole("button", { name: fr.fit }).press("Enter");
  await expect.poll(() => span(page)).toBeCloseTo(first, 0);
  await box(page).hover({ position: { x: 20, y: 20 } });
  await page.mouse.wheel(0, -300);
  await page.waitForTimeout(200);
  expect(await span(page)).toBeCloseTo(first, 0);
  await marker(page, DRV_OK).press("Enter");
  await expect(marker(page, DRV_OK)).toHaveAttribute("aria-pressed", "true");
  await expect(chosen(page)).toContainText("Sami T.");
  // The list selects too, and centers him.
  await chosen(page).getByRole("button", { name: fr.driver.close }).press("Enter");
  await expect(chosen(page)).toHaveCount(0);
  await page
    .getByRole("list", { name: fr.onDutyTitle })
    .getByRole("button", { name: /Yassine/ })
    .click();
  await expect(chosen(page)).toContainText("Yassine H.");
  await expect
    .poll(async () => {
      const a = (await marker(page, DRV_LOST).boundingBox())!;
      const b = (await box(page).boundingBox())!;
      return Math.abs(a.x + a.width / 2 - (b.x + b.width / 2));
    })
    .toBeLessThan(3);
});

test("BO-02 DR07 a driver on a run with an old point shows both states, once each", async ({
  page,
}) => {
  const old = {
    ...M_RUN,
    position: { ...M_RUN.position!, at: "2026-12-18T09:48:00Z", lost: true },
  };
  await setup(page, { map: ok(dispatchMap({ drivers: [old] })) });
  await page.goto("/fr/dispatch");
  const lost = "Position perdue, vue il y a 12 min";
  await expect(marker(page, DRV_OK)).toHaveAccessibleName(`Sami T., En course, ${lost}`);
  await expect(marker(page, DRV_OK).locator("[data-state=onRun][data-lost]")).toBeVisible();
  const row = page.getByRole("list", { name: fr.onDutyTitle }).getByRole("button");
  await marker(page, DRV_OK).click();
  for (const place of [row, chosen(page)]) {
    await expect(place).toContainText("En course");
    expect((await place.innerText()).split(lost)).toHaveLength(2);
    expect((await place.innerText()).match(/Position perdue/g)).toHaveLength(1);
  }
});

// The ids run against the names: the cluster marker goes by the lowest id, the lists by name.
const crowd = Array.from({ length: 30 }, (_, i) => ({
  ...M_FREE,
  driver_id: `5f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b4${String(29 - i).padStart(3, "0")}`,
  name: `Livreur ${String(i + 1).padStart(2, "0")}`,
  state: (["free", "onRun", "offered"] as const)[i % 3]!,
}));
const FIRST = crowd[29]!.driver_id;

/** These markers of the map (all by default) lie inside its box, and the page does not scroll sideways. */
async function insideBox(page: Page, markers = "button") {
  const frame = (await box(page).boundingBox())!;
  for (const button of await box(page).locator(markers).all()) {
    const b = (await button.boundingBox())!;
    expect(b.x).toBeGreaterThanOrEqual(frame.x - 0.5);
    expect(b.y).toBeGreaterThanOrEqual(frame.y - 0.5);
    expect(b.x + b.width).toBeLessThanOrEqual(frame.x + frame.width + 0.5);
    expect(b.y + b.height).toBeLessThanOrEqual(frame.y + frame.height + 0.5);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
}

for (const viewport of VIEWPORTS) {
  test(`BO-02 DR07 30 drivers at one place at ${viewport.width}px: one cluster, its members listed, none outside the box`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    // One more driver to the south-west: the crowd is then the point nearest the zoom buttons.
    const apart = { ...M_RUN, position: { ...M_RUN.position!, lat: 36.78, lng: 10.12 } };
    await setup(page, { map: ok(dispatchMap({ drivers: [...crowd, apart], rides: [] })) });
    await page.goto("/fr/dispatch");
    const cluster = box(page).locator("button[data-cluster]");
    await expect(cluster).toHaveAccessibleName(
      "30 livreurs ici : Livreur 01, Livreur 02, Livreur 03 et 27 autres",
    );
    await expect(box(page).locator("button")).toHaveCount(2);
    await insideBox(page);
    await shot(page, `fr-${viewport.width}-crowd`);
    await checkPage(page, LOCALES[0]);
    const before = await span(page);
    await cluster.press("Enter");
    await expect.poll(() => span(page)).toBeLessThan(before);
    const list = page.getByRole("region", { name: "30 livreurs au même endroit" });
    await expect(list.getByRole("listitem")).toHaveCount(30);
    await expect(list.getByRole("button", { name: /Livreur 01/ })).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(chosen(page)).toContainText("Livreur 02");
    // The selected driver is drawn on his own; the 29 others stay one marker, beside him.
    await expect(marker(page, crowd[1]!.driver_id)).toHaveAttribute("aria-pressed", "true");
    await expect(cluster).toHaveAccessibleName(/^29 livreurs ici/);
    // Zoomed on the crowd, the driver far away is off the box: the crowd's two markers are not.
    await insideBox(page, "button[data-cluster], button[aria-pressed=true]");
    await checkPage(page, LOCALES[0]);
    await cluster.click({ trial: true });
    // Closing the card: the focus returns to his row, his marker being in the cluster again.
    await chosen(page).getByRole("button", { name: fr.driver.close }).press("Enter");
    await expect(list.getByRole("button", { name: /Livreur 02/ })).toBeFocused();
    await list.getByRole("button", { name: fr.clusterClose }).press("Enter");
    await expect(list).toHaveCount(0);
    await expect(cluster).toBeFocused();
    expect(FIRST).toBe(await cluster.getAttribute("data-cluster"));
  });
}

test("BO-02 DR07 closing the driver card by keyboard gives the focus back to his marker, or to the map", async ({
  page,
}) => {
  await setup(page);
  await page.goto("/fr/dispatch");
  await marker(page, DRV_OK).press("Enter");
  const close = chosen(page).getByRole("button", { name: fr.driver.close });
  await close.press("Enter");
  await expect(marker(page, DRV_OK)).toBeFocused();
  // With no marker (no position), his row takes it.
  const row = page
    .getByRole("list", { name: fr.onDutyTitle })
    .getByRole("button", { name: /Nizar/ });
  await row.click();
  await close.press("Enter");
  await expect(row).toBeFocused();
});

test("BO-02 DR07 the browser's Back to another order drops the chosen driver and shows that order", async ({
  page,
}) => {
  await setup(page);
  await page.goto("/fr/dispatch");
  await page.getByRole("button", { name: /FG-7K4M-2QXP/ }).click();
  await expect(page).toHaveURL(new RegExp(ORD_1));
  await marker(page, DRV_OK).click();
  await expect(chosen(page)).toBeVisible();
  await page.goBack();
  await expect(chosen(page)).toHaveCount(0);
  await expect(page.getByTestId("map-route")).toHaveCount(0);
  await page.goForward();
  await expect(page.getByTestId("map-route")).toHaveCount(1);
  await expect(chosen(page)).toHaveCount(0);
});

test.describe("touch", () => {
  test.use({ viewport: VIEWPORTS[1], hasTouch: true, isMobile: true });

  test("BO-02 DR07 one finger scrolls the page until the map is tapped, then pans it both ways", async ({
    page,
  }) => {
    await setup(page);
    await page.goto("/fr/dispatch");
    await expect(marker(page, DRV_OK)).toBeVisible();
    await box(page).scrollIntoViewIfNeeded();
    const cdp = await page.context().newCDPSession(page);
    const swipeUp = async () => {
      const b = (await box(page).boundingBox())!;
      const x = b.x + 30;
      const y = b.y + b.height - 30;
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x, y }],
      });
      for (let i = 1; i <= 8; i++)
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y: y - i * 20 }],
        });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.waitForTimeout(500);
    };
    const scrolled = () => page.evaluate(() => scrollY);
    await expect(box(page)).toHaveCSS("touch-action", "pan-y");
    const view = await box(page).getAttribute("data-view");
    const top = await scrolled();
    await swipeUp();
    expect(await scrolled()).toBeGreaterThan(top);
    await expect(box(page)).toHaveAttribute("data-view", view!);

    await box(page).scrollIntoViewIfNeeded();
    await box(page).tap({ position: { x: 30, y: 30 } });
    await expect(box(page)).toHaveCSS("touch-action", "none");
    const still = await scrolled();
    await swipeUp();
    expect(await scrolled()).toBe(still);
    await expect(box(page)).not.toHaveAttribute("data-view", view!);

    await page.getByRole("heading", { name: fr.title, exact: true }).tap();
    await expect(box(page)).toHaveCSS("touch-action", "pan-y");
  });
});

test("BO-02 DR07 answers slower than the events still reach the screen, and an older one never replaces a newer one", async ({
  page,
}) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => {
    sockets.push(ws);
  });
  await setup(page);
  // Read n puts Sami T. alone, named after it. The first is quick; the others are slower than the events, the third slowest of all.
  let reads = 0;
  const slow = 1500;
  await page.route("**/v1/dispatch/map", async (route) => {
    const n = reads++;
    await new Promise((done) => setTimeout(done, n === 0 ? 0 : n === 2 ? 6000 : slow));
    await route.fulfill({ json: dispatchMap({ drivers: [{ ...M_RUN, name: `Lecture ${n}` }] }) });
  });
  await page.goto("/fr/dispatch");
  const list = page.getByRole("list", { name: fr.onDutyTitle });
  await expect(list).toContainText("Lecture 0");
  await expect.poll(() => sockets.length).toBe(1);
  const at = "2026-12-18T10:00:10Z";
  sockets[0]!.send(JSON.stringify({ type: "ready", at, heartbeat_seconds: 25 }));
  let id = 0;
  const send = () =>
    sockets[0]!.send(
      JSON.stringify({
        type: "event",
        id: `00000000-0000-4000-8000-${String(++id).padStart(12, "0")}`,
        name: "driver.position",
        at,
        data: { driver_id: DRV_OK, on_duty: true },
      }),
    );
  const events = setInterval(send, 600);
  try {
    // A newer read is always in flight, and the screen still moves on.
    await expect(list).toContainText(/Lecture [1-9]/, { timeout: 5000 });
    await expect(list).toContainText(/Lecture ([4-9]|\d\d)/, { timeout: 10000 });
  } finally {
    clearInterval(events);
  }
  // Read 2 answers long after later ones: it never shows.
  await page.waitForTimeout(6500);
  await expect(list).not.toContainText("Lecture 2");
});
