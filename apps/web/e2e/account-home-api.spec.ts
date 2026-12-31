import { type Page, type Route } from "@playwright/test";
import { expect, test } from "./contract";
import { NOTIFICATIONS, apiError, uuid } from "./contract-fixtures";
import type { components } from "@fastgo/contract";

/**
 * C01 on the API adapter (GH-149): GET /v1/me, GET /v1/me/balance and two filtered GET /v1/orders. Built with
 * NEXT_PUBLIC_API_DOMAINS=auth,orders,pricing,account (playwright.api.config.ts). Every /v1 call is answered
 * here. Names and tracking numbers are unlike the mock fixtures, so a mock read fails the tests
 * (RV-30): the fixtures greet "Sami" and list FG-5A1…
 */

type Order = components["schemas"]["Order"];
type Me = components["schemas"]["Me"];
type Reply = { status: number; body?: unknown } | "abort";

const ACCOUNT_ID = uuid(1);
const ORDER_ID = uuid(2);
const ZONE_TUNIS = uuid(3);
const ZONE_SFAX = uuid(4);
const PARCEL_ID = uuid(5);
const OPEN_CODE = "FG-7B2D-0001";
const DONE_CODE = "FG-7B2D-0009";

const ME: Me = {
  account_id: ACCOUNT_ID,
  user_id: ACCOUNT_ID,
  kind: "customer",
  role: null,
  contract: null,
  phone_verified: true,
  email_verified: false,
  password_set: true,
  name: "Nour Hamdi",
  phone: "+21655123456",
  email: null,
  google: false,
  locale: "fr",
  notifications: NOTIFICATIONS,
  suspended: false,
};

const order = (over: Partial<Order> = {}): Order => ({
  id: ORDER_ID,
  tracking_number: OPEN_CODE,
  address_unconfirmed: false,
  departure: { zone_id: ZONE_TUNIS, zone_name: "Tunis" },
  arrival: { zone_id: ZONE_SFAX, zone_name: "Sfax" },
  pickup_slot: { start_at: "2026-11-11T08:00:00Z", end_at: "2026-11-11T10:00:00Z" },
  status: "confirmed",
  service: "express",
  payment_mode: "cashPickup",
  freight_payer: "sender",
  fragile: false,
  total_millimes: 12500,
  cod_total_millimes: 0,
  lines: [{ kind: "base", unit_millimes: 12500, count: 1, millimes: 12500 }],
  created_at: "2026-11-10T08:00:00Z",
  eta_at: null,
  sender: { name: "Amel Test", phone: "+21698000001", address: "1 rue A", city: "Tunis" },
  recipient: { name: "Rim Test", phone: "+21698000002", address: "2 rue B", city: "Sfax" },
  parcels: [
    {
      id: PARCEL_ID,
      index: 1,
      barcode: "BC-1",
      type: "medium",
      weight_declared_g: 1500,
      weight_measured_g: null,
      weight_tolerance_g: 500,
      proof_level: "codeOrPhotoWithPosition",
      proof_at: null,
      status: "to_collect",
      attempts: 0,
      cod_millimes: 0,
    },
  ],
  loss_reported: false,
  cancel: null,
  cancel_option: { option: "free", fee_millimes: null },
  ...over,
});

const DONE = order({ tracking_number: DONE_CODE, status: "delivered", total_millimes: 9800 });
/** A contract error body whose message must never reach the screen. */
const fault = (status: number) => {
  const body = apiError(status);
  return { ...body, error: { ...body.error, message: "SERVER TEXT, never shown" } };
};

const balance = (returnFees: number, amountDue: number): Reply => ({
  status: 200,
  body: { return_balance_millimes: returnFees, amount_due_millimes: amountDue },
});

/** The two lists are told apart by their `status` filter. Anything else is unexpected. */
async function fakeApi(
  page: Page,
  replies: {
    me?: () => Reply;
    balance?: () => Reply;
    open?: () => Reply;
    done?: () => Reply;
  } = {},
) {
  const state = { calls: [] as string[], unexpected: [] as string[] };
  await page.addInitScript(
    (accountId) =>
      localStorage.setItem(
        "fg.mock.session",
        JSON.stringify({
          accountId,
          userId: accountId,
          role: null,
          kind: "customer",
          contract: null,
          phoneVerified: true,
          maskedPhone: "+216 55 ••• 456",
        }),
      ),
    ACCOUNT_ID,
  );
  const list = (items: Order[]): Reply => ({ status: 200, body: { items, next_cursor: null } });
  await page.route("**/v1/**", async (route: Route) => {
    const url = new URL(route.request().url());
    const key = `${route.request().method()} ${url.pathname}`;
    const asked = url.searchParams.getAll("status");
    state.calls.push(key);
    let reply: Reply | undefined;
    if (key === "GET /v1/me") reply = replies.me?.() ?? { status: 200, body: ME };
    else if (key === "GET /v1/me/balance") reply = replies.balance?.() ?? balance(4000, 24000);
    else if (key === "GET /v1/orders" && asked.includes("received"))
      reply = replies.open?.() ?? list([order()]);
    else if (key === "GET /v1/orders" && asked.includes("delivered"))
      reply = replies.done?.() ?? list([DONE]);
    // CMD-11: the home also asks whether a recurring order waits.
    else if (key === "GET /v1/recurring-orders") reply = { status: 200, body: { items: [] } };
    if (!reply) {
      state.unexpected.push(`${key}${url.search}`);
      return route.fulfill({ status: 501 });
    }
    if (reply === "abort") return route.abort("failed");
    return route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: JSON.stringify(reply.body),
    });
  });
  return state;
}

const inProgress = (page: Page) => page.locator('[data-slot="inProgress"]');
const toSettle = (page: Page) => page.locator('[data-slot="toSettle"]');
const lastDeliveries = (page: Page) => page.locator('[data-slot="lastDeliveries"]');

test("ESP-03 C01: the name, both lists and the amount due come from the API", async ({ page }) => {
  const api = await fakeApi(page);
  await page.goto("/fr/compte");
  await expect(page.getByText("Bonjour Nour", { exact: true })).toBeVisible();
  await expect(inProgress(page).getByText(OPEN_CODE)).toBeVisible();
  await expect(inProgress(page).getByText("1 colis")).toBeVisible();
  // H4: the only order in progress is the large card, with no line below.
  await expect(inProgress(page).locator("[data-tone]")).toHaveCount(1);
  await expect(inProgress(page).getByRole("listitem")).toHaveCount(0);
  await expect(inProgress(page).getByText("Arrivée estimée")).toHaveCount(0);
  await expect(lastDeliveries(page).getByRole("row")).toHaveCount(2); // header + 1
  await expect(lastDeliveries(page).getByRole("link", { name: DONE_CODE })).toBeVisible();
  await expect(lastDeliveries(page)).toContainText("9,800 TND");
  // All that is owed, not the return fees alone.
  await expect(toSettle(page)).toContainText("24,000 TND");
  await expect(toSettle(page)).not.toContainText("Vous êtes à jour.");
  await expect(page.getByRole("link", { name: "Nouvelle livraison" })).toHaveAttribute(
    "href",
    /\/commander$/,
  );
  const seeded = await page.evaluate(() =>
    Object.keys(localStorage).filter((k) => k.startsWith("fg.mock.seed")),
  );
  expect(seeded).toEqual([]);
  expect(api.unexpected).toEqual([]);
});

test("ESP-03 C01: nothing owed says the account is up to date", async ({ page }) => {
  await fakeApi(page, { balance: () => balance(0, 0) });
  await page.goto("/fr/compte");
  await expect(toSettle(page)).toContainText("0,000 TND");
  await expect(toSettle(page)).toContainText("Vous êtes à jour.");
});

test("ESP-03 C01: a failed balance read shows the error, never an empty amount, and retry recovers", async ({
  page,
}) => {
  let broken = true;
  await fakeApi(page, {
    balance: () => (broken ? { status: 500, body: fault(500) } : balance(0, 24000)),
  });
  await page.goto("/fr/compte");
  const retry = page.getByRole("button", { name: "Réessayer" });
  await expect(retry).toBeVisible();
  await expect(toSettle(page)).toHaveCount(0);
  await expect(page.getByText("Vous êtes à jour.")).toHaveCount(0);
  broken = false;
  await retry.click();
  await expect(toSettle(page)).toContainText("24,000 TND");
});

test("ESP-03 C01: with no open order a cold load sends me twice (guard, screen), the balance and two lists (and the recurring orders, CMD-11)", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    open: () => ({ status: 200, body: { items: [], next_cursor: null } }),
  });
  await page.goto("/fr/compte");
  await expect(page.getByText("Aucune commande en cours.")).toBeVisible();
  // The recurring orders may still be on their way when the empty list shows.
  await expect.poll(() => api.calls).toContain("GET /v1/recurring-orders");
  expect([...api.calls].sort()).toEqual([
    "GET /v1/me",
    "GET /v1/me",
    "GET /v1/me/balance",
    "GET /v1/orders",
    "GET /v1/orders",
    "GET /v1/recurring-orders",
  ]);
});

test("C01: an ETA the API gives is shown, in Tunis time", async ({ page }) => {
  await fakeApi(page, {
    open: () => ({
      status: 200,
      body: { items: [order({ eta_at: "2026-11-10T12:00:00Z" })], next_cursor: null },
    }),
  });
  await page.goto("/fr/compte");
  await expect(inProgress(page).getByText("Arrivée estimée")).toBeVisible();
  await expect(inProgress(page)).toContainText(/13\sh\s00/);
});

test("C01: a closed recipient shows the translated label (RV-32)", async ({ page }) => {
  const closed = order({
    ...DONE,
    recipient: { name: null, phone: null, address: null, city: null },
  });
  await fakeApi(page, {
    done: () => ({ status: 200, body: { items: [closed], next_cursor: null } }),
  });
  await page.goto("/fr/compte");
  await expect(lastDeliveries(page).getByText("Compte fermé")).toBeVisible();
  await expect(page.locator("main")).not.toContainText("closedName");
});

// RV-36: both redirects come from the session guard (require-session.tsx). The client drops the
// session copy on any 401, so the guard answers before the loader does, also for an orders 401.
for (const [route, replies] of [
  ["/v1/orders", { open: () => ({ status: 401, body: fault(401) }) }],
  ["/v1/me", { me: () => ({ status: 401, body: fault(401) }) }],
] as const) {
  test(`C01: a 401 from ${route} goes to sign-in and keeps the query`, async ({ page }) => {
    await fakeApi(page, replies);
    await page.goto("/fr/compte?x=1");
    await page.waitForURL(/\/fr\/connexion\?next=%2Fcompte%3Fx%3D1$/);
  });
}

for (const [name, failure] of [
  ["a 500", { status: 500, body: fault(500) }],
  ["a cut connection", "abort"],
] as const) {
  test(`C01: ${name} shows the retry view, and retry loads the screen`, async ({ page }) => {
    let broken = true;
    await fakeApi(page, {
      done: () => (broken ? failure : { status: 200, body: { items: [DONE], next_cursor: null } }),
    });
    await page.goto("/fr/compte");
    const retry = page.getByRole("button", { name: "Réessayer" });
    await expect(retry).toBeVisible();
    await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
    await expect(inProgress(page)).toHaveCount(0);
    broken = false;
    await retry.click();
    await expect(lastDeliveries(page).getByRole("link", { name: DONE_CODE })).toBeVisible();
  });
}
