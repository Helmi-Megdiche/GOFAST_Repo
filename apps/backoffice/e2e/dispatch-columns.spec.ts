import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import { LOCALES, checkPage, fakeApi, me } from "./helpers";
import {
  CASH_DRIVERS,
  CHOICES,
  DRIVERS,
  DRV_OK,
  ITEM_1,
  ITEM_2,
  ITEM_AGAIN,
  ITEM_HELD,
  ORD_1,
  ORD_2,
  OVER_CASH,
  PAUSE,
  assignment,
  queue,
} from "./dispatch-fixtures";
import { ZONES, dispatchMap } from "./dispatch-map-fixtures";

// BO-06 BO-07 DR07 DR08 (A06): the dispatch screen in three columns, beside the present one. Same /v1 as dispatch.spec.ts.

const fr = messages.fr.backoffice.dispatch;
const ok = (body: unknown) => ({ status: 200, body });
const KEY = "fg.backoffice.dispatchView";

const setup = async (
  page: Page,
  over: Parameters<typeof fakeApi>[1] = {},
  view: "columns" | null = "columns",
) => {
  if (view)
    await page.addInitScript(([k, v]) => window.localStorage.setItem(k!, v!), [KEY, view] as const);
  return fakeApi(page, {
    me: me("logistics"),
    queue: ok(queue()),
    drivers: ok(DRIVERS),
    map: ok(dispatchMap()),
    zones: ok(ZONES),
    ...over,
  });
};
/** Many orders, so the queue has to scroll. */
const MANY = queue(
  Array.from({ length: 14 }, (_, i) => ({
    ...ITEM_2,
    order_id: `6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b9${String(i).padStart(3, "0")}`,
    tracking_number: `FG-TEST-${String(i).padStart(4, "0")}`,
  })),
);
const row = (page: Page, code: string) => page.locator("[data-row]").filter({ hasText: code });
const suggestions = (page: Page) => page.getByRole("region", { name: fr.suggestions.title });
const drivers = (page: Page) => page.getByRole("list", { name: fr.drivers.list });
const driver = (page: Page, name: string) =>
  drivers(page)
    .getByRole("listitem")
    .filter({ has: page.getByText(name, { exact: true }) })
    .first();
const toNew = (page: Page) => page.getByRole("button", { name: fr.view.try });
const toOld = (page: Page) => page.getByRole("button", { name: fr.view.back });
const posts = (api: Awaited<ReturnType<typeof fakeApi>>) =>
  api.calls.filter((c) => c.method === "POST" && c.path === "/v1/dispatch/assignments");
/** The buttons and links of the page drawn with the fill of the primary button. */
const filled = (page: Page) =>
  page
    .locator("main :is(button, a)")
    .evaluateAll((all) =>
      all
        .filter((el) => el.classList.contains("bg-orange") && !el.matches(":disabled"))
        .map((el) => el.getAttribute("aria-label") ?? el.textContent ?? ""),
    );

test("BO-06 A06 the switch: the present view by default, the columns once chosen, kept on the device", async ({
  page,
}) => {
  await setup(page, {}, null);
  await page.goto(`/fr/dispatch?order=${ORD_1}`);
  const table = page.getByRole("table", { name: fr.queue.caption });
  await expect(table).toBeVisible();
  await toNew(page).click();
  await expect(toOld(page)).toBeFocused();
  await expect(table).toHaveCount(0);
  await expect(row(page, "FG-7K4M-2QXP")).toHaveAttribute("aria-pressed", "true");
  await expect(page).toHaveURL(new RegExp(`/fr/dispatch\\?order=${ORD_1}$`));
  await page.reload();
  await expect(toOld(page)).toBeVisible();
  await expect(table).toHaveCount(0);
  await toOld(page).click();
  await expect(table).toBeVisible();
  await page.reload();
  await expect(toNew(page)).toBeVisible();
});

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
  for (const [width, height] of [
    [1440, 900],
    [1280, 800],
    [768, 1024],
    [360, 800],
  ] as const) {
    test(`BO-06 DR07 A06 columns in ${locale.code} at ${width}px: axe, no sideways scroll`, async ({
      page,
    }) => {
      const m = messages[locale.code].backoffice.dispatch;
      await page.setViewportSize({ width, height });
      const api = await setup(page, {
        queue: ok(queue([ITEM_1, ITEM_2, ITEM_AGAIN, ITEM_HELD])),
        drivers: ok(CASH_DRIVERS),
      });
      await page.goto(`/${locale.code}/dispatch?order=${ORD_1}`);
      await expect(page.getByRole("list", { name: m.drivers.list })).toContainText("Sami T.");
      if (width >= 1200) await expect(page.getByTestId("dispatch-map")).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("BO-06 A06 at 1280 x 800 three columns are in view, the page does not scroll, the queue does", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await setup(page, { queue: ok(MANY) });
  await page.goto("/fr/dispatch");
  await expect(page.getByTestId("dispatch-map")).toBeVisible();
  for (const column of [
    page.getByRole("region", { name: fr.queue.title }),
    page.getByRole("region", { name: fr.map.title }),
    suggestions(page),
  ]) {
    const box = (await column.boundingBox())!;
    expect(box.y).toBeLessThan(200);
    expect(box.y + box.height).toBeLessThanOrEqual(800);
    expect(box.height).toBeGreaterThan(500);
  }
  const scrolls = await page.evaluate(() => {
    const main = document.querySelector("main")!;
    return [
      document.documentElement.scrollHeight - window.innerHeight,
      main.scrollHeight - main.clientHeight,
    ];
  });
  expect(scrolls).toEqual([0, 0]);
  const list = page.getByRole("list", { name: fr.queue.caption });
  expect(await list.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
  const first = (await row(page, "FG-TEST-0000").boundingBox())!;
  expect(first.height).toBeGreaterThanOrEqual(72);
});

test("BO-06 A06 below 1200 px the map folds behind a button", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await setup(page);
  await page.goto("/fr/dispatch");
  await expect(row(page, "FG-7K4M-2QXP")).toBeVisible();
  await expect(page.getByTestId("dispatch-map")).toHaveCount(0);
  await page.getByRole("button", { name: fr.map.show }).click();
  await expect(page.getByTestId("dispatch-map")).toBeVisible();
  await page.getByRole("button", { name: fr.map.hide }).click();
  await expect(page.getByTestId("dispatch-map")).toHaveCount(0);
});

test("BO-06 A06 the map and its code wait for the first answer of the queue", async ({ page }) => {
  const api = await setup(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/v1/dispatch/queue*", async (route) => {
    await held;
    await route.fallback();
  });
  const chunks: string[] = [];
  page.on("request", (r) => void (r.url().includes("/_next/static/") && chunks.push(r.url())));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/fr/dispatch");
  const map = page.getByRole("region", { name: fr.map.title });
  await expect(page.getByRole("heading", { name: fr.map.title })).toBeVisible();
  // The reads of the map have answered: only the queue is still missing.
  await expect
    .poll(() => api.calls.filter((c) => /dispatch\/(map|zones)/.test(c.path)).length)
    .toBe(2);
  await expect(page.getByTestId("dispatch-map")).toHaveCount(0);
  const before = chunks.length;
  const box = await page.locator('section[aria-busy="true"]').boundingBox();
  release();
  await expect(page.getByTestId("dispatch-map")).toBeVisible();
  expect(chunks.length).toBeGreaterThan(before);
  // The card takes the box its placeholder held.
  const after = await map.boundingBox();
  expect([after?.x, after?.width, after?.height]).toEqual([box?.x, box?.width, box?.height]);
});

test("BO-06 A06 a filter that reads the queue again keeps the map and its zoom", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setup(page);
  await page.goto("/fr/dispatch");
  const map = page.getByTestId("dispatch-map");
  await expect(map).toHaveAttribute("data-view", /./);
  const first = await map.getAttribute("data-view");
  await page.getByRole("button", { name: fr.map.zoomIn, exact: true }).click();
  await expect(map).not.toHaveAttribute("data-view", first!);
  const zoomed = await map.getAttribute("data-view");
  await page.getByLabel(fr.filters.service, { exact: true }).selectOption("express");
  await expect(page).toHaveURL(/service=express/);
  await expect(row(page, "FG-7K4M-2QXP")).toBeVisible();
  await expect(map).toHaveAttribute("data-view", zoomed!);
});

test("BO-06 A06 on one column a click on an order goes to its drivers", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await setup(page);
  await page.goto("/fr/dispatch");
  await row(page, "FG-7K4M-2QXP").click();
  await expect(suggestions(page)).toBeFocused();
  await expect(drivers(page)).toBeVisible();
});

test("BO-06 A06 one filled orange button: the offer to the first driver, then the confirm", async ({
  page,
}) => {
  await setup(page, {
    queue: ok(queue([ITEM_1, ITEM_2], { auto_dispatch_pause: PAUSE })),
    drivers: ok(CASH_DRIVERS),
  });
  await page.goto(`/fr/dispatch?order=${ORD_1}`);
  await expect(drivers(page)).toBeVisible();
  await expect(driver(page, "Nizar B.")).toContainText(fr.suggestions.first);
  expect(await filled(page)).toEqual(["Proposer à Nizar B."]);
  await driver(page, "Nizar B.").getByRole("button", { name: "Proposer à Nizar B." }).click();
  await expect(page.getByRole("region", { name: fr.confirm.titleOffer })).toBeInViewport();
  expect(await filled(page)).toEqual([fr.confirm.confirm]);
});

test("BO-06 R302 R305 the first driver is open with facts; the others fold theirs; refused last", async ({
  page,
}) => {
  await setup(page);
  await page.goto(`/fr/dispatch?order=${ORD_1}`);
  await expect(
    drivers(page).getByRole("listitem").filter({ hasText: fr.suggestions.details }),
  ).toHaveCount(4);
  const items = drivers(page).locator(":scope > li");
  await expect(items).toHaveText([/Sami T\./, /Mehdi K\./, /Nizar B\./, /Ali R\./]);
  await expect(items.nth(0)).toContainText("0 mission en cours");
  await expect(items.nth(1)).toContainText(fr.suggestions.toCall);
  await expect(items.nth(1).getByRole("link", { name: "Appeler Mehdi K." })).toHaveAttribute(
    "href",
    "tel:+21650333444",
  );
  await expect(items.nth(3)).toContainText(fr.reasons.offDuty);
  await expect(items.nth(3).getByRole("button", { name: /Proposer|par téléphone/ })).toHaveCount(0);
  await expect(items.nth(0)).not.toContainText("Dernière activité");
  const details = items.nth(0).getByRole("button", { name: "Détails : Sami T." });
  await details.click();
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(items.nth(0)).toContainText("Dernière activité");
  await expect(items.nth(0)).toContainText(fr.drivers.vehicleNote);
  await expect(items.nth(0)).toContainText("+216 20 111 222");
});

test("BO-06 A06 the arrows move in the queue, Enter opens and goes to the suggestions", async ({
  page,
}) => {
  const api = await setup(page, { queue: ok(queue([ITEM_1, ITEM_2, ITEM_AGAIN])) });
  await page.goto("/fr/dispatch");
  const rows = page.locator("[data-row]");
  await expect(rows).toHaveCount(3);
  await expect(page.locator('[data-row][tabindex="0"]')).toHaveCount(1);
  await rows.nth(0).focus();
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press("End");
  await expect(rows.nth(2)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(2)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(rows.nth(1)).toBeFocused();
  // Moving opens nothing.
  expect(api.calls.filter((c) => c.path === "/v1/dispatch/drivers")).toEqual([]);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`order=${ORD_2}`));
  await expect(suggestions(page)).toBeFocused();
  await expect(rows.nth(1)).toHaveAttribute("aria-pressed", "true");
});

test("BO-06 A06 a click opens an order and leaves the focus on its row", async ({ page }) => {
  await setup(page);
  await page.goto("/fr/dispatch");
  await row(page, "FG-3WNA-9TZD").click();
  await expect(drivers(page)).toBeVisible();
  await expect(row(page, "FG-3WNA-9TZD")).toBeFocused();
});

for (const via of ["app", "phone"] as const) {
  test(`BO-06 BO-07 DR08 A06 assign ${via === "app" ? "through the app" : "by phone"}, through the confirm step`, async ({
    page,
  }) => {
    const api = await setup(page, {
      assign: { status: 201, body: assignment(DRV_OK, via) },
    });
    await page.goto(`/fr/dispatch?order=${ORD_1}`);
    await driver(page, "Sami T.")
      .getByRole("button", {
        name: via === "app" ? "Proposer à Sami T." : "Affecté par téléphone : Sami T.",
      })
      .click();
    const step = page.getByRole("region", {
      name: via === "app" ? fr.confirm.titleOffer : fr.confirm.titlePhone,
    });
    await expect(step.getByRole("button", { name: fr.confirm.cancel })).toBeFocused();
    expect(posts(api)).toEqual([]);
    await step.getByRole("button", { name: fr.confirm.confirm }).click();
    await expect(page.locator('main [aria-live="polite"]')).toBeFocused();
    await expect(page.locator('main [aria-live="polite"]')).toContainText("Sami T.");
    expect(posts(api).map((c) => c.body)).toEqual([{ order_id: ORD_1, driver_id: DRV_OK, via }]);
    await expect(page).not.toHaveURL(/order=/);
  });
}

test("BO-06 A06 cancel closes the confirm step and gives the focus back to the column", async ({
  page,
}) => {
  await setup(page);
  await page.goto(`/fr/dispatch?order=${ORD_1}`);
  await page.getByRole("button", { name: "Proposer à Sami T." }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: fr.confirm.titleOffer })).toHaveCount(0);
  await expect(suggestions(page)).toBeFocused();
});

test("T14 R304 D8 A06 columns: the approval over the ceiling, with its figures and reason", async ({
  page,
}) => {
  const api = await setup(page, {
    drivers: ok(CASH_DRIVERS),
    assign: { status: 201, body: { ...assignment(DRV_OK, "app"), cash_approved: true } },
  });
  await page.goto(`/fr/dispatch?order=${ORD_1}`);
  const sami = driver(page, "Sami T.");
  await expect(sami.getByRole("group", { name: fr.drivers.cash.label })).toContainText(
    /428[,\s]500/,
  );
  await sami.getByRole("button", { name: "Approuver et proposer à Sami T." }).click();
  const step = page.getByRole("region", { name: fr.confirm.titleApproval });
  await step.getByRole("textbox").fill("Client régulier");
  await step.getByRole("button", { name: fr.confirm.approve }).click();
  await expect.poll(() => posts(api).length).toBe(1);
  expect(posts(api)[0]!.body).toEqual({
    order_id: ORD_1,
    driver_id: DRV_OK,
    via: "app",
    cash_approval: {
      reason: "Client régulier",
      total_millimes:
        OVER_CASH.held_millimes + OVER_CASH.committed_millimes + OVER_CASH.to_collect_millimes,
    },
  });
});

test("T14 R304 D8 A06 columns: operations reads the note and gets no approval button", async ({
  page,
}) => {
  await setup(page, { me: me("operations"), drivers: ok(CASH_DRIVERS) });
  await page.goto(`/fr/dispatch?order=${ORD_1}`);
  await expect(driver(page, "Sami T.")).toContainText(fr.drivers.managerOnly);
  await expect(drivers(page).getByRole("button", { name: /Approuver/ })).toHaveCount(0);
});

test("DR07 DR08 A06 the Agt sees the queue and the map: no driver read, no button on a row, no phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = await setup(page, { me: me("agent") });
  await page.goto(`/fr/dispatch?order=${ORD_1}`);
  await expect(page.locator(`button[data-driver="${DRV_OK}"]`)).toBeVisible();
  await expect(page.getByRole("list", { name: fr.queue.caption })).toContainText("FG-7K4M-2QXP");
  await expect(page.locator("[data-row]")).toHaveCount(0);
  await expect(page.getByText(fr.drivers.agentNote)).toBeVisible();
  expect(await page.locator("main").innerHTML()).not.toMatch(/\+216|tel:/);
  expect(api.calls.filter((c) => c.path === "/v1/dispatch/drivers")).toEqual([]);
});

test("BO-06 A06 a live read appends an order, keeps the focus, and gives it to a neighbour when the row goes", async ({
  page,
}) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => void sockets.push(ws));
  let items = [ITEM_1, ITEM_2];
  await setup(page, { queue: () => ok(queue(items)) });
  await page.goto("/fr/dispatch");
  await expect(page.locator("[data-row]")).toHaveCount(2);
  await expect.poll(() => sockets.length).toBeGreaterThan(0);
  const at = "2026-12-18T10:00:00Z";
  let n = 0;
  const changed = () =>
    sockets.at(-1)!.send(
      JSON.stringify({
        type: "event",
        id: `00000000-0000-4000-8000-00000000000${++n}`,
        name: "order.status",
        at,
        data: {},
      }),
    );
  sockets.at(-1)!.send(JSON.stringify({ type: "ready", at, heartbeat_seconds: 25 }));
  await row(page, "FG-3WNA-9TZD").focus();
  items = [ITEM_1, ITEM_2, ITEM_AGAIN];
  changed();
  await expect(page.locator("[data-row]")).toHaveCount(3);
  await expect(row(page, "FG-3WNA-9TZD")).toBeFocused();
  items = [ITEM_1, ITEM_AGAIN];
  changed();
  await expect(page.locator("[data-row]")).toHaveCount(2);
  await expect(row(page, "FG-5HRC-4MVD")).toBeFocused();
});

test("BO-06 A06 without an order the column lists the drivers on duty; and says to choose one", async ({
  page,
}) => {
  await setup(page);
  await page.goto("/fr/dispatch");
  await expect(suggestions(page).getByRole("list", { name: fr.map.onDutyTitle })).toContainText(
    "Sami T.",
  );
  await expect(suggestions(page)).toContainText(fr.drivers.prompt);
});

test("DR07 BO-15 A06 columns: the unanswered offers and the automatic choices are in the third column", async ({
  page,
}) => {
  const offer = {
    mission_id: "8a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b6001",
    order_id: ORD_1,
    tracking_number: "FG-5QHD-8VNB",
    kind: "delivery",
    driver_name: "Sami T.",
    offered_at: "2026-12-14T07:00:00Z",
    expires_at: null,
  };
  await setup(page, {
    handlers: [
      (call) =>
        call.path === "/v1/dispatch/offers"
          ? { status: 200, body: { items: [offer], next_cursor: null } }
          : call.path === "/v1/dispatch/choices"
            ? { status: 200, body: { items: CHOICES } }
            : undefined,
    ],
  });
  await page.goto(`/fr/dispatch?order=${ORD_1}`);
  const column = suggestions(page);
  await expect(column.getByRole("region", { name: fr.offers.title }).first()).toContainText(
    "FG-5QHD-8VNB",
  );
  await expect(column.getByRole("heading", { name: fr.choices.title })).toBeVisible();
});

/** Cuts the chunk that holds the map's drawing until `back` is called; `asked` counts the requests for it. */
const cutMapChunk = async (page: Page) => {
  let down = true;
  let asked = 0;
  await page.route("**/_next/static/chunks/*.js", async (route) => {
    const response = await route.fetch();
    if (!(await response.text()).includes("dispatch-map-help")) return route.fulfill({ response });
    asked += 1;
    return down ? route.abort("connectionfailed") : route.fulfill({ response });
  });
  return { asked: () => asked, back: () => void (down = false) };
};

for (const view of ["columns", null] as const) {
  test(`BO-07 A06 ${view ?? "present"} view: the map's code does not arrive, the map fails alone and loads again`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const api = await setup(
      page,
      { assign: { status: 201, body: assignment(DRV_OK, "app") } },
      view,
    );
    const chunk = await cutMapChunk(page);
    await page.goto(`/fr/dispatch?order=${ORD_1}`);
    const map = page.getByRole("region", { name: fr.map.title });
    await expect(map.getByRole("alert")).toContainText(fr.map.error);
    await page.getByRole("button", { name: "Proposer à Sami T." }).click();
    await page.getByRole("button", { name: fr.confirm.confirm }).click();
    await expect(page.locator('main [aria-live="polite"]')).toContainText("Sami T.");
    expect(posts(api)).toHaveLength(1);
    // One failure offers the retry alone; a retry that fails too also says to reload the page.
    await expect(map).not.toContainText(fr.map.reload);
    const first = chunk.asked();
    await map.getByRole("button", { name: fr.map.retry }).click();
    await expect.poll(chunk.asked).toBeGreaterThan(first);
    await expect(map.getByRole("alert")).toContainText(fr.map.reload);
    const before = chunk.asked();
    chunk.back();
    await map.getByRole("button", { name: fr.map.retry }).click();
    await expect(page.getByTestId("dispatch-map")).toBeVisible();
    expect(chunk.asked()).toBeGreaterThan(before);
  });
}

test("BO-06 R304 A06 at 1280 x 800 the approval step is read from its start", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await setup(page, { drivers: ok(CASH_DRIVERS) });
  await page.goto(`/fr/dispatch?order=${ORD_1}`);
  await page
    .getByRole("button", { name: fr.drivers.approveOfferAria.replace("{name}", "Sami T.") })
    .click();
  const step = page.getByRole("region", { name: fr.confirm.titleApproval });
  await expect(step.getByRole("button", { name: fr.confirm.cancel })).toBeFocused();
  await expect(step.getByRole("heading", { name: fr.confirm.titleApproval })).toBeInViewport({
    ratio: 1,
  });
});

test("BO-06 R304 A06 the first driver's cash is the total with this mission, against the ceiling", async ({
  page,
}) => {
  const cash = { ...OVER_CASH, held_millimes: 100_000, committed_millimes: 250_000 };
  await setup(page, { drivers: ok({ items: [{ ...DRIVERS.items[0]!, cash }] }) });
  await page.goto(`/fr/dispatch?order=${ORD_1}`);
  await expect(driver(page, "Sami T.")).toContainText(
    /avec cette mission 398,500\s*TND, plafond 400,000\s*TND/,
  );
});

for (const [width, height] of [
  [360, 800],
  [768, 1024],
] as const) {
  test(`BO-06 A06 at ${width}px the notice stands under the head, the page stays at the top`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await setup(page, {
      queue: ok(MANY),
      assign: { status: 201, body: assignment(DRV_OK, "app") },
    });
    await page.goto(`/fr/dispatch?order=${MANY.items[0]!.order_id}`);
    await page.getByRole("button", { name: "Proposer à Sami T." }).click();
    await page.getByRole("button", { name: fr.confirm.confirm }).click();
    const notice = page.locator('main [aria-live="polite"]');
    await expect(notice).toContainText("Sami T.");
    await expect(notice).toBeFocused();
    await expect(notice).toBeInViewport({ ratio: 1 });
    const bottom = async (selector: string) => {
      const box = (await page.locator(selector).boundingBox())!;
      return box.y + box.height;
    };
    const top = (await notice.boundingBox())!.y;
    const head = await bottom("[data-dispatch-head]");
    expect(top).toBeGreaterThanOrEqual(head);
    expect(top - head).toBeLessThan(24);
  });
}

test("BO-06 DR08 A06 a lost answer, a change of view, then the retry: the same key and body", async ({
  page,
}) => {
  const api = await setup(page, {
    assign: (n) => (n === 0 ? "abort" : { status: 201, body: assignment(DRV_OK, "app") }),
  });
  await page.goto(`/fr/dispatch?order=${ORD_1}`);
  await page.getByRole("button", { name: "Proposer à Sami T." }).click();
  await page.getByRole("button", { name: fr.confirm.confirm }).click();
  const step = page.getByRole("region", { name: fr.confirm.titleOffer });
  await expect(step).toContainText(fr.refusals.unavailable);
  await toOld(page).click();
  await page.getByRole("button", { name: fr.confirm.retry }).click();
  await expect(page.locator('main [aria-live="polite"]')).toContainText("Sami T.");
  const sent = posts(api);
  expect(sent).toHaveLength(2);
  expect(sent[0]?.headers["idempotency-key"]).toBeDefined();
  expect(sent[1]?.headers["idempotency-key"]).toBe(sent[0]?.headers["idempotency-key"]);
  expect(sent[1]?.body).toEqual(sent[0]?.body);
});

test("BO-06 A06 columns in en at 1280px: axe, no sideways scroll", async ({ page }) => {
  const en = LOCALES.find((l) => l.code === "en")!;
  const m = messages.en.backoffice.dispatch;
  await page.setViewportSize({ width: 1280, height: 800 });
  const api = await setup(page, {
    queue: ok(queue([ITEM_1, ITEM_2, ITEM_AGAIN, ITEM_HELD])),
    drivers: ok(CASH_DRIVERS),
  });
  await page.goto(`/en/dispatch?order=${ORD_1}`);
  await expect(page.getByRole("list", { name: m.drivers.list })).toContainText("Sami T.");
  await expect(page.getByTestId("dispatch-map")).toBeVisible();
  await checkPage(page, en);
  expect(api.unexpected).toEqual([]);
});

for (const view of ["columns", null] as const) {
  for (const [width, height] of [
    [1280, 800],
    [360, 800],
  ] as const) {
    test(`BO-07 DR08 A06 ${view ?? "present"} view at ${width}px: a lost answer is said once, in the step, above its buttons`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      const api = await setup(
        page,
        { assign: (n) => (n === 0 ? "abort" : { status: 201, body: assignment(DRV_OK, "app") }) },
        view,
      );
      await page.goto(`/fr/dispatch?order=${ORD_1}`);
      await page.getByRole("button", { name: "Proposer à Sami T." }).click();
      const step = page.getByRole("region", { name: fr.confirm.titleOffer });
      await step.getByRole("button", { name: fr.confirm.confirm }).click();
      const error = step.getByRole("alert");
      await expect(error).toHaveText(fr.refusals.unavailable);
      await expect(error).toBeInViewport({ ratio: 1 });
      // Once in the page: the notice stays empty, so a screen reader hears it once.
      await expect(page.locator("main").getByText(fr.refusals.unavailable)).toHaveCount(1);
      await expect(page.locator('main [aria-live="polite"]')).toBeEmpty();
      const retry = step.getByRole("button", { name: fr.confirm.retry });
      await expect(retry).toBeFocused();
      const box = (await error.boundingBox())!;
      expect(box.y + box.height).toBeLessThanOrEqual((await retry.boundingBox())!.y);
      await retry.click();
      await expect(page.locator('main [aria-live="polite"]')).toContainText("Sami T.");
      await expect(step).toHaveCount(0);
      expect(posts(api)).toHaveLength(2);
    });
  }
}

for (const [change, after] of [
  ["leaves the queue", [ITEM_2]],
  ["changes leg", [{ ...ITEM_1, leg: "delivery" as const }, ITEM_2]],
] as const) {
  test(`BO-07 A06 the order ${change} under a lost answer: the step closes, the notice says which`, async ({
    page,
  }) => {
    const sockets: WebSocketRoute[] = [];
    await page.routeWebSocket("**/v1/live", (ws) => void sockets.push(ws));
    let items = [ITEM_1, ITEM_2];
    await setup(page, { queue: () => ok(queue(items)), assign: () => "abort" });
    await page.goto(`/fr/dispatch?order=${ORD_1}`);
    await expect.poll(() => sockets.length).toBeGreaterThan(0);
    const at = "2026-12-18T10:00:00Z";
    sockets.at(-1)!.send(JSON.stringify({ type: "ready", at, heartbeat_seconds: 25 }));
    await page.getByRole("button", { name: "Proposer à Sami T." }).click();
    await page.getByRole("button", { name: fr.confirm.confirm }).click();
    const step = page.getByRole("region", { name: fr.confirm.titleOffer });
    await expect(step).toContainText(fr.refusals.unavailable);
    items = [...after];
    sockets.at(-1)!.send(
      JSON.stringify({
        type: "event",
        id: "00000000-0000-4000-8000-000000000001",
        name: "order.status",
        at,
        data: {},
      }),
    );
    await expect(step).toHaveCount(0);
    await expect(page.locator('main [aria-live="polite"]')).toContainText(fr.refusals.unavailable);
    await expect(page.locator('main [aria-live="polite"]')).toContainText("FG-7K4M-2QXP");
  });
}

const CODE_2 = "FG-3WNA-9TZD";
/** Order A by its address, then order B by its row: the browser's Back returns to A. */
const openSecond = async (page: Page, view: "columns" | null) => {
  await page.goto(`/fr/dispatch?order=${ORD_1}`);
  await expect(page.getByRole("button", { name: "Proposer à Sami T." })).toBeVisible();
  if (view) await row(page, CODE_2).click();
  else
    await page.getByRole("row").filter({ hasText: CODE_2 }).locator("button[aria-pressed]").click();
  await expect(page).toHaveURL(new RegExp(`order=${ORD_2}`));
  await page.getByRole("button", { name: "Proposer à Sami T." }).click();
};
const offerStep = (page: Page) => page.getByRole("region", { name: fr.confirm.titleOffer });
const said = (page: Page) => page.locator('main [aria-live="polite"]');
const reads = (api: Awaited<ReturnType<typeof fakeApi>>, path: string) =>
  api.calls.filter((c) => c.method === "GET" && c.path === path).length;

for (const view of ["columns", null] as const) {
  const name = view ?? "present";
  test(`BO-07 DR08 A06 ${name} view: Back closes the confirm step of the order it leaves`, async ({
    page,
  }) => {
    const api = await setup(page, {}, view);
    await openSecond(page, view);
    await expect(offerStep(page)).toContainText(CODE_2);
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`order=${ORD_1}`));
    await expect(page.getByRole("button", { name: "Proposer à Sami T." })).toBeEnabled();
    await expect(offerStep(page)).toHaveCount(0);
    expect(posts(api)).toEqual([]);
  });

  test(`BO-07 DR08 A06 ${name} view: Back after a lost answer names the order; its retry keeps the key`, async ({
    page,
  }) => {
    const api = await setup(
      page,
      { assign: (n) => (n === 0 ? "abort" : { status: 201, body: assignment(DRV_OK, "app") }) },
      view,
    );
    await openSecond(page, view);
    await offerStep(page).getByRole("button", { name: fr.confirm.confirm }).click();
    await expect(offerStep(page)).toContainText(fr.refusals.unavailable);
    await page.goBack();
    await expect(offerStep(page)).toHaveCount(0);
    await expect(said(page)).toContainText(fr.refusals.unavailable);
    await expect(said(page)).toContainText(CODE_2);
    await page.goForward();
    await page.getByRole("button", { name: "Proposer à Sami T." }).click();
    await offerStep(page).getByRole("button", { name: fr.confirm.retry }).click();
    await expect(said(page)).toContainText("Offre envoyée");
    const sent = posts(api);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.headers["idempotency-key"]).toBe(sent[0]?.headers["idempotency-key"]);
    expect(sent[1]?.body).toEqual(sent[0]?.body);
  });

  for (const outcome of ["lost", "created"] as const) {
    test(`BO-07 A06 ${name} view: Back while the request runs, the answer (${outcome}) is for the order sent`, async ({
      page,
    }) => {
      const api = await setup(
        page,
        {
          assign: outcome === "lost" ? "abort" : { status: 201, body: assignment(DRV_OK, "app") },
        },
        view,
      );
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route("**/v1/dispatch/assignments", async (route) => {
        await held;
        await route.fallback();
      });
      await openSecond(page, view);
      await offerStep(page).getByRole("button", { name: fr.confirm.confirm }).click();
      await page.goBack();
      await expect(page).toHaveURL(new RegExp(`order=${ORD_1}`));
      await expect(offerStep(page)).toHaveCount(0);
      release();
      if (outcome === "lost") {
        await expect(said(page)).toContainText(fr.refusals.unavailable);
        await expect(said(page)).toContainText(CODE_2);
      } else await expect(said(page)).toContainText("Offre envoyée à Sami T.");
      // The order now on screen is not the one answered: it stays chosen.
      await expect(page).toHaveURL(new RegExp(`order=${ORD_1}`));
      expect(posts(api).map((c) => (c.body as { order_id: string }).order_id)).toEqual([ORD_2]);
    });
  }

  test(`BO-07 A06 ${name} view: Cancel after a lost answer reads the queue and the drivers again`, async ({
    page,
  }) => {
    const api = await setup(page, { assign: "abort" }, view);
    await page.goto(`/fr/dispatch?order=${ORD_1}`);
    await page.getByRole("button", { name: "Proposer à Sami T." }).click();
    await offerStep(page).getByRole("button", { name: fr.confirm.confirm }).click();
    await expect(offerStep(page)).toContainText(fr.refusals.unavailable);
    const queueReads = reads(api, "/v1/dispatch/queue");
    const driverReads = reads(api, "/v1/dispatch/drivers");
    await offerStep(page).getByRole("button", { name: fr.confirm.cancel }).click();
    await expect.poll(() => reads(api, "/v1/dispatch/queue")).toBeGreaterThan(queueReads);
    await expect.poll(() => reads(api, "/v1/dispatch/drivers")).toBeGreaterThan(driverReads);
    await expect(offerStep(page)).toHaveCount(0);
  });
}
