import { expect, test, type Page } from "@playwright/test";
import { routeTiles } from "@fastgo/config/e2e/tiles";
import { askCode, fill, h1, me, tab, text, typeCode } from "./helpers";
import { back, main, money, orderOf, signedIn } from "./order-api";
import {
  delivered,
  openAt,
  ordersApi,
  rating,
  running,
  sample,
  type OrdersApi,
} from "./orders-fakes";

const t = text("fr");
const list = "/compte/commandes";
const RUNNING = running();
const DONE = delivered();
const detail = (order: { tracking_number: string }) => `${list}/${order.tracking_number}`;
const rows = (page: Page) => main(page).getByRole("listitem").getByRole("link");
const chip = (page: Page, name: string) =>
  page.getByRole("navigation", { name: t.orders.list.filtersLabel }).getByRole("link", { name });
const inProgress = (count: number) =>
  fill(t.orders.list.filters.inProgress, { count: String(count) });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const link = (page: Page, name: string) => page.getByRole("link", { name, exact: true });
const lastRow = () => sample().length;

test.describe("APP-05 the list of orders", () => {
  test("APP-05 opens on the orders under way, a failed pickup among them; chips and months", async ({
    page,
  }) => {
    await ordersApi(page);
    await openAt(page, list);
    await expect(chip(page, inProgress(3))).toHaveAttribute("aria-current", "page");
    await expect(rows(page)).toHaveCount(3);
    await expect(main(page)).toContainText("Leila M.");
    await expect(rows(page).filter({ hasText: "Karim S." })).toContainText("14 h 20");

    await chip(page, t.orders.list.filters.all).click();
    await expect(rows(page)).toHaveCount(lastRow());
    await expect(main(page).getByRole("heading", { level: 2 })).toHaveText([
      /octobre 2026/i,
      /septembre 2026/i,
    ]);
    await chip(page, t.orders.list.filters.delivered).click();
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText(money(DONE.total_millimes));
    await chip(page, t.orders.list.filters.failed).click();
    await expect(rows(page)).toHaveCount(2);
  });

  test("R501 a parcel going back says so on the home, in the list and on its order", async ({
    page,
  }) => {
    const order = running();
    order.parcels = order.parcels.map((parcel) => ({ ...parcel, status: "returning" as const }));
    await ordersApi(page, "fr", [order]);
    const back = main(page).getByText(t.parcels.status.returning, { exact: true });
    for (const path of ["/", list, detail(order)]) {
      await openAt(page, path);
      await expect(back.first()).toBeVisible();
      // No time of arrival, and nothing "en route".
      await expect(main(page)).not.toContainText("14 h 20");
    }
    await expect(main(page).getByText(t.orders.status.returned, { exact: true })).toBeVisible();
  });

  test("APP-05 the search field opens from its icon and writes ?q=", async ({ page }) => {
    await ordersApi(page);
    await openAt(page, list);
    await button(page, t.orders.list.searchSubmit).click();
    const field = page.getByRole("searchbox", { name: t.orders.list.searchLabel });
    await expect(field).toBeFocused();
    await field.fill("Nour");
    await field.press("Enter");
    await expect(page).toHaveURL(/q=Nour/);
    await expect(rows(page)).toHaveCount(1);
    await field.fill("personne");
    await field.press("Enter");
    await expect(main(page)).toContainText(t.orders.list.noResults);
    await button(page, t.claims.detail.close).click();
    await expect(field).toHaveCount(0);
    await expect(page).not.toHaveURL(/q=/);
  });

  test("APP-05 the last row is never under the floating button or the tab bar", async ({
    page,
  }) => {
    await ordersApi(page, "fr", [
      ...Array.from({ length: 9 }, (_, i) => orderOf(`Personne ${i}`, i + 1)),
    ]);
    await openAt(page, list);
    await expect(rows(page)).toHaveCount(9);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const last = (await rows(page).last().boundingBox())!;
    const add = (await link(page, t.clientApp.orders.new).boundingBox())!;
    const bar = (await page
      .getByRole("navigation", { name: t.driverApp.tabs.label })
      .boundingBox())!;
    expect(last.y + last.height).toBeLessThanOrEqual(add.y);
    expect(add.y + add.height).toBeLessThanOrEqual(bar.y);
    expect(add.height).toBeGreaterThanOrEqual(48);
  });

  test("APP-05 none yet, then a 500 with a retry", async ({ page }) => {
    const api = await ordersApi(page, "fr", []);
    let answer = 500;
    api.answers["GET /v1/orders"] = () => ({
      status: answer,
      body: { items: [], next_cursor: null },
    });
    await openAt(page, list);
    await expect(main(page)).toContainText(t.orders.list.error.title);
    answer = 200;
    await button(page, t.orders.list.error.retry).click();
    await expect(main(page)).toContainText(t.orders.list.emptyTitle);
    await expect(link(page, t.clientApp.orders.new)).toBeVisible();
  });

  test("APP-05 the tab, the home card and a closed account's name", async ({ page }) => {
    const api = await ordersApi(page, "fr", [
      running(),
      orderOf("x", 7, { status: "received", recipient: { ...running().recipient, name: null } }),
    ]);
    await openAt(page, "");
    await page.getByRole("link", { name: new RegExp(RUNNING.tracking_number) }).click();
    await expect(page).toHaveURL(new RegExp(`${detail(RUNNING)}$`));
    await page.goto(`/fr`);
    await link(page, t.account.nav.orders).click();
    await expect(rows(page)).toHaveCount(2);
    await expect(main(page)).toContainText(t.account.closedName);
    expect(api.sent("GET /v1/orders").length).toBeGreaterThan(0);
  });
});

// GH-617: 23:00 UTC is midnight in Tunis, so Standard's promise is the end of the day before. The test's
// clock is on 4 November 2026.
for (const locale of ["fr", "ar"] as const) {
  test(`APP-04 GH-617 ${locale}: a promise at midnight reads as the end of the day, never 00:00`, async ({
    page,
  }) => {
    const words = text(locale);
    const order = running({ eta_at: "2026-11-04T23:00:00Z" });
    await ordersApi(page, locale, [order]);
    await openAt(page, "", locale);
    await expect(main(page)).toContainText(words.arrivalTime.today);
    await openAt(page, list, locale);
    await expect(main(page)).toContainText(words.clientApp.orders.arrivesToday);
    await openAt(page, detail(order), locale);
    await expect(main(page)).toContainText(words.arrivalTime.today);
    await expect(main(page)).not.toContainText(/00(\s*h\s*|:)00/);

    order.eta_at = "2026-11-05T23:00:00Z";
    await page.reload();
    await expect(main(page)).toContainText(words.arrivalTime.day.split("<date>")[0]!);
    await expect(main(page)).not.toContainText(words.arrivalTime.today);
    await expect(main(page)).not.toContainText(/00(\s*h\s*|:)00/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      page.viewportSize()!.width,
    );
  });
}

test.describe("APP-04 an order under way", () => {
  const toTransit = (order: ReturnType<typeof running>) => {
    order.status = "in_transit";
  };

  test("APP-04 GH-616: a confirmed order moves on when the app comes back", async ({ page }) => {
    const order = running({ status: "confirmed" });
    await ordersApi(page, "fr", [order]);
    await openAt(page, detail(order));
    await expect(main(page)).toContainText(t.orders.status.confirmed);
    await expect(main(page)).not.toContainText("Sami");
    toTransit(order);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(main(page)).toContainText(t.orders.status.in_transit);
    await expect(main(page)).toContainText("Sami");
  });

  test("APP-04 GH-616: a confirmed order moves on by itself", async ({ page }) => {
    const order = running({ status: "confirmed" });
    await ordersApi(page, "fr", [order]);
    await openAt(page, detail(order));
    await expect(main(page)).toContainText(t.orders.status.confirmed);
    toTransit(order);
    // Step by step: a long jump would outrun the request's own 10 s limit.
    await expect
      .poll(
        async () => {
          await page.clock.runFor(5_000);
          return main(page).textContent();
        },
        { timeout: 15_000 },
      )
      .toContain("Sami");
    await expect(main(page)).toContainText(t.orders.status.in_transit);
  });

  test("APP-04 GH-616: nothing is read while the cancel question is open", async ({ page }) => {
    const order = orderOf("Sonia T.", 3, {
      status: "assigned",
      cancel_option: { option: "free", fee_millimes: null, travel_fees_millimes: 0 },
    });
    const api = await ordersApi(page, "fr", [order]);
    await openAt(page, detail(order));
    await button(page, t.orders.cancel.button).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    const reads = () => api.sent(`GET /v1/orders/${order.id}`).length;
    const before = reads();
    for (let i = 0; i < 14; i++) await page.clock.runFor(5_000);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForLoadState("networkidle");
    expect(reads()).toBe(before);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect
      .poll(
        async () => {
          await page.clock.runFor(5_000);
          return reads();
        },
        { timeout: 15_000 },
      )
      .toBeGreaterThan(before);
  });

  test("APP-04 without a map file: a plain header, ETA, driver, history, chat", async ({
    page,
  }) => {
    const api = await ordersApi(page);
    await routeTiles(page, false);
    await openAt(page, detail(RUNNING));
    await expect(h1(page)).toHaveText(t.orders.detail.title);
    await expect(h1(page)).toBeInViewport();
    await expect(main(page)).toContainText("14 h 20");
    await expect(main(page)).toContainText("Sami");
    await expect(page.getByTestId("driver-map")).toHaveCount(0);
    await expect(main(page).getByRole("list", { name: t.orders.detail.history })).toBeVisible();
    await expect(main(page)).toContainText(RUNNING.tracking_number);
    await expect(link(page, t.tracking.problem.title)).toHaveAttribute(
      "href",
      `/fr/compte/reclamations/nouvelle?commande=${RUNNING.tracking_number}`,
    );

    await button(page, t.driverChat.open).first().click();
    await expect(page.getByRole("heading", { name: /Sami/ })).toBeFocused();
    await page.getByLabel(t.driverChat.label).fill("Je descends");
    await button(page, t.driverChat.send).click();
    await expect(page.getByRole("log")).toContainText("Je descends");
    expect(api.sent(`POST /v1/orders/${RUNNING.id}/chat/messages`)).toHaveLength(1);

    // The live channel is down (nothing answers it): the chat is read every 30 s.
    api.state.chat.messages.push({
      id: "00000000-0000-4000-8000-000000000999",
      from: "driver",
      text: "J'arrive",
      sent_at: "2026-11-04T08:32:00Z",
      earlier: false,
    });
    // Step by step: a long jump would outrun the request's own 10 s limit.
    await expect
      .poll(async () => {
        await page.clock.runFor(5_000);
        return page.getByRole("log").textContent();
      })
      .toContain("J'arrive");
  });

  test("SUI-08 calls the driver from the driver's row, which keeps its two buttons", async ({
    page,
  }) => {
    const order = running();
    const api = await ordersApi(page, "fr", [order]);
    await routeTiles(page, false);
    api.answers[`GET /v1/orders/${order.id}/driver`] = () => ({
      status: 200,
      body: {
        state: "onTheWay",
        can_call: true,
        first_name: "Sami",
        position: null,
        destination: null,
      },
    });
    api.answers[`POST /v1/orders/${order.id}/calls`] = () => ({
      status: 201,
      body: {
        id: "00000000-0000-4000-8000-000000000990",
        requested_at: "2026-11-04T08:30:00Z",
      },
    });
    await openAt(page, detail(order));
    const call = button(page, t.maskedCall.button);
    await call.click();
    const dialog = page.getByRole("dialog", { name: t.maskedCall.title });
    await dialog.getByRole("button", { name: t.maskedCall.confirm, exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: t.maskedCall.ringing })).toBeVisible();
    expect(api.sent(`POST /v1/orders/${order.id}/calls`)).toHaveLength(1);
    const chatButton = button(page, t.driverChat.open).first();
    expect((await chatButton.boundingBox())!.y).toBe((await call.boundingBox())!.y);
  });

  test("APP-04 with a map file: the map on top, under a round back button", async ({ page }) => {
    await ordersApi(page);
    await routeTiles(page);
    await openAt(page, detail(RUNNING));
    const map = page.getByTestId("driver-map");
    await expect(map).toHaveAttribute("data-ready", "");
    const box = (await map.boundingBox())!;
    expect(box.x).toBe(0);
    expect(box.width).toBe(page.viewportSize()!.width);
    const arrow = (await back(page).boundingBox())!;
    expect(arrow.y).toBeLessThan(box.y + box.height);
    await back(page).click();
    await expect(page).toHaveURL(/\/fr\/compte\/commandes$/);
  });

  test("APP-04 a delivery that ends is read again and the screen turns over", async ({ page }) => {
    const order = running();
    const api = await ordersApi(page, "fr", [order]);
    let over = false;
    api.answers[`GET /v1/orders/${order.id}/driver`] = () => ({
      status: 200,
      body: over
        ? { state: "none", can_call: false, first_name: null, position: null, destination: null }
        : {
            state: "onTheWay",
            can_call: false,
            first_name: "Sami",
            position: null,
            destination: null,
          },
    });
    await openAt(page, detail(order));
    // The driver has answered, not only the chat.
    await expect(main(page).getByRole("list", { name: t.orders.detail.history })).toContainText(
      "Livreur : Sami",
    );
    over = true;
    order.status = "delivered";
    // Asks at once, as when the app comes back (a fast-forwarded clock would cut the request).
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(h1(page)).toHaveText(t.clientApp.orders.over);
  });

  test("APP-04 cancel, once", async ({ page }) => {
    const order = orderOf("Sonia T.", 3, {
      status: "assigned",
      cancel_option: { option: "free", fee_millimes: null, travel_fees_millimes: 0 },
    });
    const api = await ordersApi(page, "fr", [order]);
    api.answers[`POST /v1/orders/${order.id}/cancel`] = () => {
      order.status = "canceled";
      order.cancel = { at: "2026-11-04T08:30:00Z", fee: "none", fee_millimes: null };
      order.cancel_option = { option: "none", fee_millimes: null, travel_fees_millimes: 0 };
      return { status: 200, body: { fee: "none" } };
    };
    await openAt(page, detail(order));
    await button(page, t.orders.cancel.button).click();
    await button(page, t.orders.cancel.confirm).dblclick();
    await expect(h1(page)).toHaveText(t.orders.status.canceled);
    await expect(main(page)).toContainText(t.orders.cancel.canceled.title);
    expect(api.sent(`POST /v1/orders/${order.id}/cancel`)).toHaveLength(1);
  });

  test("APP-05 an unknown number, and a 500 with a retry", async ({ page }) => {
    const api = await ordersApi(page);
    await openAt(page, `${list}/FG-0000-0000`);
    await expect(main(page)).toContainText(t.orders.detail.notFound.title);

    let status = 500;
    api.answers[`GET /v1/orders/${DONE.id}`] = () => ({ status, body: DONE });
    await page.goto(`/fr${detail(DONE)}`);
    await expect(main(page)).toContainText(t.orders.detail.error.title);
    status = 200;
    await button(page, t.orders.detail.error.retry).click();
    await expect(h1(page)).toHaveText(t.clientApp.orders.over);
  });
});

test.describe("APP-05 a finished order", () => {
  test("APP-05 the proof's pictures come with the token, and the slip opens", async ({ page }) => {
    const api = await ordersApi(page);
    await openAt(page, detail(DONE));
    await expect(h1(page)).toHaveText(t.clientApp.orders.over);
    await expect(main(page)).toContainText(t.orders.detail.proofCode);
    await expect(main(page).locator("figure img")).toHaveAttribute("src", /^blob:/);
    await expect(main(page)).toContainText(money(DONE.total_millimes));
    await expect(link(page, t.clientApp.orders.invoice)).toHaveAttribute(
      "href",
      "/fr/compte/factures",
    );
    await expect(link(page, t.clientApp.orders.rate)).toBeVisible();

    const download = page.waitForEvent("download");
    await button(page, t.orders.detail.slip).click();
    expect((await download).suggestedFilename()).toBe(`${DONE.tracking_number}.pdf`);
    expect(api.urls.some((url) => url.includes("token"))).toBe(false);
  });

  test("APP-05 proofs that cannot be read say so, and a retry reads them", async ({ page }) => {
    const api = await ordersApi(page);
    const key = `GET /v1/orders/${DONE.id}/proofs`;
    const answer = api.answers[key]!;
    api.answers[key] = () => ({ status: 500 });
    await openAt(page, detail(DONE));
    await expect(main(page)).toContainText(t.orders.detail.proofsFailed);
    api.answers[key] = answer;
    await button(page, t.orders.detail.error.retry).click();
    await expect(main(page)).toContainText(t.orders.detail.proofCode);
  });

  test("LIV-08 a finished order shows its receipt, or offers to retry", async ({ page }) => {
    const api = await ordersApi(page);
    const key = `GET /v1/orders/${DONE.id}/cash-receipts`;
    api.answers[key] = () => ({ status: 500 });
    await openAt(page, detail(DONE));
    await expect(main(page)).toContainText(t.cashReceipt.failed);
    api.answers[key] = () => ({
      status: 200,
      body: {
        items: [
          {
            paid_by: "recipient",
            amount_millimes: 30_000,
            freight_millimes: 0,
            cod_millimes: 30_000,
            paid_at: "2026-10-21T14:42:00Z",
          },
        ],
      },
    });
    await button(page, t.orders.detail.error.retry).click();
    await expect(main(page).getByTestId("cash-receipt")).toContainText(t.cashReceipt.atDelivery);
  });

  test("APP-05 rated once on a double tap, then thanks and the way back", async ({ page }) => {
    const api = await ordersApi(page);
    await openAt(page, detail(DONE));
    await link(page, t.clientApp.orders.rate).click();
    await expect(h1(page)).toHaveText(t.clientApp.orders.rateTitle);
    await main(page).locator('input[type="radio"][value="5"]').check({ force: true });
    await button(page, t.rating.send).dblclick();
    await expect(main(page)).toContainText(t.rating.thanks);
    expect(api.sent(`PUT /v1/orders/${DONE.id}/rating`)).toHaveLength(1);
    await button(page, t.orders.detail.title).click();
    await expect(main(page)).toContainText(t.rating.thanks);
    await expect(link(page, t.clientApp.orders.rate)).toHaveCount(0);
  });

  for (const [name, state, words] of [
    ["already rated", { state: "rated", rated_by: "recipient" }, t.rating.byRecipient],
    ["closed", { state: "closed" }, t.rating.closed],
  ] as const)
    test(`APP-05 the rating screen opened when ${name} says so`, async ({ page }) => {
      const api = await ordersApi(page);
      api.state.rating = rating(state);
      await openAt(page, `${detail(DONE)}/noter`);
      await expect(main(page)).toContainText(words);
      await expect(button(page, t.rating.send)).toHaveCount(0);
    });

  test("APP-05 the rating screen of an order under way says it cannot be rated", async ({
    page,
  }) => {
    await ordersApi(page);
    await openAt(page, `${detail(RUNNING)}/noter`);
    await expect(main(page)).toContainText(t.clientApp.orders.notRateable);
  });

  test("APP-05 opened directly, the arrow goes from the rating to the order, then the list", async ({
    page,
  }) => {
    await ordersApi(page);
    await openAt(page, `${detail(DONE)}/noter`);
    await button(page, t.claims.detail.close).click();
    await expect(page).toHaveURL(new RegExp(`${detail(DONE)}$`));
    await back(page).click();
    await expect(page).toHaveURL(/\/fr\/compte\/commandes$/);
  });

  test("APP-05 from the list, the arrow comes back to the same chip", async ({ page }) => {
    await ordersApi(page);
    await openAt(page, `${list}?statut=livrees`);
    await rows(page).first().click();
    await expect(h1(page)).toHaveText(t.clientApp.orders.over);
    await back(page).click();
    await expect(page).toHaveURL(/statut=livrees/);
  });
});

/** Signs out from the account screen and signs in as another person. */
async function changePerson(page: Page, api: OrdersApi) {
  await tab(page, "fr", "account").click();
  await button(page, t.clientApp.account.signOut).click();
  api.setAccount({ ...me(), account_id: "b2", user_id: "b2", name: "Bechir K." });
  await link(page, t.auth.signIn.submit).click();
  await askCode(page);
  await typeCode(page, "123456");
  await expect(h1(page)).toHaveText(fill(t.clientApp.home.greetingName, { name: "Bechir" }));
}

test("APP-05 Back brings a search to the person who typed it, not to the next one", async ({
  page,
}) => {
  const api = await ordersApi(page);
  await openAt(page, list);
  await button(page, t.orders.list.searchSubmit).click();
  const field = page.getByRole("searchbox", { name: t.orders.list.searchLabel });
  await field.fill("Nour");
  await field.press("Enter");
  await expect(rows(page)).toHaveCount(1);
  await tab(page, "fr", "account").click();
  await page.goBack();
  await expect(field).toHaveValue("Nour");

  await changePerson(page, api);
  for (let steps = 0; steps < 4 && !page.url().includes("q=Nour"); steps += 1) await page.goBack();
  await expect(page).toHaveURL(/q=Nour/);
  await expect(h1(page)).toHaveText(t.account.nav.orders);
  await expect(field).toHaveCount(0);
  // Every order the filter shows, not the one that the search would find.
  await expect(rows(page)).toHaveCount(sample().length);
});

test.describe("APP-05 late answers", () => {
  test("APP-05 a list that answers after another person signed in shows nothing of the first", async ({
    page,
  }) => {
    const api = await ordersApi(page);
    const theirs = sample();
    let release: (() => void) | undefined;
    let held = 0;
    let first = true;
    api.answers["GET /v1/orders"] = () => {
      const body = { items: first ? theirs : [], next_cursor: null };
      if (!first) return { status: 200, body };
      held += 1;
      return new Promise((resolve) => {
        const before = release;
        release = () => {
          before?.();
          resolve({ status: 200, body });
        };
      });
    };
    await signedIn(page);
    await page.goto(`/fr${list}`);
    await expect.poll(() => held).toBeGreaterThan(0);
    first = false;
    await changePerson(page, api);
    release!();
    await link(page, t.account.nav.orders).click();
    await expect(main(page)).toContainText(t.orders.list.emptyTitle);
    await expect(main(page)).not.toContainText("Karim S.");
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(
      "Karim",
    );
  });

  const ASSIGNED = sample()[0]!;
  for (const [name, request, order, start] of [
    ["the order", "GET ", DONE, async () => {}],
    ["the driver", "GET /driver", RUNNING, async () => {}],
    ["the chat", "GET /chat", RUNNING, async () => {}],
    [
      "a rating",
      "PUT /rating",
      DONE,
      async (page: Page) => {
        await link(page, t.clientApp.orders.rate).click();
        await main(page).locator('input[type="radio"][value="5"]').check({ force: true });
        await button(page, t.rating.send).click();
        await back(page).or(button(page, t.claims.detail.close)).click();
      },
    ],
    [
      "a cancel",
      "POST /cancel",
      ASSIGNED,
      async (page: Page) => {
        await button(page, t.orders.cancel.button).click();
        await button(page, t.orders.cancel.confirm).click();
      },
    ],
  ] as const)
    test(`APP-04 ${name} answering after sign-out moves and keeps nothing`, async ({ page }) => {
      const api = await ordersApi(page);
      const [method, path = ""] = request.split(" ");
      const key = `${method} /v1/orders/${order.id}${path}`;
      const answer = api.answers[key]!;
      let release: (() => Promise<void>) | undefined;
      api.answers[key] = (call) =>
        new Promise((resolve) => {
          release = async () => resolve(await answer(call));
        });
      await openAt(page, detail(order));
      // In the app's own screens: a reload would drop the request, and the test would prove nothing.
      await start(page);
      await expect.poll(() => release !== undefined).toBe(true);
      await back(page).click();
      await expect(page).toHaveURL(/\/fr\/compte\/commandes$/);
      await tab(page, "fr", "account").click();
      await button(page, t.clientApp.account.signOut).click();
      await expect(link(page, t.auth.signIn.submit)).toBeVisible();
      await release!();
      await page.clock.runFor(1_000);
      await expect(page).toHaveURL(/\/fr\/compte$/);
      await expect(page.locator("body")).not.toContainText(order.tracking_number);
      const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
      expect(stored).not.toContain("Sami");
      expect(stored).not.toContain("Nour");
    });
});

// The mock build (the DEV APK): the website's mock orders.
test("APP-05 mock: the list and one order", async ({ page }, info) => {
  const { mockURL } = info.config.metadata as { mockURL: string };
  await page.route("**/v1/**", (route) => {
    throw new Error(`the mock build called ${route.request().url()}`);
  });
  await page.goto(`${mockURL}/fr/connexion`);
  await askCode(page, "fr", "98 000 001");
  await typeCode(page, "482615");
  await expect(h1(page)).toHaveText(fill(t.clientApp.home.greetingName, { name: "Sami" }));
  await link(page, t.account.nav.orders).click();
  await chip(page, t.orders.list.filters.all).click();
  await rows(page).first().click();
  await expect(main(page)).toContainText(t.orders.detail.route);
});
