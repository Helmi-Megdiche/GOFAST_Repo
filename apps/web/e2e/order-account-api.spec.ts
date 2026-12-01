import { expect, test, type Page, type Route } from "@playwright/test";
import { MORNING } from "./helpers";
import { payAndAccept, start, textbox, toReview } from "./flow";

/**
 * GH-125: what the order flow asks about the account, on the api adapter (playwright.api.config.ts).
 * Every /v1 call is answered here. The mock tables hold answers that would skip the code or show a
 * balance: the page must not read them (RV-28, RV-30). Fake names and phones only.
 */

type Row = Record<string, unknown>;
type Call = { method: string; path: string; body: Row | null };
type Reply = { status: number; body?: unknown };

const PHONE = "+216 20 000 000";
const CHECK_IDS = ["5b0f6a1e-3c5d-4f43-9a58-2a7b6a0c9d11", "6c1a7b2f-4d6e-4a54-8b69-3b8c7b1d0e22"];
const UNAVAILABLE =
  "Le service ne répond pas pour le moment. Vos informations sont conservées : réessayez dans un instant.";

const me = (over: Row = {}): Row => ({
  account_id: "acc-customer",
  user_id: "acc-customer",
  kind: "customer",
  role: null,
  contract: null,
  phone_verified: true,
  name: "Nour H.",
  phone: "+21620000000",
  email: null,
  google: false,
  locale: "fr",
  notifications: { sms: true, email: false, offers: false },
  ...over,
});

const refusal = (reason: string): Reply => ({
  status: 422,
  body: {
    error: {
      code: "RULE_REFUSED",
      message: "SERVER TEXT, never shown",
      fields: [{ name: "phone_check_id", reason }],
      trace_id: "tr-e2e",
    },
  },
});

/** A fake /v1. `account: null` is a guest (GET /v1/me answers 401, no session copy). */
async function fakeApi(page: Page, opts: { account?: string | null; me?: Row } = {}) {
  const account = opts.account === undefined ? "acc-customer" : opts.account;
  const state = {
    me: account === null ? null : me({ account_id: account, user_id: account, ...opts.me }),
    meStatus: null as number | null,
    /** When set, GET /v1/me waits for it. */
    meGate: null as Promise<void> | null,
    orders: [] as Reply[],
    calls: [] as Call[],
    unexpected: [] as string[],
  };
  if (account !== null) {
    await page.addInitScript((id) => {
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
    const path = new URL(request.url()).pathname;
    const raw = request.postData();
    const key = `${request.method()} ${path}`;
    state.calls.push({
      method: request.method(),
      path,
      body: raw ? (JSON.parse(raw) as Row) : null,
    });
    let reply: Reply;
    if (key === "GET /v1/me") {
      if (state.meGate) await state.meGate;
      reply = state.meStatus
        ? { status: state.meStatus, body: { error: { code: "INTERNAL" } } }
        : state.me
          ? { status: 200, body: state.me }
          : { status: 401, body: { error: { code: "AUTH_REQUIRED" } } };
    } else if (key === "GET /v1/me/addresses" || key === "GET /v1/me/recipients") {
      reply = state.me ? { status: 200, body: [] } : { status: 401 };
    } else if (key === "POST /v1/phone-checks") {
      reply = {
        status: 202,
        body: {
          expires_at: new Date(MORNING.getTime() + 300_000).toISOString(),
          resend_at: new Date(MORNING.getTime() + 60_000).toISOString(),
        },
      };
    } else if (key === "POST /v1/phone-checks/verify") {
      reply = { status: 200, body: { phone_check_id: CHECK_IDS[checks++] } };
    } else if (key === "POST /v1/orders") {
      reply = state.orders.shift() ?? { status: 201, body: { tracking_number: "FG-5A1C-0007" } };
    } else {
      state.unexpected.push(key);
      reply = { status: 501 };
    }
    await route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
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

test("a guest goes to sign-in before the code step: no SMS, the draft is kept", async ({
  page,
}) => {
  const api = await fakeApi(page, { account: null });
  await review(page);
  await validate(page).click();
  await expect(page).toHaveURL(/\/fr\/connexion\?next=%2Fcommander%2Fverification$/);
  expect(api.calls("POST /v1/phone-checks")).toHaveLength(0);
  expect(api.calls("POST /v1/orders")).toHaveLength(0);
  const draft = await page.evaluate(() => localStorage.getItem("fg.order.draft.v1"));
  expect(draft).toContain("Yasmine K.");
});

test("a guest who opens the code step directly goes to sign-in: no SMS", async ({ page }) => {
  const api = await fakeApi(page, { account: null });
  await review(page);
  await page.goto("/fr/commander/code");
  await expect(page).toHaveURL(/\/fr\/connexion\?next=/);
  expect(api.calls("POST /v1/phone-checks")).toHaveLength(0);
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

test("a guest sees no SMS note: the next click sends no SMS", async ({ page }) => {
  await fakeApi(page, { account: null });
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === "/v1/me");
  await review(page);
  await (await answered).finished();
  // Time for the answer to reach the screen: an absent note has nothing to wait for.
  await page.waitForTimeout(300);
  await expect(page.locator("main p").filter({ hasText: NOTE })).toHaveCount(0);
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
  expect(api.calls("GET /v1/me")).toHaveLength(before + 1);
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
    account: "acc-customer-return-due",
    me: { phone: "+21698000005" },
  });
  await review(page, "+216 98 000 005");
  // The mock holds 7,000 TND of returns for this account.
  await expect(page.locator("main").getByText(/7,000/)).toHaveCount(0);
  await validate(page).click();
  await created(page, api);
});
