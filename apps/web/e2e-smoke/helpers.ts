import { randomUUID } from "node:crypto";
import {
  expect,
  type BrowserContext,
  type Locator,
  type Page,
  type Response,
} from "@playwright/test";
import { CODE_LENGTH, DRIVER_PIN_LENGTH } from "@fastgo/domain";
import fr from "@fastgo/i18n/fr";
import { formatMillimes } from "@fastgo/i18n/format";
import { openForm } from "../e2e/helpers";
import {
  BACKOFFICE_URL,
  seedStaff,
  smsCode,
  staffCode,
  typed,
  type SeedAccount,
  type StaffAccount,
} from "./stack";

/**
 * What the real-stack tests do in a browser, shared by smoke.spec.ts, apps.spec.ts, day.spec.ts, money.spec.ts
 * and steps.ts (GH-183). Nothing here fakes an answer: each step reads what the API said.
 */

export type Quote = { id: string; service: string; total_millimes: number };
export type Order = {
  id: string;
  tracking_number: string;
  status: string;
  total_millimes: number;
  cancel: { fee: string; fee_millimes: number | null } | null;
  cancel_option: { option: string; fee_millimes: number | null };
};

/** The two délégations of the order (names in the API's catalog). */
export const FROM_ZONE = "Bab Bhar";
export const TO_ZONE = "La Marsa";

export const answered =
  (method: string, pathname: string) =>
  (response: Response): boolean =>
    response.request().method() === method && new URL(response.url()).pathname === pathname;

export const money = (millimes: number) => formatMillimes(millimes, "fr");

/** Every 403 of the context: a block of the WAF (On in this run), a refused origin or a right. Read at the end. */
export function refusals(context: BrowserContext): string[] {
  const seen: string[] = [];
  context.on("response", (response) => {
    if (response.status() === 403)
      seen.push(`${response.request().method()} ${new URL(response.url()).pathname}`);
  });
  return seen;
}

/** A call from the page itself: same origin, its cookie and its Origin header, as the app sends it. */
export function call(
  page: Page,
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return page.evaluate(
    async ([method, url, body, headers]) => {
      const response = await fetch(url, {
        method,
        headers: {
          ...(body ? { "content-type": "application/json" } : {}),
          ...(JSON.parse(headers) as Record<string, string>),
        },
        ...(body ? { body } : {}),
      });
      return {
        status: response.status,
        json: (await response.json().catch(() => null)) as unknown,
      };
    },
    [method, url, body === undefined ? "" : JSON.stringify(body), JSON.stringify(headers)] as const,
  );
}

/** React must be attached to a control before it is used (RV-10): the first thing React adds is a props key. */
export async function reactAttached(control: Locator) {
  await expect
    .poll(() =>
      control.evaluate((el) => Object.keys(el).some((key) => key.startsWith("__reactProps"))),
    )
    .toBe(true);
}

// ── The back office ──────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A seeded staff member signs in on the back office's own host. A code is good once: when another test used this
 * account within the same 30 s step, the API answers 401 and the next step's code (which it accepts too) is typed.
 */
export async function staffSignIn(page: Page, who: StaffAccount) {
  const office = fr.backoffice.signIn;
  const { password, totpSecret } = await seedStaff();
  await page.goto(`${BACKOFFICE_URL}/fr/connexion`);
  const identifier = page.getByLabel(office.identifier);
  await reactAttached(identifier);
  await identifier.fill(who.email);
  await page.getByLabel(office.password, { exact: true }).fill(password);
  let status = 0;
  for (const ahead of [0, 30_000]) {
    await page.getByLabel(office.code).fill(await staffCode(totpSecret, Date.now() + ahead));
    const answer = page.waitForResponse(answered("POST", "/v1/staff/sessions"));
    await page.getByRole("button", { name: office.submit, exact: true }).click();
    status = (await answer).status();
    if (status !== 401) break;
    await expect(page.getByLabel(office.code)).toHaveValue("");
    await page.getByLabel(office.password, { exact: true }).fill(password);
  }
  expect(status, `the ${who.role} signs in`).toBe(201);
  await expect(page).not.toHaveURL(/connexion/);
}

// ── The website ──────────────────────────────────────────────────────────────────────────────────────────────────

/** The sign-in page, filled and sent; the API must open the session. */
export async function signInThroughPage(page: Page, account: SeedAccount) {
  await openForm(page, "/fr/connexion");
  await page.getByLabel(fr.auth.signIn.identifier).fill(typed(account.phone));
  await page.getByLabel(fr.auth.signIn.password).fill(account.password);
  const signedIn = page.waitForResponse(answered("POST", "/v1/sessions"));
  await page.getByRole("button", { name: fr.auth.signIn.submit, exact: true }).click();
  expect((await signedIn).status(), "the API opens the session").toBe(201);
}

/** The home form: street and délégation per side, each zone checked by the API. */
export async function fillZones(page: Page) {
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

/** A signed-in customer's name and phone are on one line, which opens (O3); a guest has the fields. */
export async function fillSenderName(page: Page, value: string) {
  const name = page.getByRole("textbox", { name: fr.order.sender.name, exact: true });
  const edit = page.getByRole("button", { name: fr.order.sender.editContact });
  await expect(edit.or(name)).toBeVisible();
  if (await edit.isVisible()) await edit.click();
  await name.fill(value);
}

/** W11, W12 and W13 filled; the Continue of W13 is left to the test. */
export async function fillOrder(page: Page, senderPhone: string) {
  // W11, W12, W13: the délégations came from the home form; the rest is typed.
  await expect(page).toHaveURL(/\/fr\/commander\/expediteur$/);
  await expect(page.getByRole("status").filter({ hasText: fr.order.address.inZone })).toBeVisible();
  await fillSenderName(page, "Yasmine K.");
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

/**
 * An order of the signed-in merchant, placed with the page's own requests: the guided form is the customer's, which
 * the website's tests walk, and the API's price, payment rules and COD ceiling apply here the same way. `cod` makes
 * the cash on delivery of the one parcel from the price the API quoted.
 */
export async function placeMerchantOrder(
  page: Page,
  origin: string,
  merchant: SeedAccount,
  options: OrderOptions = {},
): Promise<Order> {
  const { quote, answer } = await sendMerchantOrder(page, origin, merchant, options);
  expect(answer.status(), `POST /v1/orders as the merchant: ${await answer.text()}`).toBe(201);
  const order = (await answer.json()) as Order;
  expect(order.total_millimes).toBe(quote.total_millimes);
  return order;
}

type OrderOptions = {
  paymentMode?: "cashPickup" | "cashDelivery";
  cod?: (price: number) => number;
};

/**
 * The same order, sent and answered as the API chooses (a refusal too, money.spec.ts). Any signed-in account may send
 * it: an individual's cash order goes the same way.
 */
export async function sendMerchantOrder(
  page: Page,
  origin: string,
  merchant: SeedAccount,
  { paymentMode = "cashPickup", cod }: OrderOptions = {},
) {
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
      parcel: {
        type: "small",
        parcels,
        content: "Documents de test",
        ...(cod ? { cod_millimes: [cod(quote.total_millimes)] } : {}),
      },
      service: { code: "standard" },
      payment_mode: paymentMode,
      terms_accepted: true,
      // Paid by the recipient: the sender accepts to bear the carriage and the return if they refuse.
      ...(paymentMode === "cashDelivery" ? { freight_payer_accepted: true } : {}),
    },
  });
  return { quote, answer: created };
}

// ── The driver app ───────────────────────────────────────────────────────────────────────────────────────────────

export const DRIVER_URL = new URL(process.env.SMOKE_DRIVER_URL ?? "https://driver.localhost:18443")
  .origin;

export async function typePin(page: Page, pin: string) {
  expect(pin).toHaveLength(DRIVER_PIN_LENGTH);
  for (const digit of pin) await page.getByRole("button", { name: digit, exact: true }).click();
}

/**
 * The first launch of a driver staff created: a phone nobody knows asks for a code (read from the outbox, so the
 * worker must not run), chooses a PIN, is enrolled and signs in.
 */
export async function driverFirstLaunch(page: Page, phone: string, pin: string) {
  const app = fr.driverApp;
  const heading = page.getByRole("heading", { level: 1 });

  // A phone nobody knows: "/" leads to the unknown-device screen and its first launch.
  await page.goto(DRIVER_URL);
  await expect(heading).toHaveText(app.unknownDevice.title);
  await page.getByRole("link", { name: app.unknownDevice.start }).click();
  await page.getByLabel(app.firstLaunch.phone.label).fill(phone.slice(4));
  const sent = page.waitForResponse(answered("POST", "/v1/driver/registrations/code"));
  await page.getByRole("button", { name: app.firstLaunch.phone.submit }).click();
  expect((await sent).status(), "the API accepts the code request").toBe(202);
  await expect(heading).toHaveText(app.firstLaunch.code.title);

  const smsText = await smsCode(phone, "driverRegistration");
  await page
    .getByLabel(app.firstLaunch.code.label.replace("{length}", String(CODE_LENGTH)))
    .fill(smsText);
  await page.getByRole("button", { name: app.firstLaunch.code.submit }).click();
  await expect(heading).toHaveText(app.firstLaunch.pin.choose);
  await typePin(page, pin);
  await expect(heading).toHaveText(app.firstLaunch.pin.confirm);
  const enrolled = page.waitForResponse(answered("POST", "/v1/driver/registrations"));
  const signedIn = page.waitForResponse(answered("POST", "/v1/driver/sessions"));
  await typePin(page, pin);
  expect((await enrolled).status(), "the phone is enrolled").toBe(201);
  expect((await signedIn).status(), "the PIN signs in").toBe(201);
}
