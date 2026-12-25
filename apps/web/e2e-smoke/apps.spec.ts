import { existsSync } from "node:fs";
import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { CODE_LENGTH, DRIVER_PIN_LENGTH } from "@fastgo/domain";
import fr from "@fastgo/i18n/messages/fr.json";
import { ADMIN_STATE, driverPhone, ensureAuthDir, seedStaff, smsCode, staffCode } from "./stack";

/**
 * The back office and the driver app against the real stack, each on its own host of Caddy. Nothing is faked. Runs
 * after smoke.spec.ts, on one worker (playwright.smoke.config.ts). SMK-18 signs the seeded admin in and saves that
 * session; SMK-19 uses it to create a driver the way Logistics does, then does the driver's first launch. Each test has
 * its own browser contexts: localhost:18443 and localhost:18444 would share cookies in one, ports do not count.
 */

const BACKOFFICE_URL = new URL(process.env.SMOKE_BACKOFFICE_URL ?? "https://localhost:18444")
  .origin;
const DRIVER_URL = new URL(process.env.SMOKE_DRIVER_URL ?? "https://driver.localhost:18443").origin;

const office = fr.backoffice;
const app = fr.driverApp;

/** Fake driver. Not a first name of the app's fixtures, which the screens must never show. */
const DRIVER = { name: "Karim Smoke", firstName: "Karim", pin: "7314" };
const FIXTURE_NAMES = /\b(Sami|Amine|Walid)\b/;

const answered =
  (method: string, pathname: string) =>
  (response: { url(): string; request(): { method(): string } }): boolean =>
    response.request().method() === method && new URL(response.url()).pathname === pathname;

/** Every 403 of the context: a block of the WAF (On in this run) or a refused origin. Read at the end of a test. */
function refusals(context: BrowserContext): string[] {
  const seen: string[] = [];
  context.on("response", (response) => {
    if (response.status() === 403)
      seen.push(`${response.request().method()} ${new URL(response.url()).pathname}`);
  });
  return seen;
}

/** Console messages about the Content-Security-Policy of the page. */
function cspErrors(page: Page): string[] {
  const seen: string[] = [];
  page.on("console", (message) => {
    if (/content[ -]security[ -]policy/i.test(message.text())) seen.push(message.text());
  });
  return seen;
}

/** A call from the page itself: same origin, its cookie and its Origin header, as the app sends it. */
function call(page: Page, method: string, url: string, body?: unknown) {
  return page.evaluate(
    async ([method, url, body]) => {
      const response = await fetch(url!, {
        method,
        ...(body ? { headers: { "content-type": "application/json" }, body } : {}),
      });
      return {
        status: response.status,
        json: (await response.json().catch(() => null)) as unknown,
      };
    },
    [method, url, body === undefined ? "" : JSON.stringify(body)] as const,
  );
}

/** React must be attached before a server-rendered control is used (RV-10): it adds a props key to the element. */
async function reactAttached(control: Locator) {
  await expect
    .poll(() =>
      control.evaluate((el) => Object.keys(el).some((key) => key.startsWith("__reactProps"))),
    )
    .toBe(true);
}

// ── SMK-18 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test("SMK-18 T60: the seeded admin signs in on the back office's own host and reads the dashboard from the API", async ({
  page,
}) => {
  const staff = await seedStaff();
  const forbidden = refusals(page.context());
  const csp = cspErrors(page);
  // The live channel: the address of each socket, once the server has said `ready` on it.
  const live: string[] = [];
  page.on("websocket", (socket) => {
    socket.on("framereceived", ({ payload }) => {
      if (String(payload).includes('"ready"')) live.push(socket.url());
    });
  });

  const signIn = await page.goto(`${BACKOFFICE_URL}/fr/connexion`);
  // Without the header the list of policy errors below would be empty whatever the page loads.
  expect(signIn?.headers()["content-security-policy"], "the page has its policy").toContain(
    "script-src",
  );
  await expect(
    page.getByRole("heading", { level: 1, name: office.signIn.title }),
    "the back office answers on its host",
  ).toBeVisible();
  const identifier = page.getByLabel(office.signIn.identifier);
  const password = page.getByLabel(office.signIn.password, { exact: true });
  const code = page.getByLabel(office.signIn.code);
  const submit = page.getByRole("button", { name: office.signIn.submit, exact: true });
  await reactAttached(identifier);
  await identifier.fill(staff.admin.email);
  await password.fill(staff.password);

  // A wrong code first, derived from the real one so it is never right by chance. One try of the 5 allowed; the right
  // one that follows clears the count.
  const wrong = String((Number(await staffCode(staff.totpSecret)) + 500_000) % 1e6);
  await code.fill(wrong.padStart(6, "0"));
  const refused = page.waitForResponse(answered("POST", "/v1/staff/sessions"));
  await submit.click();
  expect((await refused).status(), "a wrong code is refused").toBe(401);
  await expect(page.getByText(office.signIn.errors.invalid)).toBeVisible();

  await expect(code).toHaveValue("");
  await code.fill(await staffCode(staff.totpSecret));
  const signedIn = page.waitForResponse(answered("POST", "/v1/staff/sessions"));
  const read = page.waitForResponse(answered("GET", "/v1/dashboard"));
  await submit.click();
  expect(
    (await signedIn).status(),
    "password and code open the session (a code works once: a second run within 30 s is refused)",
  ).toBe(201);
  ensureAuthDir();
  await page.context().storageState({ path: ADMIN_STATE });

  await expect(page).toHaveURL(`${BACKOFFICE_URL}/fr/tableau-de-bord`);
  expect((await read).status(), "GET /v1/dashboard").toBe(200);
  await expect(
    page.getByRole("heading", { level: 1, name: office.nav.items.tableauDeBord }),
  ).toBeVisible();
  // "Mis à jour à {time}" is drawn only from an answer of the API.
  await expect(page.getByText(office.dashboard.updated.split("<time>")[0]!.trim())).toBeVisible();

  const me = await call(page, "GET", "/v1/me");
  expect(me.status, "the cookie works for a GET through this host").toBe(200);
  expect(me.json).toMatchObject({ kind: "staff", role: "admin", account_id: staff.admin.id });

  const address = `${BACKOFFICE_URL.replace(/^http/, "ws")}/v1/live`;
  await expect.poll(() => live, { message: "the live channel says ready" }).toContain(address);
  expect(csp, "Content-Security-Policy errors").toEqual([]);
  expect(forbidden, "403 answers").toEqual([]);
});

// ── SMK-19 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test.describe("the driver app", () => {
  // A phone's width. The browser stays a desktop one, so no permissions screen (Android app and iPhone only).
  test.use({ viewport: { width: 390, height: 844 } });

  const heading = (page: Page) => page.getByRole("heading", { level: 1 });
  const greeting = (message: string) => message.replace("{name}", DRIVER.firstName);

  async function typePin(page: Page) {
    expect(DRIVER.pin).toHaveLength(DRIVER_PIN_LENGTH);
    for (const digit of DRIVER.pin)
      await page.getByRole("button", { name: digit, exact: true }).click();
  }

  /** The signed-in home of a driver off duty: its duty state is read from the API. */
  async function atHome(page: Page) {
    await expect(page).toHaveURL(`${DRIVER_URL}/fr/missions`);
    await expect(heading(page)).toHaveText(greeting(app.home.greeting));
    await expect(page.getByRole("heading", { name: app.home.offTitle })).toBeVisible();
    await expect(page.locator("body")).not.toContainText(FIXTURE_NAMES);
  }

  test("SMK-19 LIV-01: a driver staff created does the first launch on the driver host, then signs in with the PIN", async ({
    browser,
    page,
  }) => {
    test.skip(!existsSync(ADMIN_STATE), "SMK-18 saved no admin session: its sign-in failed");
    // Staff calls, an SMS code read through docker, and two sign-ins.
    test.setTimeout(150_000);
    const phone = driverPhone();
    const forbidden = refusals(page.context());

    // BO-11: the account, then the opening of the phone's registration (the admin has both, DR19).
    const staff = await browser.newContext({
      ignoreHTTPSErrors: true,
      locale: "fr-FR",
      storageState: ADMIN_STATE,
    });
    try {
      const back = await staff.newPage();
      await back.goto(`${BACKOFFICE_URL}/fr/tableau-de-bord`);
      const made = await call(back, "POST", "/v1/drivers", { name: DRIVER.name, phone });
      expect(made.status, `createDriver: ${JSON.stringify(made.json)}`).toBe(201);
      const id = (made.json as { driver_id: string }).driver_id;
      const open = await call(back, "POST", `/v1/drivers/${id}/phone-registration`, { phone });
      expect(open.status, `phone registration: ${JSON.stringify(open.json)}`).toBe(200);
    } finally {
      await staff.close();
    }

    // A phone nobody knows: "/" leads to the unknown-device screen and its first launch.
    await page.goto(DRIVER_URL);
    await expect(heading(page)).toHaveText(app.unknownDevice.title);
    await page.getByRole("link", { name: app.unknownDevice.start }).click();
    await page.getByLabel(app.firstLaunch.phone.label).fill(phone.slice(4));
    const sent = page.waitForResponse(answered("POST", "/v1/driver/registrations/code"));
    await page.getByRole("button", { name: app.firstLaunch.phone.submit }).click();
    expect((await sent).status(), "the API accepts the code request").toBe(202);
    await expect(heading(page)).toHaveText(app.firstLaunch.code.title);

    const smsText = await smsCode(phone, "driverRegistration");
    await page
      .getByLabel(app.firstLaunch.code.label.replace("{length}", String(CODE_LENGTH)))
      .fill(smsText);
    await page.getByRole("button", { name: app.firstLaunch.code.submit }).click();
    await expect(heading(page)).toHaveText(app.firstLaunch.pin.choose);
    await typePin(page);
    await expect(heading(page)).toHaveText(app.firstLaunch.pin.confirm);
    const enrolled = page.waitForResponse(answered("POST", "/v1/driver/registrations"));
    const signedIn = page.waitForResponse(answered("POST", "/v1/driver/sessions"));
    await typePin(page);
    expect((await enrolled).status(), "the phone is enrolled").toBe(201);
    expect((await signedIn).status(), "the PIN signs in").toBe(201);
    await atHome(page);
    expect((await call(page, "GET", "/v1/driver/session")).status, "the cookie works").toBe(200);

    // Opened again: the app asks the API who is signed in.
    const restored = page.waitForResponse(answered("GET", "/v1/driver/session"));
    await page.reload();
    expect((await restored).status(), "the session is still there").toBe(200);
    await atHome(page);

    // The cash of a new driver: the API's empty state, not the fixture's open session.
    const tabs = page.getByRole("navigation", { name: app.tabs.label });
    const cash = page.waitForResponse(answered("GET", "/v1/cash-sessions"));
    await tabs.getByRole("link", { name: app.tabs.cash }).click();
    expect((await cash).status(), "GET /v1/cash-sessions").toBe(200);
    await expect(page.getByRole("heading", { name: app.cash.emptyTitle })).toBeVisible();
    await expect(page.getByTestId("cash-total")).toHaveCount(0);

    // AL01: signed out, then the PIN alone.
    await tabs.getByRole("link", { name: app.tabs.profile }).click();
    await expect(heading(page)).toHaveText(DRIVER.firstName);
    const signedOut = page.waitForResponse(answered("DELETE", "/v1/sessions"));
    await page.getByRole("button", { name: app.profile.signOut }).click();
    expect((await signedOut).status(), "the API ends the session").toBe(204);
    await expect(heading(page)).toHaveText(greeting(app.signIn.greeting));
    await expect(page.locator("body")).not.toContainText(FIXTURE_NAMES);
    const again = page.waitForResponse(answered("POST", "/v1/driver/sessions"));
    await typePin(page);
    expect((await again).status(), "the PIN alone signs in").toBe(201);
    // The app goes back to the screen the driver signed out from, so the home is opened by its tab.
    await tabs.getByRole("link", { name: app.tabs.missions }).click();
    await atHome(page);

    expect(forbidden, "403 answers").toEqual([]);
  });
});
