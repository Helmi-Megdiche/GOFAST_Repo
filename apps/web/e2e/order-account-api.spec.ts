import path from "node:path";
import { deflateSync } from "node:zlib";
import { type Locator, type Page, type Route } from "@playwright/test";
import { expect, offContract, test } from "./contract";
import { apiError, CLOSED_CHAT, uuid } from "./contract-fixtures";
import type { components } from "@fastgo/contract";
import { axe, MORNING, noOverflow, SHOTS } from "./helpers";
import { ACCOUNTS, funnelReply, meFor, orderFor, ZONES } from "./funnel-api";
import { fillSender, payAndAccept, start, textbox, toReview } from "./flow";

/**
 * GH-125: what the order flow asks about the account, on the api adapter (playwright.api.config.ts).
 * Every /v1 call is answered here. The mock tables hold answers that would skip the code or show a
 * balance: the page must not read them (RV-28, RV-30). Fake names and phones only.
 */

type Row = Record<string, unknown>;
type Order = components["schemas"]["Order"];
type OrderDetail = components["schemas"]["OrderDetail"];
type Me = components["schemas"]["Me"];
type OrderCreate = components["schemas"]["OrderCreate"];
type Call = {
  method: string;
  path: string;
  body: Row | null;
  key: string | undefined;
  cookie: string | undefined;
};
type Reply = { status: number; body?: unknown };

const PHONE = "+216 20 000 000";
const CHECK_IDS = ["5b0f6a1e-3c5d-4f43-9a58-2a7b6a0c9d11", "6c1a7b2f-4d6e-4a54-8b69-3b8c7b1d0e22"];
const UNAVAILABLE =
  "Le service ne répond pas pour le moment. Vos informations sont conservées : réessayez dans un instant.";

const me = meFor;

const refusal = (reason: string): Reply => ({
  status: 422,
  body: apiError(422, [{ name: "phone_check_id", reason }]),
});

const NUMBER = "FG-5A1C-0007";
const ORDER_ID = "0b6f7f0e-1111-4222-8333-444455556666";
/** Not the name the flow types ("Amel B."): only the API can put it on the screen (GH-137). */
const API_RECIPIENT = "Salma Test";

const apiOrder: OrderDetail = {
  id: ORDER_ID,
  tracking_number: NUMBER,
  address_unconfirmed: false,
  cod_total_millimes: 0,
  departure: { zone_id: ZONES.tunis, zone_name: "Tunis" },
  arrival: { zone_id: ZONES.marsa, zone_name: "Sfax" },
  pickup_slot: {
    start_at: MORNING.toISOString(),
    end_at: new Date(MORNING.getTime() + 2 * 3_600_000).toISOString(),
  },
  status: "confirmed",
  service: "express",
  payment_mode: "cashPickup",
  freight_payer: "sender",
  total_millimes: 12500,
  lines: [{ kind: "base", unit_millimes: 12500, count: 1, millimes: 12500 }],
  created_at: MORNING.toISOString(),
  eta_at: null,
  sender: { name: "Nour Test", phone: "+21620000000", address: "1 rue A", city: "Tunis" },
  recipient: { name: API_RECIPIENT, phone: "+21650000000", address: "2 rue B", city: "Sfax" },
  parcels: [
    {
      id: uuid(301),
      index: 1,
      barcode: "BC-1",
      type: "medium",
      weight_declared_g: 2000,
      weight_measured_g: null,
      weight_tolerance_g: 500,
      cod_millimes: 0,
      proof_level: "codeOrPhotoWithPosition",
      proof_at: null,
      status: "to_collect",
      attempts: 0,
    },
  ],
  loss_reported: false,
  cancel: null,
  cancel_option: { option: "free", fee_millimes: null },
  fragile: false,
  events: [{ status: "received", at: MORNING.toISOString() }],
};

/** The list keeps the `Order`: no `events`. */
const listed = ({ events: _events, ...order }: OrderDetail): Order => order;

/** What the API says once an order is over: the stored record, and nothing left to cancel. */
const NO_CANCEL: Order["cancel_option"] = { option: "none", fee_millimes: null };
const CANCELED: Pick<Order, "cancel" | "cancel_option"> = {
  cancel: { at: MORNING.toISOString(), fee: "none", fee_millimes: null },
  cancel_option: NO_CANCEL,
};

/** A fake /v1. `account: null` is a guest (GET /v1/me answers 401, no session copy). */
async function fakeApi(page: Page, opts: { account?: string | null; me?: Partial<Me> } = {}) {
  const account = opts.account === undefined ? ACCOUNTS.customer : opts.account;
  const state = {
    me:
      account === null
        ? null
        : (me({ account_id: account, user_id: account, ...opts.me }) as Me | null),
    meStatus: null as number | null,
    /** When set, GET /v1/me waits for it. */
    meGate: null as Promise<void> | null,
    /** The account that POST /v1/sessions signs in. */
    signsIn: me() as Me,
    /** Whether the 201 of a guest order opens a session (false: a replay, R202). */
    guestSession: true,
    orders: [] as Reply[],
    /** When set, every read of the placed order answers it. A 401 also ends the session. */
    readStatus: null as number | null,
    /** The list answer of GET /v1/orders?tracking=, given for the placed number only. */
    found: [listed(apiOrder)],
    /** The answer of GET /v1/orders/{id}. */
    order: apiOrder as OrderDetail,
    cancelStatus: 200,
    /** The order once a cancel answered, whatever it answered (GH-141). */
    afterCancel: null as OrderDetail | null,
    /** When set, every read of the order fails once the cancel has arrived. */
    failReadsAfterCancel: false,
    calls: [] as Call[],
    unexpected: [] as string[],
  };
  if (account !== null) {
    await page.addInitScript((id) => {
      // Once only: a later page load must not bring back a copy that a 401 removed (GH-143).
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem(
        "fg.mock.session",
        JSON.stringify({
          accountId: id,
          userId: id,
          role: null,
          kind: "customer",
          contract: null,
          phoneVerified: true,
          maskedPhone: "+216 ** *** 000",
        }),
      );
    }, account);
  }
  let checks = 0;
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const raw = request.postData();
    const key = `${request.method()} ${path}`;
    const headers = await request.allHeaders();
    state.calls.push({
      method: request.method(),
      path,
      body: raw ? (JSON.parse(raw) as Row) : null,
      key: headers["idempotency-key"],
      cookie: headers.cookie,
    });
    let reply: Reply;
    const funnel = funnelReply(key, raw ? JSON.parse(raw) : null);
    if (funnel) {
      reply = funnel;
    } else if (key === "GET /v1/me") {
      if (state.meGate) await state.meGate;
      reply = state.meStatus
        ? { status: state.meStatus, body: apiError(state.meStatus) }
        : state.me
          ? { status: 200, body: state.me }
          : { status: 401, body: apiError(401) };
    } else if (key === "POST /v1/sessions") {
      state.me = state.signsIn;
      reply = { status: 201, body: state.me };
    } else if (key === "GET /v1/me/addresses" || key === "GET /v1/me/recipients") {
      reply = state.me ? { status: 200, body: [] } : { status: 401, body: apiError(401) };
    } else if (key === "POST /v1/phone-checks") {
      reply = {
        status: 202,
        body: {
          expires_at: new Date(MORNING.getTime() + 300_000).toISOString(),
          resend_at: new Date(MORNING.getTime() + 60_000).toISOString(),
        },
      };
    } else if (key === "POST /v1/phone-checks/verify") {
      reply = {
        status: 200,
        body: {
          phone_check_id: CHECK_IDS[checks++],
          valid_until: new Date(MORNING.getTime() + 600_000).toISOString(),
        },
      };
    } else if (key === "POST /v1/orders") {
      reply = state.orders.shift() ?? {
        status: 201,
        body: orderFor(JSON.parse(raw!) as OrderCreate, { id: ORDER_ID, tracking_number: NUMBER }),
      };
      // CMD-03: the 201 of a guest sets the session cookie of the light account. A replay sets none (R202).
      if (reply.status === 201 && !state.me && state.guestSession) state.me = state.signsIn;
      if (reply.status === 401) state.me = null;
    } else if (key === "GET /v1/recurring-orders") {
      // CMD-11: the home also asks whether a recurring order waits.
      reply = { status: 200, body: { items: [] } };
    } else if (
      key === "GET /v1/orders" ||
      key === `GET /v1/orders/${ORDER_ID}` ||
      key === `GET /v1/tracking/${NUMBER}`
    ) {
      if (state.readStatus === 401) state.me = null;
      reply = state.readStatus
        ? { status: state.readStatus, body: apiError(state.readStatus) }
        : key === "GET /v1/orders"
          ? {
              status: 200,
              body: {
                items: url.searchParams.get("tracking") === NUMBER ? state.found : [],
                next_cursor: null,
              },
            }
          : key === `GET /v1/orders/${ORDER_ID}`
            ? { status: 200, body: state.order }
            : {
                status: 200,
                body: {
                  status: "confirmed",
                  eta_at: null,
                  history: [{ status: "received", at: MORNING.toISOString() }],
                  from_city: "Tunis",
                  to_city: "Sfax",
                  parcel_count: 1,
                  parcel_outcomes: ["to_collect"],
                },
              };
    } else if (key === `GET /v1/orders/${ORDER_ID}/chat`) {
      // ESP-07: asked by C03 for every order.
      reply = { status: 200, body: CLOSED_CHAT };
    } else if (key === `GET /v1/orders/${ORDER_ID}/cash-receipts`) {
      // LIV-08: asked by C03 for every order.
      reply = { status: 200, body: { items: [] } };
    } else if (key === `POST /v1/orders/${ORDER_ID}/cancel`) {
      if (state.cancelStatus === 401) state.me = null;
      if (state.afterCancel) state.order = state.afterCancel;
      if (state.failReadsAfterCancel) state.readStatus = 500;
      reply = {
        status: state.cancelStatus,
        body:
          state.cancelStatus === 200
            ? { status: "canceled", fee: "none" }
            : state.cancelStatus === 409
              ? apiError(409, [{ name: "status", reason: "state" }])
              : apiError(state.cancelStatus),
      };
    } else {
      state.unexpected.push(key);
      reply = { status: 501 };
    }
    await route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
      headers: state.unexpected.includes(key)
        ? offContract("501 fallback: a call this spec does not fake, caught by state.unexpected")
        : undefined,
    });
  });
  const calls = (key: string) => state.calls.filter((c) => `${c.method} ${c.path}` === key);
  return { state, calls };
}

type Api = Awaited<ReturnType<typeof fakeApi>>;

const validate = (page: Page) => page.getByRole("button", { name: "Valider la commande" });
const REFUSED = "Votre téléphone doit être vérifié par SMS.";
const NOTE = /Nous vérifions votre téléphone par SMS/;

async function review(page: Page, phone = PHONE) {
  await start(page);
  await toReview(page, phone);
  await payAndAccept(page);
}

/** The code step, once its form is ready (RV-10: React attached). */
async function enterCode(page: Page) {
  await expect(page).toHaveURL(/\/commander\/code$/);
  await page.waitForFunction(() => {
    const box = document.querySelector('main input[autocomplete="one-time-code"]');
    return !!box && Object.keys(box).some((key) => key.startsWith("__reactProps"));
  });
  await textbox(page, "Code à 6 chiffres").fill("123456");
  await page.getByRole("button", { name: "Vérifier" }).click();
}

async function created(page: Page, api: Api) {
  await expect(page).toHaveURL(/\/commander\/confirmation\?n=FG-/);
  expect(api.state.unexpected, "/v1 calls nobody planned").toEqual([]);
}

test("the account's own verified phone: no code step, no phone_check_id", async ({ page }) => {
  const api = await fakeApi(page);
  await review(page);
  await validate(page).click();
  await created(page, api);
  expect(api.calls("POST /v1/phone-checks")).toHaveLength(0);
  expect(api.calls("POST /v1/orders")).toHaveLength(1);
  expect(api.calls("POST /v1/orders")[0]!.body).not.toHaveProperty("phone_check_id");
});

test("another phone: the code comes from the API and createOrder carries phone_check_id", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: { phone: "+21655123456" } });
  await review(page);
  await validate(page).click();
  await enterCode(page);
  await created(page, api);
  expect(api.calls("POST /v1/phone-checks").map((c) => c.body)).toEqual([
    { phone: "+21620000000", purpose: "order" },
  ]);
  expect(api.calls("POST /v1/phone-checks/verify")[0]!.body).toEqual({
    phone: "+21620000000",
    purpose: "order",
    code: "123456",
  });
  expect(api.calls("POST /v1/orders")[0]!.body?.phone_check_id).toBe(CHECK_IDS[0]);
});

test("a phone the mock calls verified still needs a code (RV-28, RV-30)", async ({ page }) => {
  const api = await fakeApi(page, { me: { phone: "+21698000001", phone_verified: false } });
  await review(page, "+216 98 000 001");
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/code$/);
  expect(api.calls("POST /v1/orders")).toHaveLength(0);
});

test("CMD-03 R102: a guest verifies the phone by code, the order is placed and the light account is signed in", async ({
  page,
}) => {
  const api = await fakeApi(page, { account: null });
  await review(page);
  await validate(page).click();
  await enterCode(page);
  await created(page, api);
  expect(api.calls("POST /v1/phone-checks").map((c) => c.body)).toEqual([
    { phone: "+21620000000", purpose: "order" },
  ]);
  expect(api.calls("POST /v1/orders").map((c) => c.body?.phone_check_id)).toEqual([CHECK_IDS[0]]);
  // The session of the 201 is used: W16 reads the order, no sign-in.
  await expect(page.getByRole("button", { name: "Annuler la commande" })).toBeVisible();
  await expect(page).toHaveURL(/\/commander\/confirmation\?n=FG-/);
});

test("CMD-03: a guest who opens the code step directly gets the code, not the sign-in page", async ({
  page,
}) => {
  const api = await fakeApi(page, { account: null });
  await review(page);
  await page.goto("/fr/commander/code");
  await enterCode(page);
  await created(page, api);
});

test("GET /v1/me fails: a notice, and nothing is sent", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.meStatus = 500;
  await review(page);
  await validate(page).click();
  await expect(
    page.locator("main").getByRole("alert").filter({ hasText: UNAVAILABLE }),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/commander\/verification$/);
  expect(api.calls("POST /v1/phone-checks")).toHaveLength(0);
  expect(api.calls("POST /v1/orders")).toHaveLength(0);

  // The service answers again: the same button goes through.
  api.state.meStatus = null;
  await validate(page).click();
  await created(page, api);
});

test("the click asks again: the answer of the page opening is not reused", async ({ page }) => {
  const api = await fakeApi(page);
  await review(page);
  await expect.poll(() => api.calls("GET /v1/me").length).toBeGreaterThan(0);
  api.state.me = me({ phone: "+21655123456" });
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/code$/);
  expect(api.calls("POST /v1/orders")).toHaveLength(0);
});

test("the SMS note shows for a phone to verify, not for the account's own", async ({ page }) => {
  const api = await fakeApi(page, { me: { phone: "+21655123456" } });
  await review(page);
  await expect(page.locator("main p").filter({ hasText: NOTE })).toBeVisible();

  api.state.me = me();
  await page.reload();
  await expect.poll(() => api.calls("GET /v1/me").length).toBeGreaterThan(1);
  await expect(page.locator("main p").filter({ hasText: NOTE })).toHaveCount(0);
});

test("CMD-03: a guest sees the SMS note: the next click sends a code", async ({ page }) => {
  await fakeApi(page, { account: null });
  await review(page);
  await expect(page.locator("main p").filter({ hasText: NOTE })).toBeVisible();
});

test("GH-143: a session ended since the page opened goes to sign-in, not to a code", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: { phone: "+21655123456" } });
  await review(page);
  await expect(page.locator("main p").filter({ hasText: NOTE })).toBeVisible();
  api.state.me = null;
  await validate(page).click();
  await expect(page).toHaveURL(BACK_TO_REVIEW);
  expect(api.calls("POST /v1/phone-checks")).toHaveLength(0);
  expect(api.calls("POST /v1/orders")).toHaveLength(0);
});

const HAS_ACCOUNT: Reply = {
  status: 422,
  body: apiError(422, [{ name: "sender.phone", reason: "accountExists" }]),
};
const EXISTS = "Ce numéro a déjà un compte.";
const GUEST_TEXT = "Votre commande est liée au téléphone de l'expéditeur.";

test("CMD-03 R101: a guest whose phone has an account signs in, and the order goes through without a new code", async ({
  page,
}) => {
  const api = await fakeApi(page, { account: null });
  api.state.orders.push(HAS_ACCOUNT);
  await review(page);
  await validate(page).click();
  await enterCode(page);
  await expect(card(page).getByRole("heading", { name: EXISTS })).toBeVisible();
  // Time for a wrong redirect to happen.
  await page.waitForTimeout(300);
  await expect(page).toHaveURL(/\/fr\/commander\/code$/);
  expect(await storedDraft(page)).toContain("Amel B.");
  await card(page).getByRole("link", { name: "Se connecter" }).click();
  await expect(page).toHaveURL(BACK_TO_REVIEW);
  await signIn(page);
  await expect(page).toHaveURL(/\/fr\/commander\/verification$/);
  await validate(page).click();
  await created(page, api);
  expect(api.calls("POST /v1/phone-checks")).toHaveLength(1);
  expect(api.calls("POST /v1/orders")[1]!.body).not.toHaveProperty("phone_check_id");
});

test("CMD-03: a retry refused for an existing account says so on the review", async ({ page }) => {
  const api = await fakeApi(page, { account: null });
  api.state.orders.push({ status: 500, body: apiError(500) }, HAS_ACCOUNT);
  await review(page);
  await validate(page).click();
  await enterCode(page);
  await page.getByRole("button", { name: RETRY }).click();
  const alert = card(page).getByRole("alert").filter({ hasText: EXISTS });
  await expect(alert.getByRole("link", { name: "Se connecter" })).toBeVisible();
  await expect(page).toHaveURL(/\/fr\/commander\/verification$/);
});

test("CMD-03 R202: a guest whose 201 is a replay sees the number, without sign-in", async ({
  page,
}) => {
  const api = await fakeApi(page, { account: null });
  api.state.guestSession = false;
  api.state.orders.push({ status: 500, body: apiError(500) });
  await review(page);
  await validate(page).click();
  await enterCode(page);
  await page.getByRole("button", { name: RETRY }).click();
  await created(page, api);
  await expect(card(page).getByText(NUMBER)).toBeVisible();
  await expect(card(page).getByText(GUEST_TEXT)).toBeVisible();
  await expect(card(page).getByRole("link", { name: "Choisir un mot de passe" })).toHaveAttribute(
    "href",
    "/fr/mot-de-passe",
  );
  await expect(card(page).getByRole("link", { name: "Nouvelle commande" })).toBeVisible();
  await page.setViewportSize({ width: 360, height: 900 });
  expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
  expect(await axe(page)).toEqual([]);
  // A reload of this tab keeps it; no order is read without a session.
  await page.reload();
  await expect(card(page).getByText(GUEST_TEXT)).toBeVisible();
  expect(orderReads(api)).toEqual([]);
  await expect(page).toHaveURL(/\/fr\/commander\/confirmation\?n=FG-/);
  // Any other number is not this tab's: sign-in.
  await page.goto("/fr/commander/confirmation?n=FG-5A1C-0008");
  await expect(page).toHaveURL(/\/fr\/connexion\?next=/);
});

test("R202: a guest's lost order, then a sign-in as someone else: the retry is still the guest's, same key", async ({
  page,
  baseURL,
}) => {
  const api = await fakeApi(page, { account: null });
  api.state.orders.push({ status: 500, body: apiError(500) });
  api.state.signsIn = me({ phone: "+21655123456" });
  api.state.found = [];
  await review(page);
  await validate(page).click();
  await enterCode(page);
  await expect(page.getByRole("button", { name: RETRY })).toBeVisible();
  await page.context().addCookies([{ name: "fake_session", value: "other", url: baseURL! }]);
  await page.goto("/fr/connexion?next=%2Fcommander%2Fverification");
  await signIn(page);
  await expect(page).toHaveURL(/\/fr\/commander\/verification$/);
  await page.getByRole("button", { name: RETRY }).click();
  await created(page, api);
  const [first, second, ...more] = api.calls("POST /v1/orders");
  expect(more).toEqual([]);
  expect(second!.key).toBe(first!.key);
  expect(second!.body).toEqual(first!.body);
  expect(second!.cookie ?? "").not.toContain("fake_session");
  await expect.poll(() => api.calls("GET /v1/orders")[0]?.cookie).toContain("fake_session");
  await expect(card(page).getByText(GUEST_TEXT)).toBeVisible();
});

test("R202: a session this device forgot, then found again: the retry is still that account's, same key", async ({
  page,
  baseURL,
}) => {
  const api = await fakeApi(page);
  await page.context().addCookies([{ name: "fake_session", value: "mine", url: baseURL! }]);
  api.state.orders.push({ status: 500, body: apiError(500) });
  await review(page);
  await page.evaluate(() => localStorage.removeItem("fg.mock.session"));
  await validate(page).click();
  await expect(page.getByRole("button", { name: RETRY })).toBeVisible();
  await page.goto("/fr/compte");
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("fg.mock.session")))
    .not.toBeNull();
  await page.goto("/fr/commander/verification");
  await page.getByRole("button", { name: RETRY }).click();
  await created(page, api);
  const sent = api.calls("POST /v1/orders");
  expect(sent).toHaveLength(2);
  expect(sent[1]!.key).toBe(sent[0]!.key);
  for (const { cookie } of sent) expect(cookie).toContain("fake_session");
});

test("R202: another tab retried the lost order: this tab's retry shows that order, no second one", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.orders.push({ status: 500, body: apiError(500) });
  await review(page);
  await validate(page).click();
  await expect(page.getByRole("button", { name: RETRY })).toBeVisible();

  const other = await page.context().newPage();
  const otherApi = await fakeApi(other);
  await other.clock.install({ time: MORNING });
  await other.goto("/fr/commander/verification");
  await other.getByRole("button", { name: RETRY }).click();
  await created(other, otherApi);

  await page.getByRole("button", { name: RETRY }).click();
  await created(page, api);
  await expect(card(page).getByText(NUMBER)).toBeVisible();
  expect(api.calls("POST /v1/orders")).toHaveLength(1);
  expect(otherApi.calls("POST /v1/orders").map((c) => c.key)).toEqual(
    api.calls("POST /v1/orders").map((c) => c.key),
  );
});

test("R205: another tab's retry was refused for its price: this tab's retry sends nothing before the new price is accepted", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.orders.push({ status: 500, body: apiError(500) });
  await review(page);
  await validate(page).click();
  await expect(page.getByRole("button", { name: RETRY })).toBeVisible();

  const other = await page.context().newPage();
  const otherApi = await fakeApi(other);
  otherApi.state.orders.push({ status: 410, body: apiError(410) });
  await other.clock.install({ time: MORNING });
  await other.goto("/fr/commander/verification");
  const accept = (tab: Page) => tab.getByRole("button", { name: "Accepter le nouveau prix" });
  await other.getByRole("button", { name: RETRY }).click();
  await expect(accept(other)).toBeVisible();

  await page.getByRole("button", { name: RETRY }).click();
  await expect(accept(page)).toBeVisible();
  await expect(page.getByRole("button", { name: RETRY })).toHaveCount(0);
  // aria-disabled until the price is accepted: a click all the same.
  await validate(page).click({ force: true });
  await expect(page).toHaveURL(/\/commander\/verification$/);
  expect(api.calls("POST /v1/orders")).toHaveLength(1);
  await accept(page).click();
  await validate(page).click();
  await created(page, api);
  expect(api.calls("POST /v1/orders")).toHaveLength(2);
});

test("R205: a new price not accepted yet is not ordered from the code step", async ({ page }) => {
  const api = await fakeApi(page, { account: null });
  await review(page);
  await validate(page).click();
  await expect(textbox(page, "Code à 6 chiffres")).toBeVisible();
  // The price was asked again elsewhere (W15 in another tab, or Back then Forward), not accepted.
  await page.evaluate(() => {
    const key = "fg.order.draft.v1";
    const draft = JSON.parse(localStorage.getItem(key)!) as object;
    localStorage.setItem(key, JSON.stringify({ ...draft, acceptedQuoteId: "an-older-quote" }));
  });
  await enterCode(page);
  await expect(page).toHaveURL(/\/commander\/verification$/);
  await expect(page.getByRole("button", { name: "Accepter le nouveau prix" })).toBeVisible();
  expect(api.calls("POST /v1/orders")).toHaveLength(0);

  // The checked phone is kept: no second SMS once the price is accepted.
  await page.getByRole("button", { name: "Accepter le nouveau prix" }).click();
  await validate(page).click();
  await created(page, api);
  expect(api.calls("POST /v1/phone-checks")).toHaveLength(1);
});

test("R202: the session ends before the retry: sign-in, then the same key and bytes", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.orders.push({ status: 500, body: apiError(500) });
  await review(page);
  await validate(page).click();
  await expect(page.getByRole("button", { name: RETRY })).toBeVisible();
  api.state.me = null;
  await page.getByRole("button", { name: RETRY }).click();
  await expect(page).toHaveURL(BACK_TO_REVIEW);
  await signIn(page);
  await expect(page).toHaveURL(/\/fr\/commander\/verification$/);
  await page.getByRole("button", { name: RETRY }).click();
  await created(page, api);
  const sent = api.calls("POST /v1/orders");
  expect(sent).toHaveLength(2);
  expect(sent[1]!.key).toBe(sent[0]!.key);
  expect(sent[1]!.body).toEqual(sent[0]!.body);
});

test("GH-143: the session ends on the code step: sign-in, no order as a guest", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: { phone: "+21655123456" } });
  await review(page);
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/code$/);
  await expect(textbox(page, "Code à 6 chiffres")).toBeVisible();
  api.state.me = null;
  await enterCode(page);
  await expect(page).toHaveURL(BACK_TO_REVIEW);
  expect(api.calls("POST /v1/orders")).toHaveLength(0);
});

test("GET /v1/me fails on the code step: the review says why", async ({ page }) => {
  const api = await fakeApi(page, { me: { phone: "+21655123456" } });
  await review(page);
  api.state.meStatus = 500;
  await page.goto("/fr/commander/code");
  await expect(page).toHaveURL(/\/fr\/commander\/verification$/);
  await expect(
    page.locator("main").getByRole("alert").filter({ hasText: UNAVAILABLE }),
  ).toBeVisible();
  expect(api.calls("POST /v1/phone-checks")).toHaveLength(0);
});

test("a double click while GET /v1/me loads sends one order", async ({ page }) => {
  const api = await fakeApi(page);
  await review(page);
  await expect.poll(() => api.calls("GET /v1/me").length).toBeGreaterThan(0);
  const before = api.calls("GET /v1/me").length;
  let release = () => {};
  api.state.meGate = new Promise<void>((resolve) => (release = resolve));
  await validate(page).dblclick();
  await expect.poll(() => api.calls("GET /v1/me").length).toBe(before + 1);
  release();
  await created(page, api);
  // One for the phone, one before the send (who the API takes the order from).
  expect(api.calls("GET /v1/me")).toHaveLength(before + 2);
  expect(api.calls("POST /v1/orders")).toHaveLength(1);
});

test("a refused phone_check_id asks for a new code and sends the new one", async ({ page }) => {
  const api = await fakeApi(page, { me: { phone: "+21655123456" } });
  api.state.orders.push(refusal("invalid"));
  await review(page);
  await validate(page).click();
  await enterCode(page);
  // The review says why, and the next click offers a new code.
  await expect(page).toHaveURL(/\/commander\/verification$/);
  await expect(page.locator("main").getByRole("alert").filter({ hasText: REFUSED })).toBeVisible();
  await validate(page).click();
  await expect.poll(() => api.calls("POST /v1/phone-checks").length).toBe(2);
  await enterCode(page);
  await created(page, api);
  expect(api.calls("POST /v1/orders").map((c) => c.body?.phone_check_id)).toEqual(CHECK_IDS);
});

test("the API asks for a proof though /v1/me says verified: the code is offered, no loop", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.orders.push(refusal("phoneRequired"));
  await review(page);
  await validate(page).click();
  await enterCode(page);
  await created(page, api);
  expect(api.calls("POST /v1/orders").map((c) => c.body?.phone_check_id)).toEqual([
    undefined,
    CHECK_IDS[0],
  ]);
});

test("the code step opened with a verified phone goes back to the review", async ({ page }) => {
  const api = await fakeApi(page);
  await review(page);
  await page.goto("/fr/commander/code");
  await expect(page).toHaveURL(/\/fr\/commander\/verification$/);
  expect(api.calls("POST /v1/phone-checks")).toHaveLength(0);
});

test("no return balance line: the mock balance is not read (R605, RV-28)", async ({ page }) => {
  const api = await fakeApi(page, {
    account: ACCOUNTS.returnDue,
    me: { phone: "+21698000005" },
  });
  await review(page, "+216 98 000 005");
  // The mock holds 7,000 TND of returns for this account.
  await expect(page.locator("main").getByText(/7,000/)).toHaveCount(0);
  await validate(page).click();
  await created(page, api);
});

// W16 on the API (GH-137, CMD-06).

const card = (page: Page) => page.locator("main");
const SIGN_IN_BACK = /\/fr\/connexion\?next=%2Fcommander%2Fconfirmation%3Fn%3DFG-5A1C-0007$/;
const NOT_FOUND = "Aucune commande à afficher.";
const LOAD_ERROR = "Impossible de charger cette commande.";
const NOT_CANCELLABLE = "Cette commande ne peut plus être annulée.";

async function place(page: Page) {
  await review(page);
  await validate(page).click();
}

test("GH-137 CMD-06: W16 on api shows the API's number, slip and pickup window", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await place(page);
  await created(page, api);
  await expect(card(page).getByText(NUMBER)).toBeVisible();
  // CMD-06: the slip and the pickup window come from the API (08:30Z to 10:30Z, shown in Tunis time).
  const slip = card(page).getByRole("link", { name: "Bon de commande", exact: true });
  await expect(slip).toHaveAttribute("href", `/v1/orders/${ORDER_ID}/slip?lang=fr`);
  await expect(card(page).getByText(/Un livreur vient/)).toContainText(
    /le .+, entre 09\sh\s30 et 11\sh\s30/,
  );
  await expect(card(page).getByRole("button", { name: "Annuler la commande" })).toBeVisible();
  // The same order read in Arabic links the Arabic slip.
  await page.goto(`/ar/commander/confirmation?n=${NUMBER}`);
  await expect(card(page).locator("a[download]")).toHaveAttribute(
    "href",
    `/v1/orders/${ORDER_ID}/slip?lang=ar`,
  );
  expect(api.state.unexpected).toEqual([]);
});

test("GH-137: 401 on W16 goes to sign-in and keeps ?n=", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.readStatus = 401;
  await place(page);
  await expect(page).toHaveURL(SIGN_IN_BACK);
});

test("GH-137: 401 on the cancel of W16 goes to sign-in and keeps ?n=", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.cancelStatus = 401;
  await place(page);
  await card(page).getByRole("button", { name: "Annuler la commande" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Oui, annuler" }).click();
  await expect(page).toHaveURL(SIGN_IN_BACK);
});

test('GH-137: a server error on W16 offers retry, not "not found"', async ({ page }) => {
  const api = await fakeApi(page);
  api.state.readStatus = 500;
  await place(page);
  const alert = card(page).getByRole("alert").filter({ hasText: LOAD_ERROR });
  await expect(alert).toBeVisible();
  await expect(card(page).getByText(NOT_FOUND)).toHaveCount(0);

  api.state.readStatus = null;
  await alert.getByRole("button", { name: "Réessayer" }).click();
  await expect(card(page).getByText(NUMBER)).toBeVisible();
});

test('GH-137: an order the account does not have: not found, without "this device"', async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.found = [];
  await page.goto(`/fr/commander/confirmation?n=${NUMBER}`);
  await expect(card(page).getByText(NOT_FOUND)).toBeVisible();
  await expect(card(page).getByText("Aucune commande de votre compte ne correspond")).toBeVisible();
  await expect(card(page).getByText(/sur cet appareil/)).toHaveCount(0);
});

test("GH-137: W16 without ?n= asks no order", async ({ page }) => {
  const api = await fakeApi(page);
  await page.goto("/fr/commander/confirmation");
  await expect(card(page).getByText(NOT_FOUND)).toBeVisible();
  expect(api.calls("GET /v1/orders")).toHaveLength(0);
});

test("GH-137: W16 opened signed out goes to sign-in, no endless wait", async ({ page }) => {
  const api = await fakeApi(page, { account: null });
  await page.goto(`/fr/commander/confirmation?n=${NUMBER}`);
  await expect(page).toHaveURL(SIGN_IN_BACK);
  expect(api.calls("GET /v1/orders")).toHaveLength(0);
});

test("GH-137 S1: a closed account's recipient: no raw key and no SMS line on W16", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.order = {
    ...apiOrder,
    recipient: { name: null, phone: null, address: null, city: null },
  };
  await page.goto(`/fr/commander/confirmation?n=${NUMBER}`);
  await expect(card(page).getByText(NUMBER)).toBeVisible();
  await expect(card(page).getByText("Nous vérifions votre commande")).toBeVisible();
  await expect(card(page).getByText(/i18n:/)).toHaveCount(0);
  await expect(card(page).getByText(/a reçu son lien de suivi/)).toHaveCount(0);
});

test("GH-137 M2: signed out without ?n= is not found, not a sign-in", async ({ page }) => {
  const api = await fakeApi(page, { account: null });
  await page.goto("/fr/commander/confirmation");
  await expect(card(page).getByText(NOT_FOUND)).toBeVisible();
  await expect(page).toHaveURL(/\/fr\/commander\/confirmation$/);
  expect(api.calls("GET /v1/orders")).toHaveLength(0);
});

const checkingStep = (page: Page) =>
  card(page).getByRole("listitem").filter({ hasText: "Nous vérifions votre commande" });

/** The reads W16 makes of the order, whatever the route. */
const orderReads = (api: Api) =>
  api.state.calls
    .filter((c) => c.method === "GET" && /^\/v1\/(orders|tracking)(\/|$)/.test(c.path))
    .map((c) => c.path);

async function cancelOnW16(page: Page) {
  await card(page).getByRole("button", { name: "Annuler la commande" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Oui, annuler" }).click();
}

test("GH-141 CMD-06: W16 reads the order once: list and order, no tracking", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.order = { ...apiOrder, status: "received" };
  await page.goto(`/fr/commander/confirmation?n=${NUMBER}`);
  await expect(card(page).getByRole("button", { name: "Annuler la commande" })).toBeVisible();
  await expect(checkingStep(page)).toHaveAttribute("aria-current", "step");
  // A second read would start with the cancel block: give it the time to leave.
  await page.waitForLoadState("networkidle");
  expect(orderReads(api)).toEqual(["/v1/orders", `/v1/orders/${ORDER_ID}`]);
});

test("GH-616: once the parcel is picked up, W16 announces no next step", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.order = { ...apiOrder, status: "picked_up", cancel_option: NO_CANCEL };
  await page.goto(`/fr/commander/confirmation?n=${NUMBER}`);
  await expect(card(page).getByText(NUMBER)).toBeVisible();
  await expect(checkingStep(page)).toHaveCount(0);
  await expect(card(page).getByText(/Un livreur vient/)).toHaveCount(0);
});

test("GH-141: a canceled order shows the notice and no step", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.order = { ...apiOrder, status: "canceled", ...CANCELED };
  await page.goto(`/fr/commander/confirmation?n=${NUMBER}`);
  await expect(card(page).getByText("Commande annulée")).toBeVisible();
  await expect(checkingStep(page)).toHaveCount(0);
  await expect(card(page).getByText(/a reçu son lien de suivi/)).toHaveCount(0);
  // Fault 8: nothing says the order is still placed, also after a reload.
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Commande annulée");
    await expect(page).toHaveTitle(/^Commande annulée \|/);
    await expect(card(page).getByText("Votre commande est enregistrée")).toHaveCount(0);
    await expect(card(page).getByRole("link", { name: "Suivre ma livraison" })).toHaveCount(0);
  }
});

test("GH-141 CMD-08: a cancel on W16 reads the order again and drops the timeline", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.order = { ...apiOrder, status: "received" };
  api.state.afterCancel = { ...apiOrder, status: "canceled", ...CANCELED };
  await page.goto(`/fr/commander/confirmation?n=${NUMBER}`);
  await cancelOnW16(page);
  await expect(card(page).getByText("Commande annulée")).toBeVisible();
  await expect(checkingStep(page)).toHaveCount(0);
});

test("GH-141: a refused cancel keeps its warning while W16 reads the order again", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.order = { ...apiOrder, status: "received" };
  api.state.cancelStatus = 409;
  api.state.afterCancel = { ...apiOrder, status: "delivered", cancel_option: NO_CANCEL };
  await page.goto(`/fr/commander/confirmation?n=${NUMBER}`);
  await cancelOnW16(page);
  // The new status is on screen: the re-read is done.
  await expect(checkingStep(page)).toHaveCount(0);
  await expect(card(page).getByText(NOT_CANCELLABLE)).toBeVisible();
});

test("GH-141: a failed re-read after a cancel offers retry, not the old order", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.order = { ...apiOrder, status: "received" };
  api.state.afterCancel = { ...apiOrder, status: "canceled", ...CANCELED };
  await page.goto(`/fr/commander/confirmation?n=${NUMBER}`);
  await expect(checkingStep(page)).toHaveAttribute("aria-current", "step");
  api.state.failReadsAfterCancel = true;
  await cancelOnW16(page);
  const alert = card(page).getByRole("alert").filter({ hasText: LOAD_ERROR });
  await expect(alert).toBeVisible();
  await expect(checkingStep(page)).toHaveCount(0);

  api.state.readStatus = null;
  await alert.getByRole("button", { name: "Réessayer" }).click();
  await expect(card(page).getByText("Commande annulée")).toBeVisible();
});

// An expired session locks the draft to its account (GH-143, CMD-07).

const storedDraft = (page: Page) => page.evaluate(() => localStorage.getItem("fg.order.draft.v1"));
const draftKey = async (page: Page) =>
  (JSON.parse((await storedDraft(page))!) as { idempotencyKey: string }).idempotencyKey;
const RETRY = "Réessayer";
const BACK_TO_REVIEW = /\/fr\/connexion\?next=%2Fcommander%2Fverification$/;

/**
 * W15 filled and signed in, then the cookie is gone: the reload's GET /v1/me answers 401 and the page
 * leaves for sign-in.
 */
async function expireOnReview(page: Page, api: Api) {
  await review(page);
  api.state.me = null;
  await page.reload();
  await expect(page).toHaveURL(BACK_TO_REVIEW);
  expect(await storedDraft(page)).toContain('"lock"');
}

/** The lock written without its "storage" event: what the page's own next write must still catch. */
const lockSilently = (page: Page) =>
  page.evaluate((id) => {
    const draft = JSON.parse(localStorage.getItem("fg.order.draft.v1")!) as object;
    const lock = { userId: id, until: Date.now() + 30 * 60_000 };
    localStorage.setItem("fg.order.draft.v1", JSON.stringify({ ...draft, lock }));
  }, ACCOUNTS.customer);

/** A second tab on the same device, signed out on the server: its first /v1 read answers 401. */
async function expireInOtherTab(page: Page) {
  const other = await page.context().newPage();
  await fakeApi(other, { account: null });
  await other.clock.install({ time: MORNING });
  await other.goto("/fr/compte");
}

/** The sign-in form, once React is attached (RV-10). */
async function signIn(page: Page) {
  await page.waitForFunction(() => {
    const form = document.querySelector("main form");
    return !!form && Object.keys(form).some((key) => key.startsWith("__reactProps"));
  });
  await page.locator('main input[name="identifier"]').fill(PHONE);
  await page.locator('main input[name="password"]').fill("fake-password-1");
  await page.locator('main button[type="submit"]').last().click();
}

test("GH-143 CMD-07: the same account signs in again and W15 has the draft", async ({ page }) => {
  const api = await fakeApi(page);
  await expireOnReview(page, api);
  const key = await draftKey(page);
  await signIn(page);
  await expect(page).toHaveURL(/\/fr\/commander\/verification$/);
  await expect(card(page).getByText("Yasmine K.")).toBeVisible();
  await expect(card(page).getByText("Amel B.")).toBeVisible();
  expect(await draftKey(page)).toBe(key);
  expect(await storedDraft(page)).not.toContain('"lock"');
  await validate(page).click();
  await created(page, api);
});

test("GH-143: another account signs in: the order form is empty", async ({ page }) => {
  const api = await fakeApi(page);
  await expireOnReview(page, api);
  api.state.signsIn = me({ account_id: ACCOUNTS.other, user_id: ACCOUNTS.other });
  await signIn(page);
  await expect(page).toHaveURL(/\/fr\/commander\/expediteur$/);
  // The name line is the account's own (O3): the fields of the other person's draft are empty.
  await expect(page.getByRole("combobox", { name: "Adresse de collecte" })).toHaveValue("");
  expect(await storedDraft(page)).not.toContain("Yasmine K.");
});

test("GH-143: opening the order form while locked shows nothing and destroys nothing", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await expireOnReview(page, api);
  const locked = await storedDraft(page);
  await page.goto("/fr/commander");
  await expect(page).toHaveURL(/\/fr\/commander\/expediteur$/);
  await expect(textbox(page, "Votre nom")).toHaveValue("");
  expect(await storedDraft(page)).toBe(locked);
  // "Annuler" on the empty form cancels nothing: the hidden draft stays.
  await page.getByRole("button", { name: "Annuler" }).click();
  await page.getByRole("button", { name: "Oui, tout effacer" }).click();
  await expect(page).toHaveURL(/\/fr$/);
  expect(await storedDraft(page)).toBe(locked);
  // The same account comes back: the draft is as it was.
  await page.goto("/fr/connexion?next=%2Fcommander%2Fverification");
  await signIn(page);
  await expect(card(page).getByText("Yasmine K.")).toBeVisible();
});

test("GH-143: a guest who starts a new order replaces the locked draft", async ({ page }) => {
  const api = await fakeApi(page);
  await expireOnReview(page, api);
  await page.goto("/fr/commander/expediteur");
  await textbox(page, "Votre nom").fill("Sami T.");
  await expect.poll(async () => (await storedDraft(page)) ?? "").toContain("Sami T.");
  expect(await storedDraft(page)).not.toContain("Yasmine K.");
  expect(await storedDraft(page)).not.toContain('"lock"');
});

test("GH-143: a change in a tab that still shows the locked draft goes to sign-in", async ({
  page,
}) => {
  await fakeApi(page);
  await review(page);
  await lockSilently(page);
  const locked = await storedDraft(page);
  await page.getByRole("checkbox", { name: /CGV/ }).click();
  await expect(page).toHaveURL(BACK_TO_REVIEW);
  expect(await storedDraft(page)).toBe(locked);
});

test("GH-143: the automatic re-pricing of a locked W15 writes nothing and goes to sign-in", async ({
  page,
}) => {
  await fakeApi(page);
  await review(page);
  await lockSilently(page);
  const locked = await storedDraft(page);
  await page.clock.fastForward("15:05");
  await expect(page).toHaveURL(BACK_TO_REVIEW);
  expect(await storedDraft(page)).toBe(locked);
});

test("GH-143 RV-33: the W15 that gets the 401 stops showing the draft", async ({ page }) => {
  const api = await fakeApi(page);
  await review(page);
  // Sign-in never loads (204), so the old page stays. Playwright cannot query a page that is
  // navigating: the page reports its own text, once React has had time to render after the lock.
  await page.route("**/fr/connexion**", (route) => route.fulfill({ status: 204 }));
  await page.addInitScript(() => {
    window.addEventListener("storage", () =>
      setTimeout(
        () => console.log(`after-lock:${document.querySelector("main")?.textContent}`),
        500,
      ),
    );
  });
  let shown = "";
  page.on("console", (message) => {
    if (message.text().startsWith("after-lock:")) shown = message.text();
  });
  api.state.me = null;
  await page.reload();
  await expect.poll(() => shown).toContain("Vérifiez et validez");
  expect(shown).not.toContain("Amel B.");
  expect(shown).not.toContain("Yasmine K.");
});

test("GH-143 RV-33: a W15 open in another tab leaves too", async ({ page }) => {
  await fakeApi(page);
  await review(page);
  await expireInOtherTab(page);
  await expect(page).toHaveURL(BACK_TO_REVIEW);
  await expect(page.getByText("Amel B.")).toHaveCount(0);
});

test("GH-143 RV-33: a W17 showing the address leaves when the draft is locked", async ({
  page,
}) => {
  await fakeApi(page);
  await start(page);
  await fillSender(page, PHONE, "Route de Sousse, km 40");
  await expect(page).toHaveURL(/\/commander\/hors-zone$/);
  await expect(card(page).getByText("Route de Sousse, km 40")).toBeVisible();
  await expireInOtherTab(page);
  await expect(page).toHaveURL(/\/fr\/connexion\?next=%2Fcommander%2Fhors-zone$/);
  await expect(page.getByText("Route de Sousse, km 40")).toHaveCount(0);
});

test("GH-143 R202: a 401 on the order after the code: sign in, same bytes sent again", async ({
  page,
}) => {
  const phone = { phone: "+21655123456" };
  const api = await fakeApi(page, { me: phone });
  api.state.signsIn = me(phone);
  api.state.orders.push({ status: 401, body: apiError(401) });
  await review(page);
  await validate(page).click();
  await enterCode(page);
  await expect(page).toHaveURL(BACK_TO_REVIEW);
  await signIn(page);
  await expect(page).toHaveURL(/\/fr\/commander\/verification$/);
  await page.getByRole("button", { name: RETRY }).click();
  await created(page, api);
  const sent = api.calls("POST /v1/orders").map((c) => c.body);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[0]?.phone_check_id).toBe(CHECK_IDS[0]);
});

/* SUI-05: the proof of delivery on C03. */

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function chunk(type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  let crc = 0xffffffff;
  for (const byte of body) crc = CRC[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, out.length - 4);
  return out;
}

/** An RGBA png drawn by `pixel`: invented bytes, never a real picture. */
function png(width: number, height: number, pixel: (x: number, y: number) => number[]) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) rows.set(pixel(x, y), y * (width * 4 + 1) + 1 + x * 4);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A parcel box on a floor. */
const PHOTO = png(160, 120, (x, y) =>
  x > 45 && x < 115 && y > 40 && y < 95 ? [186, 134, 78, 255] : [205, 208, 212, 255],
);
/** A dark wave on a transparent background. */
const SIGNATURE = png(200, 80, (x, y) =>
  x > 15 && x < 185 && Math.abs(y - 40 - 20 * Math.sin(x / 14)) < 3
    ? [20, 30, 60, 255]
    : [0, 0, 0, 0],
);

const PHOTO_ID = uuid(401);
const SIGNATURE_ID = uuid(402);
const BY_CODE = { code_verified: true, images: [] };
/** CLX8 (D9): the images were erased after 12 months and there was no code. */
const ERASED = { code_verified: false, images: [] };
const BY_PICTURES = {
  code_verified: false,
  images: [
    { id: PHOTO_ID, kind: "photo" },
    { id: SIGNATURE_ID, kind: "signature" },
  ],
};

async function delivered(
  page: Page,
  proof: typeof BY_CODE | typeof BY_PICTURES | typeof ERASED,
  opts: { proofsStatus?: number; imageStatus?: number } = {},
) {
  const api = await fakeApi(page);
  api.state.order = {
    ...apiOrder,
    status: "delivered",
    cancel_option: NO_CANCEL,
    parcels: [{ ...apiOrder.parcels[0]!, status: "handed_over", proof_at: MORNING.toISOString() }],
  };
  api.state.found = [listed(api.state.order)];
  const proofs = { status: opts.proofsStatus ?? 200, asked: 0 };
  await page.route(`**/v1/orders/${ORDER_ID}/proofs`, async (route) => {
    proofs.asked += 1;
    await route.fulfill({
      status: proofs.status,
      json:
        proofs.status === 200
          ? {
              items: [{ parcel_id: uuid(301), captured_at: MORNING.toISOString(), ...proof }],
            }
          : apiError(proofs.status),
    });
  });
  // ESP-07: a delivered order also reads its rating; "closed" shows no card.
  await page.route(`**/v1/orders/${ORDER_ID}/rating`, (route) =>
    route.fulfill({
      json: {
        state: "closed",
        open_until: null,
        driver_first_name: null,
        rated_by: null,
        rating: null,
      },
    }),
  );
  await page.route("**/v1/proofs/*/image", async (route) => {
    const status = opts.imageStatus ?? 200;
    if (status !== 200) return route.fulfill({ status, json: apiError(status) });
    const body = route.request().url().includes(PHOTO_ID) ? PHOTO : SIGNATURE;
    await route.fulfill({
      status,
      contentType: "image/png",
      body,
      // The checker reads JSON bodies only and takes a binary answer for a bodyless one.
      headers: offContract("png bytes of getProofImage: the checker cannot read a binary body"),
    });
  });
  return { ...api, proofs };
}

const parcelBlock = (page: Page) => page.getByRole("listitem").filter({ hasText: "BC-1" }).first();
const openOrder = (page: Page, locale = "fr") => page.goto(`/${locale}/compte/commandes/${NUMBER}`);
const loaded = (image: Locator) =>
  expect
    .poll(() => image.evaluate((el) => (el as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);

test("SUI-05: a delivery by code says the code was checked, with no picture", async ({ page }) => {
  const api = await delivered(page, BY_CODE);
  await openOrder(page);
  const parcel = parcelBlock(page);
  await expect(parcel.getByText("Code du destinataire vérifié")).toBeVisible();
  await expect(parcel.getByText(/Enregistrée le/)).toBeVisible();
  await expect(parcel.locator("img")).toHaveCount(0);
  await expect(parcel.locator("figure")).toHaveCount(0);
  expect(api.state.unexpected).toEqual([]);
});

test("SUI-05 CLX8 D9: a proof with no code and erased images shows only when it was recorded", async ({
  page,
}) => {
  const api = await delivered(page, ERASED);
  await openOrder(page);
  const parcel = parcelBlock(page);
  await expect(parcel.getByText(/Enregistrée le/)).toBeVisible();
  await expect(parcel.getByText(/Remise avec/)).toHaveCount(0);
  await expect(parcel.getByText("Code du destinataire vérifié")).toHaveCount(0);
  await expect(parcel.locator("img")).toHaveCount(0);
  await expect(parcel.locator("figure")).toHaveCount(0);
  expect(api.state.unexpected).toEqual([]);
});

test("SUI-05: signature and photo show as two thumbnails that open in a new tab", async ({
  page,
}) => {
  await delivered(page, BY_PICTURES);
  await openOrder(page);
  const parcel = parcelBlock(page);
  await expect(parcel.getByText("Remise avec signature et photo")).toBeVisible();
  await expect(parcel.locator("figcaption")).toHaveText(["Photo", "Signature"]);
  for (const [name, id] of [
    ["Ouvrir la photo en grand (nouvel onglet)", PHOTO_ID],
    ["Ouvrir la signature en grand (nouvel onglet)", SIGNATURE_ID],
  ] as const) {
    const link = parcel.getByRole("link", { name });
    await expect(link).toHaveAttribute("href", `/v1/proofs/${id}/image`);
    await expect(link).toHaveAttribute("target", "_blank");
    await loaded(link.locator("img"));
  }
});

test("SUI-05: failed proofs keep the order, and retry brings them", async ({ page }) => {
  const api = await delivered(page, BY_CODE, { proofsStatus: 500 });
  await openOrder(page);
  const parcel = parcelBlock(page);
  await expect(parcel.getByText("Impossible de charger la preuve de remise.")).toBeVisible();
  await expect(page.getByRole("list", { name: "Historique de la commande" })).toBeVisible();
  api.proofs.status = 200;
  await parcel.getByRole("button", { name: "Réessayer" }).click();
  await expect(parcel.getByText("Code du destinataire vérifié")).toBeVisible();
  await expect(parcel.getByText("Impossible de charger la preuve de remise.")).toHaveCount(0);
  expect(api.proofs.asked).toBeGreaterThanOrEqual(2);
});

test("SUI-05: an image the API no longer has is replaced by a text", async ({ page }) => {
  await delivered(page, BY_PICTURES, { imageStatus: 404 });
  await openOrder(page);
  const parcel = parcelBlock(page);
  await expect(parcel.getByText("Image indisponible")).toHaveCount(2);
  await expect(parcel.locator("img")).toHaveCount(0);
  await expect(parcel.locator("figure a")).toHaveCount(0);
});

for (const locale of ["fr", "ar"] as const) {
  for (const width of [1440, 360]) {
    test(`SUI-05: the proof passes axe and does not scroll (${locale}, ${width} px)`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await delivered(page, BY_PICTURES);
      await openOrder(page, locale);
      const images = page.locator("figure img");
      await expect(images).toHaveCount(2);
      for (const image of await images.all()) await loaded(image);
      expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
      expect(await axe(page)).toEqual([]);
      await parcelBlock(page).screenshot({
        path: path.join(SHOTS, `sui-05-${locale}-${width}.png`),
      });
    });
  }
}

test("CMD-10 R202: a guest's order refused for its code creates nothing and asks the new price", async ({
  page,
}) => {
  const api = await fakeApi(page, { account: null });
  await start(page);
  await toReview(page);
  await page.goto("/fr/commander/service");
  await page.getByRole("button", { name: "Code promo (facultatif)" }).click();
  await textbox(page, "Code promo (facultatif)").fill("BIENVENUE");
  await page.getByRole("button", { name: "Appliquer" }).click();
  await page.getByRole("button", { name: "Vérifier ma commande" }).click();
  await payAndAccept(page);
  api.state.orders.push({
    status: 422,
    body: apiError(422, [{ name: "promo_code", reason: "promoInvalid" }]),
  });
  await validate(page).click();
  await enterCode(page);
  await expect(page).toHaveURL(/\/commander\/verification$/);
  await expect(page.getByText(/Ce code promo ne peut plus être utilisé/)).toBeVisible();
  const accept = page.getByRole("button", { name: "Accepter le nouveau prix" });
  await accept.click();
  // The proof is kept: no second SMS.
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
  expect(api.calls("POST /v1/phone-checks")).toHaveLength(1);
  const sent = api.calls("POST /v1/orders");
  expect(sent).toHaveLength(2);
  expect(sent[1]!.body?.quote_id).not.toBe(sent[0]!.body?.quote_id);
  expect(sent[1]!.key).not.toBe(sent[0]!.key);
});
