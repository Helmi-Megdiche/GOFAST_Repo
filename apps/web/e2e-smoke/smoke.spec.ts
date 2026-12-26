import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  expect,
  request as playwrightRequest,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type Response,
} from "@playwright/test";
import fr from "@fastgo/i18n/messages/fr.json";
import { formatMillimes } from "@fastgo/i18n/format";
import { openForm } from "../e2e/helpers";
import {
  BACKOFFICE_URL,
  SEED_STATE,
  SIGNUP_ACCOUNT_FILE,
  SIGNUP_NAME,
  SIGNUP_PASSWORD,
  SIGNUP_STATE,
  seedAccount,
  seedMerchant,
  seedStaff,
  signUpPhone,
  smsCode,
  staffCode,
  typed,
  type SeedAccount,
} from "./stack";

/**
 * GH-183: the website against the real API through Caddy. Nothing is faked: no page.route, no fake API, no mock.
 * One exception, in SMK-17 only: the stack has no map tile file, so page.route answers it from e2e/fixtures.
 * Every test reads what the API really answered (waitForResponse) and checks the screen shows it. Amounts are read
 * from the API and formatted with the shared helper (formatMillimes of @fastgo/i18n): none is written here (RV-28).
 * Fake data only: phones +216210000xx, the SMS codes wait in core.outbox because the worker is not running.
 *
 * ORDER (one worker, no retries, see playwright.smoke.config.ts): the `setup` project first, then this file top to
 * bottom. SMK-01 saves the account it makes; SMK-02 signs the seed account in and saves that session; SMK-03 to
 * SMK-06 are one serial group on ONE page (the draft, then the order, then its number go from one test to the next,
 * and a failure skips the rest of the group); SMK-07 and SMK-08 start from the saved sessions. A test whose
 * session was not saved skips itself and says which test did not save it. SMK-11 to SMK-13 are a last serial group on one page:
 * the seed merchant signs in and places its order, and it reads SMK-02's session for the customer's order; SMK-13 adds two
 * pickup points, picks one on the order's first step and deletes them again.
 *
 * Limits of the API (auth.service.ts LIMITS): sign-up 5 per IP per hour, sign-in 5 per phone per 15 minutes, codes
 * 10 per IP per 15 minutes. The whole run uses 1 sign-up, 1 sign-in on the seed phone, 1 on the merchant's phone,
 * 1 failed sign-in on the closed account's phone, 2 codes (SMK-01, SMK-10); the seed adds, on a fresh database, 2
 * sign-up attempts and 2 codes (customer and merchant), and 1 sign-in on each of their phones. SMK-14 is a guest with no
 * account: 1 driver application (1 upload token of the 10 per IP per hour, 6 files, 1 sending of the 30 per IP per hour).
 * SMK-15 and SMK-16 are a visitor too: 1 read of the zone outlines, 1 quote and 1 contact request, no account.
 * SMK-17 is the last test of the file: it uses SMK-02's session (no sign-in, no code), places one order and cancels it,
 * so what SMK-03 to SMK-13 count in the customer's list is not changed.
 * apps.spec.ts runs after this file and adds 1 code (SMK-19, the driver's first launch) and 1 sign-in of the admin.
 */

type Me = { name: string; phone: string; phone_verified: boolean };
type Quote = { id: string; service: string; total_millimes: number };
type Order = {
  id: string;
  tracking_number: string;
  status: string;
  total_millimes: number;
  cancel: { fee: string; fee_millimes: number | null } | null;
  cancel_option: { option: string; fee_millimes: number | null };
};
type Tracking = {
  status: keyof typeof fr.orders.status;
  from_city: string | null;
  to_city: string | null;
  history: { status: keyof typeof fr.orders.status }[];
};

/** The two délégations of the order (names in the API's catalog). */
const FROM_ZONE = "Bab Bhar";
const TO_ZONE = "La Marsa";

const answered =
  (method: string, pathname: string) =>
  (response: Response): boolean =>
    response.request().method() === method && new URL(response.url()).pathname === pathname;

const quoteFor = (service: string) => (response: Response) => {
  if (!answered("POST", "/v1/quotes")(response)) return false;
  try {
    return (response.request().postDataJSON() as { service?: string } | null)?.service === service;
  } catch {
    return false;
  }
};

const money = (millimes: number) => formatMillimes(millimes, "fr");
const squash = (text: string) => text.replace(/\s+/g, " ").trim();
const main = (page: Page) => page.locator("main");

/** A valid 1x1 PNG. */
const SMALL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

/** What the signed-in API says about the person (the cookie of the page's context decides). */
async function me(page: Page): Promise<Me> {
  const response = await page.request.get("/v1/me");
  expect(response.status(), "GET /v1/me").toBe(200);
  return (await response.json()) as Me;
}

async function orderByNumber(page: Page, number: string): Promise<Order> {
  const response = await page.request.get(`/v1/orders?tracking=${number}`);
  expect(response.status(), "GET /v1/orders?tracking=").toBe(200);
  const list = (await response.json()) as { items: Order[] };
  expect(list.items, "the order is in the account's list").toHaveLength(1);
  return list.items[0]!;
}

/** The first name the C01 greeting says: "Bonjour {name}" with the API's name, never a default. */
const greeting = (name: string) =>
  new RegExp(`${squash(fr.account.home.greeting).replace("{name}", name.split(" ")[0]!)}`);

/** A page signed in with a saved session. The `use` options of the config are repeated: this context is made by hand. */
async function savedSession(browser: Browser, baseURL: string | undefined, state: string) {
  const context = await browser.newContext({
    baseURL,
    ignoreHTTPSErrors: true,
    locale: "fr-FR",
    storageState: state,
  });
  return { context, page: await context.newPage() };
}

/** The sign-in page, filled and sent; the API must open the session. */
async function signInThroughPage(page: Page, account: SeedAccount) {
  await openForm(page, "/fr/connexion");
  await page.getByLabel(fr.auth.signIn.identifier).fill(typed(account.phone));
  await page.getByLabel(fr.auth.signIn.password).fill(account.password);
  const signedIn = page.waitForResponse(answered("POST", "/v1/sessions"));
  await page.getByRole("button", { name: fr.auth.signIn.submit, exact: true }).click();
  expect((await signedIn).status(), "the API opens the session").toBe(201);
}

/** React must be attached to a control before it is used (RV-10): the first thing React adds is a props key. */
async function reactAttached(control: Locator) {
  await expect
    .poll(() =>
      control.evaluate((el) => Object.keys(el).some((key) => key.startsWith("__reactProps"))),
    )
    .toBe(true);
}

/** The home form: street and délégation per side, each zone checked by the API. */
async function fillZones(page: Page) {
  await page.goto("/fr");
  const departure = page.getByRole("group", { name: fr.home.hero.departure });
  const arrival = page.getByRole("group", { name: fr.home.hero.arrival });
  // The délégations come from the API's catalog: the option is there once the page has read it.
  await expect(departure.getByRole("option", { name: FROM_ZONE })).toBeAttached();

  for (const [group, street, zone] of [
    [departure, "12 rue des Orangers", FROM_ZONE],
    [arrival, "5 avenue de la Liberté", TO_ZONE],
  ] as const) {
    await group.getByRole("textbox").fill(street);
    const checked = page.waitForResponse(answered("POST", "/v1/zone-checks"));
    await group.getByRole("combobox").selectOption({ label: zone });
    const check = await checked;
    expect(check.status(), `zone check of ${zone}`).toBe(200);
    expect(((await check.json()) as { status: string }).status).toBe("in_zone");
    await expect(group.getByText(fr.order.address.inZone)).toBeVisible();
  }
  await page.getByRole("button", { name: fr.home.hero.cta }).click();
}

/** W11, W12 and W13 filled; the Continue of W13 is left to the test. */
async function fillOrder(page: Page, senderPhone: string) {
  // W11, W12, W13: the délégations came from the home form; the rest is typed.
  await expect(page).toHaveURL(/\/fr\/commander\/expediteur$/);
  await expect(page.getByRole("status").filter({ hasText: fr.order.address.inZone })).toBeVisible();
  await page.getByRole("textbox", { name: fr.order.sender.name, exact: true }).fill("Yasmine K.");
  await page
    .getByRole("textbox", { name: fr.order.sender.phone, exact: true })
    .fill(typed(senderPhone));
  // The last window offered: tomorrow's, whatever the hour of the run.
  const slot = page.getByLabel(fr.order.sender.slot);
  await expect(slot.locator("option").nth(1)).toBeAttached();
  const slots = await slot.locator("option").count();
  await slot.selectOption({ index: slots - 1 });
  await page.getByRole("button", { name: fr.cmd.continue }).click();

  await expect(page).toHaveURL(/\/commander\/destinataire$/);
  await expect(page.getByRole("status").filter({ hasText: fr.order.address.inZone })).toBeVisible();
  await page.getByRole("textbox", { name: fr.order.recipient.name, exact: true }).fill("Amel B.");
  await page
    .getByRole("textbox", { name: fr.order.recipient.phone, exact: true })
    .fill("+216 21 000 091");
  await page.getByRole("button", { name: fr.cmd.continue }).click();

  await expect(page).toHaveURL(/\/commander\/colis$/);
  await page.getByRole("radio", { name: new RegExp(fr.order.parcel.types.small.name) }).check();
  await page.getByRole("textbox", { name: fr.order.parcel.weight, exact: true }).fill("2");
  await page
    .getByRole("textbox", { name: fr.order.parcel.content, exact: true })
    .fill("Documents de test");
}

// ── SMK-01 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test("SMK-01 R101 R102: sign-up with a new phone, the code from the outbox, the account exists on the API", async ({
  page,
}) => {
  const phone = signUpPhone();
  await openForm(page, "/fr/inscription");
  await page.getByLabel(fr.auth.signUp.name).fill(SIGNUP_NAME);
  await page.getByLabel(fr.auth.signUp.phone).fill(typed(phone));
  await page.getByLabel(fr.auth.signUp.password).fill(SIGNUP_PASSWORD);
  await page.getByRole("checkbox", { name: /CGV/ }).check();

  const sent = page.waitForResponse(answered("POST", "/v1/phone-checks"));
  await page.getByRole("button", { name: fr.auth.signUp.submit, exact: true }).click();
  expect((await sent).status(), "the API accepts the code request").toBe(202);
  await expect(page).toHaveURL(/\/fr\/code$/);

  const code = await smsCode(phone, "signUp");
  expect(code).toMatch(/^\d+$/);
  const box = page.getByLabel(new RegExp(fr.auth.code.label.replace("{length}", "\\d+")));
  await reactAttached(box);
  await box.fill(code);
  const verified = page.waitForResponse(answered("POST", "/v1/phone-checks/verify"));
  const created = page.waitForResponse(answered("POST", "/v1/accounts"));
  await page.getByRole("button", { name: fr.auth.code.verify, exact: true }).click();
  expect((await verified).status(), "the API accepts the code").toBe(200);
  expect((await created).status(), "the API creates the account").toBe(201);

  await expect(page).toHaveURL(/\/fr\/compte$/);
  const person = await me(page);
  expect(person).toMatchObject({ name: SIGNUP_NAME, phone, phone_verified: true });
  await expect(page.getByRole("heading", { level: 1, name: fr.account.home.title })).toBeVisible();
  await expect(main(page).getByText(greeting(person.name))).toBeVisible();
  // No phone, name or password in the address bar.
  expect(decodeURIComponent(page.url())).not.toMatch(/21000|Nour|smoke-fake/);

  await page.context().storageState({ path: SIGNUP_STATE });
  writeFileSync(SIGNUP_ACCOUNT_FILE, JSON.stringify({ phone }));
});

// ── SMK-02 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test("SMK-02 R101: sign-in with the seed account, and the session is saved for the next tests", async ({
  page,
}) => {
  const seed = await seedAccount();
  await signInThroughPage(page, seed);

  await expect(page).toHaveURL(/\/fr\/compte$/);
  const person = await me(page);
  expect(person).toMatchObject({ name: seed.name, phone: seed.phone, phone_verified: true });
  await expect(main(page).getByText(greeting(person.name))).toBeVisible();
  await expect(page.getByRole("banner").getByRole("link", { name: fr.nav.account })).toBeVisible();
  expect(decodeURIComponent(page.url())).not.toMatch(/21000|Smoke|smoke-fake/);

  await page.context().storageState({ path: SEED_STATE });
});

// ── SMK-03 to SMK-06: one order, one page ─────────────────────────────────────────────────────────────────────────
test.describe("the order of the seed account: quote, order, tracking, cancel", () => {
  test.describe.configure({ mode: "serial" });
  let context: BrowserContext;
  let page: Page;
  let seedPhone = "";
  // What one test hands to the next.
  let standard: Quote;
  let number = "";

  test.beforeAll(async ({ browser, baseURL }) => {
    test.skip(!existsSync(SEED_STATE), "SMK-02 saved no session");
    seedPhone = (await seedAccount()).phone;
    ({ context, page } = await savedSession(browser, baseURL, SEED_STATE));
  });
  test.afterAll(async () => {
    await context?.close();
  });

  test("SMK-03 T01 R201 R205 RV-28: two délégations, and the price on screen is the quote the API sent", async () => {
    await fillZones(page);
    // The sender's phone is the account's own (verified), so the order will not ask for a code.
    await fillOrder(page, seedPhone);
    // Both offers are priced when the service step opens: listen before the click that opens it.
    const expressAnswer = page.waitForResponse(quoteFor("express"));
    const standardAnswer = page.waitForResponse(quoteFor("standard"));
    await page.getByRole("button", { name: fr.cmd.continue }).click();
    await expect(page).toHaveURL(/\/commander\/service$/);

    const express = await expressAnswer;
    const standardResponse = await standardAnswer;
    expect(express.status(), "quote express").toBe(201);
    expect(standardResponse.status(), "quote standard").toBe(201);
    standard = (await standardResponse.json()) as Quote;
    const expressQuote = (await express.json()) as Quote;
    for (const quote of [standard, expressQuote]) {
      expect(Number.isSafeInteger(quote.total_millimes), `${quote.service}: integer millimes`).toBe(
        true,
      );
      expect(quote.total_millimes).toBeGreaterThan(0);
    }

    // The screen shows the API's totals: on each card, and on the price block once Standard is chosen.
    await expect(page.locator("label:has(#service-standard)")).toContainText(
      money(standard.total_millimes),
    );
    await expect(page.locator("label:has(#service-express)")).toContainText(
      money(expressQuote.total_millimes),
    );
    await page.getByRole("radio", { name: /Standard/ }).click();
    await expect(page.getByRole("radio", { name: /Standard/ })).toBeChecked();
    const price = page.getByRole("complementary", { name: fr.order.price.title });
    await expect(price).toContainText(money(standard.total_millimes));

    // W15: the same total, and not another one.
    await page.getByRole("button", { name: fr.order.service.submit }).click();
    await expect(page).toHaveURL(/\/commander\/verification$/);
    await expect(
      main(page).getByRole("complementary", { name: fr.order.price.detail }),
    ).toContainText(money(standard.total_millimes));
  });

  test("SMK-04 T01 R202 R204: the order is placed from that quote and the confirmation shows its tracking number", async () => {
    test.skip(!standard, "SMK-03 gave no quote");
    await page
      .getByRole("radio", { name: new RegExp(fr.order.review.payments.cashPickup.title) })
      .click();
    await expect(
      page.getByRole("radio", { name: new RegExp(fr.order.review.payments.cashPickup.title) }),
    ).toBeChecked();
    await page.getByRole("checkbox", { name: /CGV/ }).check();

    const created = page.waitForResponse(answered("POST", "/v1/orders"));
    await page.getByRole("button", { name: fr.order.review.submit }).click();
    const response = await created;
    expect(response.status(), "the API creates the order").toBe(201);
    const order = (await response.json()) as Order;
    // The order is the quote's: its id and its total went up, and the API stored that total.
    const sent = response.request().postDataJSON() as {
      quote_id: string;
      accepted_total_millimes: number;
    };
    expect(sent.quote_id).toBe(standard.id);
    expect(sent.accepted_total_millimes).toBe(standard.total_millimes);
    expect(order.total_millimes).toBe(standard.total_millimes);
    expect(order.tracking_number).toMatch(/^FG-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    number = order.tracking_number;

    await expect(page).toHaveURL(/\/fr\/commander\/confirmation\?n=FG-/);
    expect(new URL(page.url()).searchParams.get("n")).toBe(number);
    await expect(
      page.getByRole("heading", { level: 1, name: fr.order.confirmation.title }),
    ).toBeVisible();
    await expect(main(page).getByText(number, { exact: true })).toBeVisible();
    // Only the number is in the address bar: no phone, name or street.
    expect(decodeURIComponent(page.url())).not.toMatch(/21000|Yasmine|Amel|Orangers/);
  });

  test("SMK-05 T10 R405 SUI-01: /suivi shows the order the API holds, and nothing personal", async () => {
    test.skip(!number, "SMK-04 placed no order");
    const lookup = page.waitForResponse(answered("GET", `/v1/tracking/${number}`));
    await page.goto(`/fr/suivi?n=${number}`);
    const response = await lookup;
    expect(response.status(), "the public tracking").toBe(200);
    const tracking = (await response.json()) as Tracking;
    // The public answer holds no name, phone or street (R405).
    expect(JSON.stringify(tracking)).not.toMatch(/Yasmine|Amel|21000|Orangers|Liberté/);

    await expect(page.getByRole("textbox", { name: fr.tracking.label })).toHaveValue(number);
    await expect(
      main(page).getByText(fr.orders.status[tracking.status], { exact: true }).first(),
    ).toBeVisible();
    // The cities are the two délégations of the order, as the API names them.
    expect(tracking.from_city).toBe(FROM_ZONE);
    expect(tracking.to_city).toBe(TO_ZONE);
    await expect(
      main(page).getByText(fr.tracking.route.replace("{from}", FROM_ZONE).replace("{to}", TO_ZONE)),
    ).toBeVisible();
    const history = page.getByRole("list", { name: fr.tracking.historyLabel });
    for (const entry of tracking.history) {
      await expect(
        history.getByText(fr.orders.status[entry.status], { exact: true }).first(),
      ).toBeVisible();
    }
  });

  test("SMK-06 T06 R212 CMD-08 #152: cancel the order; the amount shown is the amount sent", async () => {
    test.skip(!number, "SMK-04 placed no order");
    await page.goto(`/fr/commander/confirmation?n=${number}`);
    // What the API says cancelling does now: the dialog must say the same.
    const before = await orderByNumber(page, number);
    // R212: free before the driver arrives. A fee on an order placed seconds ago is a regression.
    expect(before.cancel_option.option, "R212: a fresh order cancels for free").toBe("free");

    await page.getByRole("button", { name: fr.orders.cancel.button }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(fr.orders.cancel.title);
    await expect(dialog).toContainText(squash(fr.orders.cancel.free));
    const shown = squash(await dialog.innerText());

    const canceled = page.waitForResponse(answered("POST", `/v1/orders/${before.id}/cancel`));
    await dialog.getByRole("button", { name: fr.orders.cancel.confirm }).click();
    const response = await canceled;
    expect(response.status(), "the API cancels").toBe(200);
    const result = (await response.json()) as { status: string; fee: string };
    expect(result.status).toBe("canceled");

    // #152: the dialog said it is free, and that is what was sent: "none", with no amount.
    const sent = response.request().postDataJSON() as Record<string, unknown>;
    expect(sent).toEqual({ accepted_fee: "none" });
    expect(shown).toContain(squash(fr.orders.cancel.free));
    expect(result.fee).toBe("none");

    // The screen and the API agree on what was recorded.
    await expect(main(page).getByText(fr.orders.cancel.canceled.title)).toBeVisible();
    const after = await orderByNumber(page, number);
    expect(after.status).toBe("canceled");
    expect(after.cancel?.fee).toBe(result.fee);
    expect(after.cancel?.fee_millimes ?? null).toBeNull();
    await expect(main(page).getByText(fr.orders.cancel.canceled.none)).toBeVisible();
  });

  // GH-224: the same order, seen by staff. API level through the back office's host (T60: the site's host refuses staff); the
  // back office's own screen is SMK-18 (apps.spec.ts).
  test("SMK-09 DR03 T60: the seeded agent signs in with a code from the known secret and lists the customer's order; customers see only their own", async ({
    baseURL,
    browser,
  }) => {
    test.skip(!number, "SMK-04 placed no order");
    const staff = await seedStaff();
    const site = new URL(baseURL as string).origin;
    const agent = await playwrightRequest.newContext({
      baseURL: BACKOFFICE_URL,
      ignoreHTTPSErrors: true,
      extraHTTPHeaders: { origin: BACKOFFICE_URL },
    });
    // The website's own host, the public door.
    const outside = await playwrightRequest.newContext({
      baseURL: site,
      ignoreHTTPSErrors: true,
      extraHTTPHeaders: { origin: site },
    });
    try {
      // Before the sign-in the list is closed.
      expect((await agent.get("/v1/orders")).status(), "no session, no list").toBe(401);

      // A wrong password or a wrong code is the same 401 (T60); one try, the limits allow 5. The wrong code is derived from
      // the real one, so it can never be the right one by chance.
      const realCode = await staffCode(staff.totpSecret);
      const wrongCode = String((Number(realCode) + 500000) % 1e6).padStart(6, "0");
      const wrong = await agent.post("/v1/staff/sessions", {
        data: { identifier: staff.agent.email, password: staff.password, code: wrongCode },
      });
      expect(wrong.status(), "a wrong code is refused").toBe(401);

      // T60: the right password and code are refused on the website's host, also when the client names a door itself (Caddy
      // replaces the header). Before the real sign-in, with the same code: it then works, so the refusals did not spend it.
      const right = {
        identifier: staff.agent.email,
        password: staff.password,
        code: await staffCode(staff.totpSecret),
      };
      const fromSite = await outside.post("/v1/staff/sessions", { data: right });
      expect(fromSite.status(), "no staff sign-in on the website's host").toBe(403);
      const forged = await outside.post("/v1/staff/sessions", {
        data: right,
        headers: { "X-Gofast-Door": "vpn" },
      });
      expect(forged.status(), "a door the client names is not believed").toBe(403);

      const signIn = await agent.post("/v1/staff/sessions", { data: right });
      expect(signIn.status(), "the agent signs in with password and code").toBe(201);
      const who = (await signIn.json()) as { kind: string; role: string; account_id: string };
      expect(who).toMatchObject({ kind: "staff", role: "agent", account_id: staff.agent.id });

      // T60: the working session cookie (cookies ignore the port) is refused on the website's host, and stays alive.
      expect(
        (await agent.get(new URL("/v1/orders", site).href)).status(),
        "the agent's session on the website's host",
      ).toBe(403);

      // DR03 (API side, one role): an agent sees the orders, the customer's included. Canceled orders stay in the list.
      const listed = await agent.get(`/v1/orders?tracking=${number}`);
      expect(listed.status(), "GET /v1/orders as the agent").toBe(200);
      const found = ((await listed.json()) as { items: Order[] }).items;
      expect(found.map((o) => o.tracking_number)).toEqual([number]);
      expect(found[0]!.status).toBe("canceled");
      const all = await agent.get("/v1/orders");
      expect(all.status()).toBe(200);
      expect(
        ((await all.json()) as { items: Order[] }).items.some((o) => o.tracking_number === number),
        "the agent's list holds the order",
      ).toBe(true);
    } finally {
      await agent.dispose();
      await outside.dispose();
    }

    // The customer still sees their own order, and another customer (SMK-01's account) does not see it.
    expect((await orderByNumber(page, number)).tracking_number).toBe(number);
    if (!existsSync(SIGNUP_STATE)) {
      test.info().annotations.push({
        type: "skipped part",
        description: "SMK-01 saved no account, no second customer to compare",
      });
      return;
    }
    const other = await savedSession(browser, baseURL, SIGNUP_STATE);
    try {
      const res = await other.page.request.get(`/v1/orders?tracking=${number}`);
      expect(res.status(), "GET /v1/orders as the other customer").toBe(200);
      expect(
        ((await res.json()) as { items: Order[] }).items,
        "not another customer's order",
      ).toEqual([]);
    } finally {
      await other.context.close();
    }
  });
});

// ── SMK-07 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test.describe("the profile of the seed account", () => {
  let context: BrowserContext;
  let page: Page;
  test.beforeAll(async ({ browser, baseURL }) => {
    test.skip(!existsSync(SEED_STATE), "SMK-02 saved no session");
    ({ context, page } = await savedSession(browser, baseURL, SEED_STATE));
  });
  test.afterAll(async () => {
    await context?.close();
  });

  test("SMK-07 R902 C09: change the name, read it back after a reload, then put it back", async () => {
    await page.goto("/fr/compte/profil");
    const field = page.getByLabel(fr.profile.info.name);
    // What the API holds now is what the form shows.
    const original = (await me(page)).name;
    await expect(field).toHaveValue(original);
    const rename = async (name: string) => {
      await page.getByLabel(fr.profile.info.name).fill(name);
      const saved = page.waitForResponse(answered("PATCH", "/v1/me"));
      await page.getByRole("button", { name: fr.profile.info.save }).click();
      const response = await saved;
      expect(response.status(), "the API saves the name").toBe(200);
      expect(((await response.json()) as Me).name).toBe(name);
      await expect(page.getByText(fr.profile.saved).first()).toBeVisible();
    };

    try {
      const next = `${original} Bis`;
      await rename(next);
      // After a reload the page reads the name from the API again.
      const reread = page.waitForResponse(answered("GET", "/v1/me"));
      await page.reload();
      expect(((await (await reread).json()) as Me).name).toBe(next);
      await expect(page.getByLabel(fr.profile.info.name)).toHaveValue(next);
      expect((await me(page)).name).toBe(next);
    } finally {
      // The seed account is left as it was found: a second run on a kept database starts from the same name (S2).
      if ((await me(page)).name !== original) {
        await page.goto("/fr/compte/profil");
        await expect(page.getByLabel(fr.profile.info.name)).toBeVisible();
        await rename(original);
      }
    }
    expect((await me(page)).name, "the name is back").toBe(original);
  });
});

// ── SMK-08 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test("SMK-08 T37 R105: close the account made in SMK-01, then sign-in with it fails", async ({
  browser,
  baseURL,
  page,
}) => {
  test.skip(
    !existsSync(SIGNUP_STATE) || !existsSync(SIGNUP_ACCOUNT_FILE),
    "SMK-01 saved no account",
  );
  const { phone } = JSON.parse(readFileSync(SIGNUP_ACCOUNT_FILE, "utf8")) as { phone: string };
  const seed = await seedAccount();
  expect(phone, "never the seed account").not.toBe(seed.phone);

  const owner = await savedSession(browser, baseURL, SIGNUP_STATE);
  try {
    expect((await me(owner.page)).phone, "the saved session is the sign-up account's").toBe(phone);
    await owner.page.goto("/fr/compte/profil");
    await owner.page.getByRole("button", { name: fr.profile.account.close }).click();
    const dialog = owner.page.getByRole("dialog");
    await expect(dialog).toContainText(fr.profile.close.title);
    const closed = owner.page.waitForResponse(answered("DELETE", "/v1/me"));
    await dialog.getByRole("button", { name: fr.profile.close.confirm }).click();
    expect((await closed).status(), "the API closes the account").toBe(204);
    await expect(owner.page).toHaveURL(/\/fr$/);
    expect((await owner.page.request.get("/v1/me")).status(), "the session is over").toBe(401);
  } finally {
    await owner.context.close();
  }

  // A fresh browser (no session): the phone and the password no longer open anything.
  await openForm(page, "/fr/connexion");
  await page.getByLabel(fr.auth.signIn.identifier).fill(typed(phone));
  await page.getByLabel(fr.auth.signIn.password).fill(SIGNUP_PASSWORD);
  const refused = page.waitForResponse(answered("POST", "/v1/sessions"));
  await page.getByRole("button", { name: fr.auth.signIn.submit, exact: true }).click();
  expect((await refused).status(), "the API refuses the closed account").toBe(401);
  await expect(page.getByText(fr.auth.signIn.invalid)).toBeVisible();
  await expect(page).toHaveURL(/\/fr\/connexion$/);
  expect((await page.request.get("/v1/me")).status(), "no session").toBe(401);
});

// ── SMK-10 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
/** A phone no other test uses: not the seed's (90), the recipient's (91) nor SMK-01's (10 to 89). */
const GUEST_PHONE = "+21621000092";

test("SMK-10 CMD-03 R102: a guest orders with a phone code", async ({ page }) => {
  await fillZones(page);
  await fillOrder(page, GUEST_PHONE);
  await page.getByRole("button", { name: fr.cmd.continue }).click();
  await expect(page).toHaveURL(/\/commander\/service$/);
  await page.getByRole("radio", { name: /Standard/ }).click();
  await expect(page.getByRole("radio", { name: /Standard/ })).toBeChecked();
  await page.getByRole("button", { name: fr.order.service.submit }).click();
  await expect(page).toHaveURL(/\/commander\/verification$/);
  const cash = page.getByRole("radio", {
    name: new RegExp(fr.order.review.payments.cashPickup.title),
  });
  await cash.click();
  await expect(cash).toBeChecked();
  await page.getByRole("checkbox", { name: /CGV/ }).check();

  expect((await page.request.get("/v1/me")).status(), "no session before the order").toBe(401);
  const sent = page.waitForResponse(answered("POST", "/v1/phone-checks"));
  await page.getByRole("button", { name: fr.order.review.submit }).click();
  expect((await sent).status(), "the API accepts the code request").toBe(202);
  await expect(page).toHaveURL(/\/commander\/code$/);

  const code = await smsCode(GUEST_PHONE, "order");
  const box = page.getByLabel(new RegExp(fr.auth.code.label.replace("{length}", "\\d+")));
  await reactAttached(box);
  await box.fill(code);
  const verified = page.waitForResponse(answered("POST", "/v1/phone-checks/verify"));
  const created = page.waitForResponse(answered("POST", "/v1/orders"));
  await page.getByRole("button", { name: fr.auth.code.verify, exact: true }).click();
  expect((await verified).status(), "the API accepts the code").toBe(200);
  const response = await created;
  expect(response.status(), "the API creates the order").toBe(201);
  const order = (await response.json()) as Order;

  await expect(page).toHaveURL(/\/fr\/commander\/confirmation\?n=FG-/);
  await expect(main(page).getByText(order.tracking_number, { exact: true })).toBeVisible();
  // The session of the 201 (the light account).
  expect(await me(page)).toMatchObject({ phone: GUEST_PHONE, phone_verified: true });
});

// ── SMK-14 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
/** A made-up applicant: a phone no other test uses. Small real files: the API reads their first bytes and scans them. */
const APPLICANT_PHONE = "21 000 093";
const SMALL_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0/Kids[]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);

test("SMK-14 FE-05 BO-11: a guest sends a driver application, the six papers through the firewall, the scanner and the store", async ({
  page,
}) => {
  const copy = fr.driver.form;
  await openForm(page, "/fr/livreur");
  await page.getByLabel(copy.fullName).fill("Candidat Fumée");
  await page.getByLabel(copy.phone).fill(APPLICANT_PHONE);

  const started = page.waitForResponse(answered("POST", "/v1/driver-application-uploads"));
  // The real widget: ticking it computes the proof of work of the API's challenge.
  await page.getByRole("checkbox", { name: fr.contact.form.captcha }).click();
  expect((await started).status(), "the API accepts the solved captcha").toBe(201);

  const papers = [
    // An apostrophe in the name: the firewall refuses it, so it must not be sent as it is.
    { kind: "cin", name: "carte d'identité.png", mimeType: "image/png", buffer: SMALL_PNG },
    { kind: "licence", name: "permis.pdf", mimeType: "application/pdf", buffer: SMALL_PDF },
    {
      kind: "registration",
      name: "carte-grise.pdf",
      mimeType: "application/pdf",
      buffer: SMALL_PDF,
    },
    { kind: "insurance", name: "assurance.pdf", mimeType: "application/pdf", buffer: SMALL_PDF },
    { kind: "vehiclePhoto", name: "vehicule.png", mimeType: "image/png", buffer: SMALL_PNG },
    { kind: "bankDetails", name: "rib.pdf", mimeType: "application/pdf", buffer: SMALL_PDF },
  ];
  for (const { kind, ...file } of papers) {
    const card = main(page).locator(`[data-document="${kind}"]`);
    const uploaded = page.waitForResponse(
      answered("POST", "/v1/driver-application-uploads/documents"),
    );
    await card.locator("input:not([capture])").setInputFiles(file);
    expect((await uploaded).status(), `the API stores ${kind}`).toBe(201);
    await expect(card).toHaveAttribute("data-state", "stored");
  }

  const sent = page.waitForResponse(answered("POST", "/v1/driver-applications"));
  await page.getByRole("button", { name: copy.submit }).click();
  const response = await sent;
  expect(response.status(), "the API records the application").toBe(201);
  const { reference } = (await response.json()) as { reference: string };
  expect(reference).toMatch(/^CL-\d{4,}$/);
  await expect(main(page).getByText(reference, { exact: true })).toBeVisible();
});

// ── SMK-15, SMK-16 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test("SMK-15 FE-10 R204: the zones page draws the API's zones, and the simulator shows the quote the API sent", async ({
  page,
}) => {
  const drawn = page.waitForResponse(answered("GET", "/v1/zone-outlines"));
  await page.goto("/fr/zones");
  const response = await drawn;
  expect(response.status(), "GET /v1/zone-outlines").toBe(200);
  const { items } = (await response.json()) as { items: { name: string; outline: unknown }[] };
  const shapes = items.filter((zone) => zone.outline !== null);
  expect(shapes.length, "the migrations load the délégations").toBeGreaterThan(40);
  await expect(main(page).locator("svg path[data-zone]")).toHaveCount(shapes.length);

  await page.getByRole("link", { name: fr.simulator.title }).click();
  const simulator = page.getByRole("region", { name: fr.simulator.title });
  const from = simulator.locator('select[name="departure"]');
  await expect(from.getByRole("option", { name: FROM_ZONE, exact: true })).toBeAttached();
  await from.selectOption({ label: FROM_ZONE });
  await simulator.locator('select[name="arrival"]').selectOption({ label: TO_ZONE });
  const quoted = page.waitForResponse(quoteFor("standard"));
  await simulator.getByRole("button", { name: fr.simulator.submit }).click();
  const answer = await quoted;
  expect(answer.status(), "POST /v1/quotes from the simulator").toBe(201);
  const { total_millimes } = (await answer.json()) as Quote;
  const [dinars, millimes] = [Math.floor(total_millimes / 1000), total_millimes % 1000];
  await expect(simulator.getByTestId("estimate")).toContainText(
    `${dinars},${String(millimes).padStart(3, "0")}`,
  );
});

test("SMK-16 FE-11: a merchant's quote request opens a ticket on the API", async ({ page }) => {
  await page.goto("/fr/commercants");
  const form = main(page).locator("#devis");
  const shop = form.getByLabel(fr.merchants.form.shop);
  await reactAttached(shop);
  await shop.fill("Boutique Fumée");
  await form.getByLabel(fr.contact.form.phone).fill("21 000 094");
  await form.getByLabel(fr.contact.form.email).fill("boutique@example.test");
  await form.getByLabel(fr.merchants.form.volume).selectOption({ index: 2 });
  await form.getByRole("checkbox", { name: fr.contact.form.captcha }).click();
  await expect(form.getByText(fr.contact.captcha.verified, { exact: true })).toBeVisible();
  const sent = page.waitForResponse(answered("POST", "/v1/contact-requests"));
  await form.getByRole("button", { name: fr.merchants.talk.cta }).click();
  const response = await sent;
  expect(response.status(), "the API opens the ticket").toBe(201);
  const { reference } = (await response.json()) as { reference: string };
  await expect(main(page).getByText(reference, { exact: true })).toBeVisible();
});

// ── SMK-11 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * One cash order of the signed-in merchant, placed on the API itself (the order screens are proven by SMK-03, 04).
 * Tomorrow 10:00 to 12:00 in Tunis: never over, and in the day. The total sent back is the quote's own.
 */
async function placeMerchantOrder(
  page: Page,
  origin: string,
  merchant: SeedAccount,
): Promise<Order> {
  const catalog = await page.request.get("/v1/services");
  expect(catalog.status(), "GET /v1/services").toBe(200);
  const { zones } = (await catalog.json()) as { zones: { id: string; name: string }[] };
  const address = (text: string, name: string) => {
    const zone = zones.find((z) => z.name === name);
    expect(zone, `the délégation ${name}`).toBeDefined();
    return { text, zone_id: zone!.id };
  };
  const departure = address("12 rue des Orangers", FROM_ZONE);
  const arrival = address("5 avenue de la Liberté", TO_ZONE);
  const day = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const slot = { start_at: `${day}T09:00:00Z`, end_at: `${day}T11:00:00Z` };
  const parcels = [{ weight_g: 2000 }];

  const quoted = await page.request.post("/v1/quotes", {
    headers: { origin },
    data: {
      service: "standard",
      parcel_type: "small",
      parcels,
      departure,
      arrival,
      pickup_start_at: slot.start_at,
    },
  });
  expect(quoted.status(), "POST /v1/quotes as the merchant").toBe(201);
  const quote = (await quoted.json()) as Quote;

  const created = await page.request.post("/v1/orders", {
    headers: { origin, "Idempotency-Key": randomUUID() },
    data: {
      quote_id: quote.id,
      accepted_total_millimes: quote.total_millimes,
      sender: { name: merchant.name, phone: merchant.phone, address: departure, slot },
      recipient: { name: "Amel B.", phone: "+21621000091", address: arrival },
      parcel: { type: "small", parcels, content: "Documents de test" },
      service: { code: "standard" },
      payment_mode: "cashPickup",
      terms_accepted: true,
    },
  });
  expect(created.status(), "POST /v1/orders as the merchant").toBe(201);
  const order = (await created.json()) as Order;
  expect(order.total_millimes).toBe(quote.total_millimes);
  return order;
}

test.describe("the merchant's orders: list, search, detail, slip, cancel", () => {
  test.describe.configure({ mode: "serial" });
  let context: BrowserContext;
  let page: Page;
  // What one test hands to the next.
  let order: Order | undefined;

  test.beforeAll(async ({ browser, baseURL }) => {
    context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true, locale: "fr-FR" });
    page = await context.newPage();
  });
  test.afterAll(async () => {
    await context?.close();
  });

  test("SMK-11 ESP-04 EX06 EX07 T01: the seed merchant signs in and places a cash order on the API", async ({
    baseURL,
  }) => {
    const merchant = await seedMerchant();
    await signInThroughPage(page, merchant);
    await expect(page).toHaveURL(/\/fr\/pro$/);
    expect(await me(page)).toMatchObject({ phone: merchant.phone, phone_verified: true });
    order = await placeMerchantOrder(page, new URL(baseURL as string).origin, merchant);
  });

  test("SMK-11 ESP-04 EX06 EX07 T01: the list in fr, ar and en shows the order with the API's price, and finds it by number", async () => {
    test.skip(!order, "the merchant placed no order");
    const { tracking_number: number, total_millimes: total } = order!;
    const row = () => page.getByRole("row").filter({ hasText: number });

    for (const locale of ["ar", "en", "fr"] as const) {
      await page.goto(`/${locale}/pro/commandes`);
      await expect(row(), `the row in ${locale}`).toContainText(formatMillimes(total, locale));
    }

    const box = page.getByRole("searchbox", { name: fr.orders.list.searchLabel });
    await reactAttached(box);
    await box.fill(number);
    await page.getByRole("button", { name: fr.orders.list.searchSubmit, exact: true }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("q")).toBe(number);
    await expect(page.getByRole("row").filter({ hasText: /FG-/ })).toHaveCount(1);
    await expect(row()).toContainText(money(total));
  });

  test("SMK-11 ESP-04 EX06 EX07 T01: the detail shows the status and the slip, and cancels for free", async () => {
    test.skip(!order, "the merchant placed no order");
    const number = order!.tracking_number;
    await page.goto(`/fr/pro/commandes/${number}`);
    const before = await orderByNumber(page, number);
    expect(before.cancel_option.option, "R212: a fresh order cancels for free").toBe("free");
    await expect(main(page).getByText(number).first()).toBeVisible();
    await expect(
      main(page)
        .getByText(fr.orders.status[before.status as Tracking["status"]], { exact: true })
        .first(),
    ).toBeVisible();
    await expect(main(page).getByText(money(before.total_millimes)).first()).toBeVisible();

    const slip = page.getByRole("link", { name: fr.orders.detail.slip });
    const href = await slip.getAttribute("href");
    expect(href, "the slip link").not.toBeNull();
    const file = await page.request.get(href!);
    expect(file.status(), "the slip").toBe(200);
    expect(file.headers()["content-type"]).toContain("application/pdf");

    const button = page.getByRole("button", { name: fr.orders.cancel.button });
    await reactAttached(button);
    await button.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(squash(fr.orders.cancel.free));
    const canceled = page.waitForResponse(answered("POST", `/v1/orders/${before.id}/cancel`));
    await dialog.getByRole("button", { name: fr.orders.cancel.confirm }).click();
    const response = await canceled;
    expect(response.status(), "the API cancels").toBe(200);
    // #152: the dialog said it is free, and that is what was sent.
    expect(response.request().postDataJSON()).toEqual({ accepted_fee: "none" });

    await expect(main(page).getByText(fr.orders.cancel.canceled.none)).toBeVisible();
    const after = await orderByNumber(page, number);
    expect(after.status).toBe("canceled");
    expect(after.cancel?.fee).toBe("none");
    expect(after.cancel?.fee_millimes ?? null).toBeNull();
  });

  test("SMK-11 ESP-04 EX06 EX07 T01: the customer's order is not found for the merchant", async ({
    browser,
    baseURL,
  }) => {
    test.skip(!order, "the merchant did not sign in");
    test.skip(!existsSync(SEED_STATE), "SMK-02 saved no session");
    const customer = await savedSession(browser, baseURL, SEED_STATE);
    let theirs: Order | undefined;
    try {
      const listed = await customer.page.request.get("/v1/orders");
      expect(listed.status(), "GET /v1/orders as the customer").toBe(200);
      theirs = ((await listed.json()) as { items: Order[] }).items[0];
    } finally {
      await customer.context.close();
    }
    test.skip(!theirs, "SMK-04 placed no order");

    await page.goto(`/fr/pro/commandes/${theirs!.tracking_number}`);
    await expect(main(page).getByText(fr.orders.detail.notFound.title)).toBeVisible();
    const direct = await page.request.get(`/v1/orders/${theirs!.id}`);
    expect(direct.status(), "GET /v1/orders/{id} as the merchant").toBe(404);
  });

  // Last of the group: the order is canceled by then, and a claim is allowed on any order of the company.
  test("SMK-12 ESP-06 EX10 T30: the merchant claims on its order, reads it in fr, ar and en and replies; another's claim is not found", async ({
    browser,
    baseURL,
  }) => {
    test.skip(!order, "the merchant placed no order");
    const origin = new URL(baseURL as string).origin;
    const number = order!.tracking_number;
    const text = "Réclamation de test sur la commande.";
    const answer = "Précision de test.";

    await page.goto(`/fr/pro/commandes/${number}`);
    await page.getByRole("link", { name: fr.orders.detail.report }).click();
    await expect(page).toHaveURL(new RegExp(`/fr/pro/reclamations/nouvelle\\?commande=${number}$`));
    const subject = page.getByRole("combobox", { name: fr.claims.new.category });
    await reactAttached(subject);
    await subject.selectOption("damage");
    // R801: today in Tunis, after the order was created, so the real API takes it.
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tunis" }).format(new Date());
    await page.getByLabel(fr.claims.new.foundOn).fill(today);
    await page.getByRole("textbox", { name: fr.claims.new.message }).fill(text);
    const opened = page.waitForResponse(answered("POST", "/v1/tickets"));
    await page.getByRole("button", { name: fr.claims.new.submit, exact: true }).click();
    const response = await opened;
    expect(response.status(), "the API opens the claim").toBe(201);
    const { ref } = (await response.json()) as { ref: string };
    await expect(page).toHaveURL(new RegExp(`/fr/pro/reclamations/${ref}$`));

    for (const locale of ["ar", "en", "fr"] as const) {
      await page.goto(`/${locale}/pro/reclamations`);
      await expect(
        page.getByRole("row").filter({ hasText: ref }),
        `the row in ${locale}`,
      ).toContainText(number);
      await page.goto(`/${locale}/pro/reclamations/${ref}`);
      await expect(main(page).getByText(text), `the message in ${locale}`).toBeVisible();
      await expect(main(page).getByText(number).first()).toBeVisible();
    }

    const reply = page.getByRole("textbox", { name: fr.claims.detail.reply.label });
    await reactAttached(reply);
    await reply.fill(answer);
    // A file goes with the reply: the real scanner and store take it, and give the same bytes back.
    const uploaded = page.waitForResponse(answered("POST", "/v1/ticket-attachments"));
    await page
      .locator('input[type="file"]')
      // An apostrophe: the proxy's firewall refuses it in a file name, so the web sends the curly one.
      .setInputFiles({ name: "l'emballage.png", mimeType: "image/png", buffer: SMALL_PNG });
    const upload = await uploaded;
    expect(upload.status(), "the API scans and stores the file").toBe(201);
    const { id: fileId } = (await upload.json()) as { id: string };
    await expect(main(page).getByText(fr.claims.new.ready)).toBeVisible();
    const sent = page.waitForResponse(answered("POST", `/v1/tickets/${ref}/messages`));
    await page.getByRole("button", { name: fr.claims.detail.reply.submit, exact: true }).click();
    expect((await sent).status(), "the API saves the reply").toBe(201);
    await expect(main(page).getByText(answer)).toBeVisible();

    const read = page.waitForResponse(answered("GET", `/v1/tickets/${ref}/attachments/${fileId}`));
    await main(page)
      .getByRole("button", { name: /l’emballage\.png/ })
      .click();
    const file = await read;
    expect(file.status(), "the API gives the file back").toBe(200);
    expect(file.headers()["content-type"]).toContain("image/png");
    // Read once more outside the page: the bytes as the server sends them, in hex so that a difference shows.
    const again = await page.request.get(new URL(file.url()).pathname);
    expect(again.status()).toBe(200);
    expect((await again.body()).toString("hex"), "the same bytes").toBe(SMALL_PNG.toString("hex"));
    // Drawn, not only there: the page received a whole picture.
    await expect(page.getByRole("dialog").getByRole("img")).toHaveJSProperty("naturalWidth", 1);
    await page.getByRole("button", { name: fr.claims.detail.close }).click();

    test.skip(!existsSync(SEED_STATE), "SMK-02 saved no session");
    const customer = await savedSession(browser, baseURL, SEED_STATE);
    let theirs: string | undefined;
    try {
      const listed = await customer.page.request.get("/v1/orders");
      const first = ((await listed.json()) as { items: Order[] }).items[0];
      if (first) {
        const created = await customer.page.request.post("/v1/tickets", {
          headers: { origin, "Idempotency-Key": randomUUID() },
          data: { order_code: first.tracking_number, category: "other", message: text },
        });
        expect(created.status(), "POST /v1/tickets as the customer").toBe(201);
        theirs = ((await created.json()) as { ref: string }).ref;
      }
    } finally {
      await customer.context.close();
    }
    test.skip(!theirs, "SMK-04 placed no order");

    await page.goto(`/fr/pro/reclamations/${theirs}`);
    await expect(main(page).getByText(fr.claims.detail.notFound.title)).toBeVisible();
    const direct = await page.request.get(`/v1/tickets/${theirs}`);
    expect(direct.status(), "GET /v1/tickets/{id} as the merchant").toBe(404);
  });

  test("SMK-13 PRO-03 EX12: the merchant picks one of its pickup points on the order's first step", async ({
    baseURL,
  }) => {
    test.skip(!order, "the merchant did not sign in");
    const headers = { origin: new URL(baseURL as string).origin };
    const points = [
      { label: "Point de test A", text: "3 rue des Jasmins", landmark: "Porte bleue" },
      { label: "Point de test B", text: "7 rue des Oliviers", landmark: "" },
    ];
    const made: string[] = [];
    try {
      for (const data of points) {
        const created = await page.request.post("/v1/me/pickup-points", { headers, data });
        expect(created.status(), "POST /v1/me/pickup-points").toBe(201);
        made.push(((await created.json()) as { id: string }).id);
      }
      await page.goto("/fr/commander/expediteur");
      const first = page.getByRole("radio", { name: points[0]!.label });
      const second = page.getByRole("radio", { name: points[1]!.label });
      await expect(first).toBeVisible();
      await reactAttached(second);
      await second.check();
      await expect(
        page.getByRole("combobox", { name: fr.order.sender.address, exact: true }),
      ).toHaveValue(points[1]!.text);
    } finally {
      for (const id of made) {
        const removed = await page.request.delete(`/v1/me/pickup-points/${id}`, { headers });
        expect(removed.status(), "DELETE /v1/me/pickup-points/{id}").toBe(204);
      }
    }
  });
});

// ── SMK-17 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
/** The map's tile file, which the stack does not have: the fixture of the api specs, answered with Range as Caddy does. */
async function serveTiles(page: Page) {
  const tiles = readFileSync(path.join(process.cwd(), "e2e/fixtures/tunis-centre.pmtiles"));
  await page.route("**/tiles/tunisia.pmtiles", (route) => {
    const range = /bytes=(\d+)-(\d+)/.exec(route.request().headers().range ?? "");
    const from = range ? Number(range[1]) : 0;
    const to = range ? Math.min(Number(range[2]), tiles.length - 1) : tiles.length - 1;
    return route.fulfill({
      status: range ? 206 : 200,
      body: tiles.subarray(from, to + 1),
      headers: {
        "accept-ranges": "bytes",
        ...(range ? { "content-range": `bytes ${from}-${to}/${tiles.length}` } : {}),
      },
    });
  });
}

/**
 * W11 or W12: the street, the délégation, then the pin at the centre of the map, which opened on that délégation's
 * outline. The centre of the box of Bab Bhar and of La Marsa lies inside each (infra/data/zones). The API checks the pin.
 */
async function pinAddress(page: Page, label: string, street: string, zone: string) {
  await page.getByRole("combobox", { name: label, exact: true }).fill(street);
  const picked = page.waitForResponse(answered("POST", "/v1/zone-checks"));
  await page.getByLabel(fr.order.address.delegation).selectOption({ label: zone });
  expect((await picked).status(), `zone check of ${zone}`).toBe(200);
  await expect(page.getByTestId("street-map")).toHaveAttribute("data-ready", "");
  const checked = page.waitForResponse(answered("POST", "/v1/zone-checks"));
  await page.getByRole("button", { name: fr.order.address.map.placeAtCentre }).click();
  const check = await checked;
  expect(check.request().postDataJSON(), "the pin is checked").toHaveProperty("pin");
  expect(((await check.json()) as { status: string }).status).toBe("in_zone");
  await expect(page.getByRole("status").filter({ hasText: fr.order.address.inZone })).toBeVisible();
}

test("SMK-17 CMD-02 R201 R209: an order with two pins under 100 DT is confirmed by the server alone", async ({
  browser,
  baseURL,
}) => {
  test.skip(!existsSync(SEED_STATE), "SMK-02 saved no session");
  const seed = await seedAccount();
  const { context, page } = await savedSession(browser, baseURL, SEED_STATE);
  // The view is read as soon as it is set: no animation before "place at the centre".
  await page.emulateMedia({ reducedMotion: "reduce" });
  await serveTiles(page);

  await openForm(page, "/fr/commander/expediteur");
  await pinAddress(page, fr.order.sender.address, "12 rue des Orangers", FROM_ZONE);
  await page.getByRole("textbox", { name: fr.order.sender.name, exact: true }).fill("Yasmine K.");
  await page
    .getByRole("textbox", { name: fr.order.sender.phone, exact: true })
    .fill(typed(seed.phone));
  const slot = page.getByLabel(fr.order.sender.slot);
  await expect(slot.locator("option").nth(1)).toBeAttached();
  await slot.selectOption({ index: (await slot.locator("option").count()) - 1 });
  await page.getByRole("button", { name: fr.cmd.continue }).click();

  await expect(page).toHaveURL(/\/commander\/destinataire$/);
  await pinAddress(page, fr.order.recipient.address, "5 avenue de la Liberté", TO_ZONE);
  await page.getByRole("textbox", { name: fr.order.recipient.name, exact: true }).fill("Amel B.");
  await page
    .getByRole("textbox", { name: fr.order.recipient.phone, exact: true })
    .fill("+216 21 000 091");
  await page.getByRole("button", { name: fr.cmd.continue }).click();

  await expect(page).toHaveURL(/\/commander\/colis$/);
  await page.getByRole("radio", { name: new RegExp(fr.order.parcel.types.small.name) }).check();
  await page.getByRole("textbox", { name: fr.order.parcel.weight, exact: true }).fill("2");
  await page
    .getByRole("textbox", { name: fr.order.parcel.content, exact: true })
    .fill("Documents de test");
  await page.getByRole("button", { name: fr.cmd.continue }).click();

  await expect(page).toHaveURL(/\/commander\/service$/);
  await page.getByRole("radio", { name: /Standard/ }).click();
  await expect(page.getByRole("radio", { name: /Standard/ })).toBeChecked();
  await page.getByRole("button", { name: fr.order.service.submit }).click();
  await expect(page).toHaveURL(/\/commander\/verification$/);
  await expect(main(page).getByText(fr.order.address.pinText)).toHaveCount(2);
  const cash = page.getByRole("radio", {
    name: new RegExp(fr.order.review.payments.cashPickup.title),
  });
  await cash.click();
  await expect(cash).toBeChecked();
  await page.getByRole("checkbox", { name: /CGV/ }).check();

  const created = page.waitForResponse(answered("POST", "/v1/orders"));
  await page.getByRole("button", { name: fr.order.review.submit }).click();
  const response = await created;
  expect(response.status(), "the API creates the order").toBe(201);
  const sent = response.request().postDataJSON() as {
    sender: { address: Record<string, unknown> };
    recipient: { address: Record<string, unknown> };
  };
  for (const { address } of [sent.sender, sent.recipient]) {
    expect(address).toHaveProperty("pin");
    expect(address).not.toHaveProperty("zone_id");
  }
  const order = (await response.json()) as Order & { address_unconfirmed: boolean };
  // R209: a verified customer, under the confirmation cap (100 DT, the seeded setting), both addresses pinned.
  expect(order.total_millimes).toBeLessThan(100_000);
  expect(order.status).toBe("confirmed");
  expect(order.address_unconfirmed).toBe(false);

  // Cleaned up: the order is canceled, free while no driver arrived (R212).
  const canceled = await page.request.post(`/v1/orders/${order.id}/cancel`, {
    headers: { origin: new URL(page.url()).origin },
    data: { accepted_fee: "none" },
  });
  expect(canceled.status(), "the API cancels").toBe(200);
  await context.close();
});
