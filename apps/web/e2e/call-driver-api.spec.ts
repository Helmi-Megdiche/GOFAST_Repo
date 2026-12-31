import type { Page, Route } from "@playwright/test";
import type { components } from "@fastgo/contract";
import fr from "@fastgo/i18n/fr";
import { expect, offContract, test } from "./contract";
import { apiError, NOTIFICATIONS, uuid } from "./contract-fixtures";

/**
 * SUI-08 on the API adapter: what a tap on "call" sends after each answer. Every /v1 call is answered here; the clock is Playwright's.
 * Fake names and phones only.
 */

type S = components["schemas"];
const t = fr.maskedCall;
const NOW = new Date("2026-12-24T13:12:20Z");
const ID = uuid(801);
const CODE = "FG-5A1D-0801";
const ACCOUNT_ID = uuid(1);

const ORDER: S["Order"] = {
  id: ID,
  tracking_number: CODE,
  address_unconfirmed: false,
  departure: { zone_id: uuid(11), zone_name: "Tunis" },
  arrival: { zone_id: uuid(12), zone_name: "Ariana" },
  pickup_slot: { start_at: "2026-12-24T08:00:00Z", end_at: "2026-12-24T10:00:00Z" },
  status: "in_transit",
  service: "express",
  payment_mode: "cashPickup",
  freight_payer: "sender",
  total_millimes: 12500,
  cod_total_millimes: 0,
  lines: [{ kind: "base", unit_millimes: 12500, count: 1, millimes: 12500 }],
  created_at: "2026-12-24T08:00:00Z",
  eta_at: "2026-12-24T13:20:00Z",
  sender: { name: "Amel Test", phone: "+21698000001", address: "1 rue A", city: "Tunis" },
  recipient: { name: "Nour Test", phone: "+21698000002", address: "2 rue B", city: "Ariana" },
  parcels: [
    {
      id: uuid(21),
      index: 1,
      barcode: "BC-1",
      type: "medium",
      weight_declared_g: 1500,
      weight_measured_g: null,
      weight_tolerance_g: 500,
      proof_level: "codeOrPhotoWithPosition",
      proof_at: null,
      status: "in_transit",
      attempts: 0,
      cod_millimes: 0,
    },
  ],
  loss_reported: false,
  cancel: null,
  cancel_option: { option: "none", fee_millimes: null },
  fragile: false,
};

/** What the next call requests get, then 201. `cut`: no answer comes back. */
type Answer = "cut" | "hold" | { status: 409 | 503; reason: string };

async function setup(page: Page, ...answers: Answer[]) {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const state = { keys: [] as string[], orderReads: 0, release, unexpected: [] as string[] };
  await page.clock.install({ time: NOW });
  await page.addInitScript(
    (session) => localStorage.setItem("fg.mock.session", JSON.stringify(session)),
    {
      accountId: ACCOUNT_ID,
      userId: ACCOUNT_ID,
      role: null,
      kind: "customer",
      contract: null,
      phoneVerified: true,
      maskedPhone: "+216 55 ••• 456",
    },
  );
  await page.routeWebSocket("**/v1/live", (ws) =>
    ws.send(JSON.stringify({ type: "ready", at: NOW.toISOString(), heartbeat_seconds: 3600 })),
  );
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const key = `${request.method()} ${new URL(request.url()).pathname}`;
    let body: unknown;
    if (key === `POST /v1/orders/${ID}/calls`) {
      state.keys.push(request.headers()["idempotency-key"] ?? "");
      const answer = answers.shift();
      if (answer === "cut") return route.abort();
      if (answer === "hold") await held;
      else if (answer)
        return route.fulfill({
          status: answer.status,
          json: apiError(
            answer.status,
            [{ name: "call", reason: answer.reason }],
            answer.status === 503 ? "PROVIDER_UNAVAILABLE" : "STATE_CONFLICT",
          ),
        });
      return route.fulfill({
        status: 201,
        json: { id: uuid(900), requested_at: NOW.toISOString() },
      });
    } else if (key === `GET /v1/orders/${ID}/driver`) {
      body = {
        state: "onTheWay",
        can_call: true,
        first_name: "Sami",
        position: null,
        destination: null,
      };
    } else if (key === `GET /v1/orders/${ID}/chat`)
      body = { state: "closed", driver_first_name: null, unread: 0, messages: [] };
    else if (key === "GET /v1/me")
      body = {
        account_id: ACCOUNT_ID,
        user_id: ACCOUNT_ID,
        kind: "customer",
        role: null,
        contract: null,
        phone_verified: true,
        email_verified: false,
        password_set: true,
        name: "Nour H.",
        phone: "+21655123456",
        email: null,
        google: false,
        locale: "fr",
        notifications: NOTIFICATIONS,
        suspended: false,
      };
    else if (key === "GET /v1/orders") body = { items: [ORDER], next_cursor: null };
    else if (key === `GET /v1/orders/${ID}`) {
      state.orderReads += 1;
      body = { ...ORDER, events: [] };
    } else if (key === `GET /v1/orders/${ID}/proofs`) body = { items: [] };
    else if (key === `GET /v1/orders/${ID}/cash-receipts`) body = { items: [] };
    else if (key === `GET /v1/tracking/${CODE}`)
      body = {
        status: "in_transit",
        eta_at: null,
        history: [{ status: "in_transit", at: "2026-12-24T12:52:00Z" }],
        from_city: "Tunis",
        to_city: "Ariana",
        parcel_count: 1,
        parcel_outcomes: ["in_transit"],
      };
    else {
      state.unexpected.push(key);
      return route.fulfill({
        status: 501,
        headers: offContract("not faked by this spec: the test fails on state.unexpected"),
      });
    }
    return route.fulfill({ status: 200, json: body });
  });
  await page.goto(`/fr/compte/commandes/${CODE}`);
  const button = page.getByRole("button", { name: t.button, exact: true });
  const dialog = page.getByRole("dialog", { name: t.title });
  await button.click();
  return {
    state,
    button,
    dialog,
    confirm: dialog.getByRole("button", { name: t.confirm, exact: true }),
    alert: dialog.getByRole("alert"),
    ringing: page.getByRole("status").filter({ hasText: t.ringing }),
  };
}

test("SUI-08 after a lost answer the retry sends the same key", async ({ page }) => {
  const { state, confirm, alert, ringing } = await setup(page, "cut");
  await confirm.click();
  await expect(alert).toHaveText(t.error.failed);
  await confirm.click();
  await expect(ringing).toBeVisible();
  expect(state.keys).toHaveLength(2);
  expect(state.keys[1]).toBe(state.keys[0]);
  expect(state.unexpected).toEqual([]);
});

test("SUI-08 60 s later a tap sends a new key, and the ringing line goes after 60 s", async ({
  page,
}) => {
  const { state, confirm, alert, ringing } = await setup(page, "cut");
  await confirm.click();
  await expect(alert).toHaveText(t.error.failed);
  await page.clock.fastForward(60_000);
  await confirm.click();
  await expect(ringing).toBeVisible();
  expect(state.keys).toHaveLength(2);
  expect(state.keys[1]).not.toBe(state.keys[0]);
  await page.clock.fastForward(60_000);
  await expect(ringing).toHaveCount(0);
});

test("SUI-08 after callUnknown the next tap sends a new key", async ({ page }) => {
  const { state, button, dialog, confirm, alert, ringing } = await setup(page, {
    status: 503,
    reason: "callUnknown",
  });
  await confirm.click();
  await expect(alert).toHaveText(t.error.callUnknown);
  await dialog.getByRole("button", { name: t.close }).click();
  await button.click();
  await confirm.click();
  await expect(ringing).toBeVisible();
  expect(state.keys).toHaveLength(2);
  expect(state.keys[1]).not.toBe(state.keys[0]);
});

test("SUI-08 callLimit is said, and the button is gone once closed", async ({ page }) => {
  const { button, dialog, confirm, alert } = await setup(page, {
    status: 409,
    reason: "callLimit",
  });
  await confirm.click();
  await expect(alert).toHaveText(t.error.callLimit);
  await dialog.getByRole("button", { name: t.close }).click();
  await expect(dialog).toBeHidden();
  await expect(button).toHaveCount(0);
});

test("SUI-08 callClosed reads the page again", async ({ page }) => {
  const { state, confirm, alert } = await setup(page, { status: 409, reason: "callClosed" });
  const reads = state.orderReads;
  await confirm.click();
  await expect(alert).toHaveText(t.error.callClosed);
  await expect.poll(() => state.orderReads).toBeGreaterThan(reads);
});

test("SUI-08 a double tap sends one request", async ({ page }) => {
  const { state, confirm, ringing } = await setup(page, "hold");
  await confirm.dblclick();
  await expect.poll(() => state.keys.length).toBe(1);
  state.release();
  await expect(ringing).toBeVisible();
  expect(state.keys).toHaveLength(1);
});
