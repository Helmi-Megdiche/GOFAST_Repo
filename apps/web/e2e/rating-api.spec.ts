import { type Page, type Route } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { expect, offContract, test } from "./contract";
import { apiError, CLOSED_CHAT, NOTIFICATIONS, uuid } from "./contract-fixtures";
import { axe, leavesOnce } from "./helpers";

/**
 * ESP-07 on the API adapter: GET and PUT /v1/orders/{id}/rating. Every /v1 call is answered here.
 * Fake names and phones only.
 */

const ID = uuid(2001);
const CODE = "FG-5A1D-0008";
const RATING = `/v1/orders/${ID}/rating`;
const ACCOUNT_ID = uuid(1);

type Rating = components["schemas"]["OrderRating"];

const open: Rating = {
  state: "open",
  open_until: "2026-12-10T10:00:00Z",
  driver_first_name: "Sami",
  rated_by: null,
  rating: null,
};
const rated: Rating = {
  state: "rated",
  open_until: null,
  driver_first_name: null,
  rated_by: "customer",
  rating: { stars: 4, tags: ["fast"], comment: "Merci", rated_at: "2026-11-11T09:00:00Z" },
};
const byRecipient: Rating = {
  state: "rated",
  open_until: null,
  driver_first_name: null,
  rated_by: "recipient",
  rating: null,
};

const me = {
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

const order: components["schemas"]["Order"] = {
  id: ID,
  tracking_number: CODE,
  address_unconfirmed: false,
  departure: { zone_id: uuid(11), zone_name: "Tunis" },
  arrival: { zone_id: uuid(12), zone_name: "Sfax" },
  pickup_slot: { start_at: "2026-11-10T08:00:00Z", end_at: "2026-11-10T10:00:00Z" },
  status: "delivered",
  service: "express",
  payment_mode: "cashPickup",
  freight_payer: "sender",
  total_millimes: 12500,
  cod_total_millimes: 0,
  lines: [{ kind: "base", unit_millimes: 12500, count: 1, millimes: 12500 }],
  created_at: "2026-11-10T08:00:00Z",
  eta_at: null,
  sender: { name: "Amel Test", phone: "+21698000001", address: "1 rue A", city: "Tunis" },
  recipient: { name: "Sami Test", phone: "+21698000002", address: "2 rue B", city: "Sfax" },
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
      proof_at: "2026-11-10T11:00:00Z",
      status: "handed_over",
      attempts: 0,
      cod_millimes: 0,
    },
  ],
  loss_reported: false,
  cancel: null,
  cancel_option: { option: "none", fee_millimes: null },
  fragile: false,
};

type Reply = { status: number; body: unknown } | "abort";

async function fakeApi(page: Page) {
  const state = {
    rating: () => ({ status: 200, body: open }) as Reply,
    put: () => ({ status: 200, body: rated }) as Reply,
    order: () => order,
    puts: [] as unknown[],
    reads: 0,
    unexpected: [] as string[],
  };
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
  const fixed: Record<string, unknown> = {
    "GET /v1/me": me,
    "GET /v1/orders": { items: [order], next_cursor: null },
    [`GET /v1/orders/${ID}/proofs`]: { items: [] },
    [`GET /v1/orders/${ID}/cash-receipts`]: { items: [] },
    [`GET /v1/orders/${ID}/chat`]: CLOSED_CHAT,
    [`GET /v1/tracking/${CODE}`]: {
      status: "delivered",
      eta_at: null,
      history: [{ status: "delivered", at: "2026-11-10T11:00:00Z" }],
      from_city: "Tunis",
      to_city: "Sfax",
      parcel_count: 1,
      parcel_outcomes: ["handed_over"],
    },
  };
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const key = `${request.method()} ${new URL(request.url()).pathname}`;
    let reply: Reply | undefined;
    if (key === `GET ${RATING}`) {
      state.reads += 1;
      reply = state.rating();
    } else if (key === `PUT ${RATING}`) {
      state.puts.push(request.postDataJSON());
      reply = state.put();
    } else if (key === `GET /v1/orders/${ID}`)
      reply = { status: 200, body: { ...state.order(), events: [] } };
    else if (key in fixed) reply = { status: 200, body: fixed[key] };
    if (!reply) {
      state.unexpected.push(key);
      return route.fulfill({
        status: 501,
        headers: offContract("not faked by this spec: the test fails on state.unexpected"),
      });
    }
    if (reply === "abort") return route.abort("failed");
    return route.fulfill({ status: reply.status, json: reply.body });
  });
  return state;
}

const openOrder = (page: Page) => page.goto(`/fr/compte/commandes/${CODE}`);
const choose = (page: Page) => page.locator("main fieldset label").nth(3).click();
const send = (page: Page) => page.getByRole("button", { name: "Envoyer" }).click();
const refusal = (reason: string): Reply => ({
  status: 409,
  body: apiError(409, [{ name: "stars", reason }], "STATE_CONFLICT"),
});

test("ESP-07 the PUT sends the stars, words and comment, and thanks", async ({ page }) => {
  const api = await fakeApi(page);
  await openOrder(page);
  await expect(page.getByText("Sami a livré votre colis", { exact: true })).toBeVisible();
  await choose(page);
  await page.getByRole("button", { name: "Rapide" }).click();
  await page.getByRole("textbox", { name: "Commentaire (facultatif)" }).fill("Merci");
  await send(page);
  await expect(page.getByText("Merci pour votre note.")).toBeVisible();
  expect(api.puts).toEqual([{ stars: 4, tags: ["fast"], comment: "Merci" }]);
  expect(await axe(page), "axe violations").toEqual([]);
  expect(api.unexpected).toEqual([]);
});

test("ESP-07 S2: a 401 on send leaves for sign-in once", async ({ page }) => {
  const api = await fakeApi(page);
  api.put = () => ({ status: 401, body: apiError(401) });
  await openOrder(page);
  await choose(page);
  await leavesOnce(page, () => send(page), /\/fr\/connexion\?next=%2Fcompte%2Fcommandes%2F/);
});

test("ESP-07 409 alreadyRated says so and reads the order again", async ({ page }) => {
  const api = await fakeApi(page);
  api.put = () => {
    api.rating = () => ({ status: 200, body: byRecipient });
    return refusal("alreadyRated");
  };
  await openOrder(page);
  await choose(page);
  const before = api.reads;
  await send(page);
  await expect(page.getByText("Cette livraison a déjà été notée.")).toBeVisible();
  await expect(page.getByText("Le destinataire a déjà noté cette livraison.")).toBeVisible();
  await expect(page.getByRole("radio")).toHaveCount(0);
  expect(api.reads).toBeGreaterThan(before);
});

test("ESP-07 409 ratingClosed says the delay is over", async ({ page }) => {
  const api = await fakeApi(page);
  api.put = () => refusal("ratingClosed");
  await openOrder(page);
  await choose(page);
  await send(page);
  await expect(page.getByText("Le délai pour noter cette livraison est dépassé.")).toBeVisible();
  await expect(page.getByRole("radio")).toHaveCount(0);
});

for (const [name, reply] of [
  ["a cut", "abort"],
  ["a 500", { status: 500, body: apiError(500) }],
] as const) {
  test(`ESP-07 ${name} on send keeps what was typed`, async ({ page }) => {
    const api = await fakeApi(page);
    api.put = () => reply;
    await openOrder(page);
    await choose(page);
    await page.getByRole("textbox", { name: "Commentaire (facultatif)" }).fill("Merci");
    await send(page);
    await expect(page.getByText("L'envoi a échoué. Réessayez.")).toBeVisible();
    await expect(page.getByRole("textbox")).toHaveValue("Merci");
    await expect(page.getByRole("radio", { name: "4 étoiles" })).toBeChecked();
    api.put = () => ({ status: 200, body: rated });
    await send(page);
    await expect(page.getByText("Merci pour votre note.")).toBeVisible();
  });
}

test("ESP-07 AC15 without a first name (closed account) the card still asks, and names nobody", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.rating = () => ({ status: 200, body: { ...open, driver_first_name: null } });
  await openOrder(page);
  await expect(page.getByRole("radio")).toHaveCount(5);
  await expect(page.getByText(/livré votre colis|livré vos colis/)).toHaveCount(0);
  expect(await axe(page), "axe violations").toEqual([]);
});

test("ESP-07 AC15 with several parcels the card names the driver without saying they delivered them all", async ({
  page,
}) => {
  const api = await fakeApi(page);
  const two = {
    ...order,
    parcels: [order.parcels[0]!, { ...order.parcels[0]!, id: uuid(22), index: 2, barcode: "BC-2" }],
  };
  api.order = () => two;
  await openOrder(page);
  await expect(page.getByText("Votre livreur : Sami", { exact: true })).toBeVisible();
  await expect(page.getByText(/a livré/)).toHaveCount(0);
});

test("ESP-07 a failed read shows the order and no card", async ({ page }) => {
  const api = await fakeApi(page);
  api.rating = () => ({ status: 500, body: apiError(500) });
  await openOrder(page);
  await expect(page.getByRole("list", { name: "Historique de la commande" })).toBeVisible();
  await expect.poll(() => api.reads).toBeGreaterThan(0);
  await expect(page.getByRole("radio")).toHaveCount(0);
  await expect(page.getByText("Comment s'est passée la livraison ?")).toHaveCount(0);
  expect(api.unexpected).toEqual([]);
});
