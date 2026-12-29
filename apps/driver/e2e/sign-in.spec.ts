import { DRIVER_PIN_LOCK_MS, DRIVER_PIN_MAX_ATTEMPTS } from "@fastgo/domain";
import { formatDate } from "@fastgo/i18n/format";
import { expect, test, type Page } from "@playwright/test";
import {
  BAD_PIN,
  DRIVER_PIN_LENGTH,
  GOOD_PIN,
  SAMI,
  fill,
  knowDevice,
  signIn,
  text,
  typePin,
} from "./helpers";

const t = text("fr");

async function openSignIn(page: Page, search = "") {
  await knowDevice(page, "fr");
  await page.goto(`/fr/connexion${search}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    fill(t.signIn.greeting, { name: SAMI.firstName }),
  );
}

const progress = (page: Page, count: number) =>
  expect(page.getByRole("status")).toHaveText(
    fill(t.signIn.progress, { count: String(count), length: String(DRIVER_PIN_LENGTH) }),
  );

test.describe("LIV-01 sign-in", () => {
  test("keypad: the count is announced, erase works, the right PIN signs in and no PIN is kept anywhere", async ({
    page,
  }) => {
    await openSignIn(page);
    await progress(page, 0);
    await page.getByRole("button", { name: GOOD_PIN[0]!, exact: true }).click();
    await page.getByRole("button", { name: GOOD_PIN[1]!, exact: true }).click();
    await progress(page, 2);
    await page.getByRole("button", { name: t.signIn.erase }).click();
    await progress(page, 1);
    await page.getByRole("button", { name: t.signIn.erase }).click();
    await page.getByRole("button", { name: t.signIn.erase }).click(); // erasing an empty PIN does nothing
    await progress(page, 0);

    await typePin(page, GOOD_PIN);
    await expect(page).toHaveURL(/\/fr\/missions$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      fill(t.home.greeting, { name: SAMI.firstName }),
    );

    // RV-18: no PIN in the URL or in storage (keys and values)
    expect(page.url()).not.toContain(GOOD_PIN);
    const storage = await page.evaluate(() =>
      JSON.stringify(Object.fromEntries(Object.entries(localStorage))),
    );
    // As a whole value (#712): the random device id can contain the same digits.
    expect(storage).not.toMatch(new RegExp(`(?<![\\w.-])${GOOD_PIN}(?![\\w.-])`));
    const session = await page.evaluate(
      () => JSON.parse(localStorage.getItem("fg.driver.session") ?? "null") as unknown,
    );
    expect(Object.keys(session as object).sort()).toEqual(["deviceId", "driverId"]);
  });

  test("keyboard: digits, Backspace, and the sign-in happens when the PIN is complete", async ({
    page,
  }) => {
    await openSignIn(page);
    await page.keyboard.press(GOOD_PIN[0]!);
    await page.keyboard.press(GOOD_PIN[1]!);
    await progress(page, 2);
    await page.keyboard.press("Backspace");
    await progress(page, 1);
    await page.keyboard.press("a"); // a letter is ignored
    await progress(page, 1);
    await page.keyboard.press("Backspace");
    for (const digit of GOOD_PIN) await page.keyboard.press(digit);
    await expect(page).toHaveURL(/\/fr\/missions$/);
  });

  test("a wrong PIN shows a message with no count and clears the boxes", async ({ page }) => {
    await openSignIn(page);
    await typePin(page, BAD_PIN);
    await expect(page.getByRole("alert")).toHaveText(t.signIn.wrong);
    // the contract gives no count of attempts left: no digit in the message
    await expect(page.getByRole("alert")).not.toContainText(/\d/);
    await progress(page, 0);
    await expect(page).toHaveURL(/\/fr\/connexion$/);
    // typing again removes the message, and the right PIN then signs in
    await page.getByRole("button", { name: GOOD_PIN[0]!, exact: true }).click();
    await expect(page.getByRole("alert")).toHaveCount(0);
    for (const digit of GOOD_PIN.slice(1)) {
      await page.getByRole("button", { name: digit, exact: true }).click();
    }
    await expect(page).toHaveURL(/\/fr\/missions$/);
  });

  test("wrong PIN until the lock (fake clock), still locked after a reload, unlocked after the lock time", async ({
    page,
  }) => {
    const start = new Date("2026-12-09T10:00:00Z");
    await page.clock.install({ time: start });
    await openSignIn(page);

    for (let n = 1; n < DRIVER_PIN_MAX_ATTEMPTS; n++) {
      await typePin(page, BAD_PIN);
      await expect(page.getByRole("alert")).toHaveText(t.signIn.wrong);
    }
    await typePin(page, BAD_PIN);
    // the lock ends one lock time after the last wrong PIN, shown in Africa/Tunis (UTC+1)
    const until = formatDate(start.getTime() + DRIVER_PIN_LOCK_MS, "fr", "time");
    const lockedMessage = page.getByRole("alert");
    await expect(lockedMessage).toContainText(until);
    await expect(lockedMessage).not.toContainText("<at>");
    for (const name of [
      "0",
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
      "9",
      t.signIn.erase,
      t.signIn.submit,
    ]) {
      await expect(page.getByRole("button", { name, exact: true })).toBeDisabled();
    }
    // the physical keyboard is locked too, even with the right PIN
    for (const digit of GOOD_PIN) await page.keyboard.press(digit);
    await expect(page).toHaveURL(/\/fr\/connexion$/);
    expect(await page.evaluate(() => localStorage.getItem("fg.driver.session"))).toBeNull();

    // the lock is kept by the (mock) server: a reload is still locked
    await page.reload();
    await expect(lockedMessage).toContainText(until);
    await expect(page.getByRole("button", { name: "1", exact: true })).toBeDisabled();

    // M2: the lock end kept by the mock is one lock time after the last wrong PIN (what a reload and the timer both read).
    // The fake clock keeps ticking after install, so the last wrong PIN is between the start and the page clock now.
    const { lockedUntilStored, pageNow } = await page.evaluate(() => {
      const table = JSON.parse(localStorage.getItem("fg.driver.mock.pinState") ?? "{}") as Record<
        string,
        { lockedUntil: number | null }
      >;
      return { lockedUntilStored: table["drv-sami"]?.lockedUntil ?? null, pageNow: Date.now() };
    });
    expect(lockedUntilStored).not.toBeNull();
    expect(lockedUntilStored).toBeGreaterThanOrEqual(start.getTime() + DRIVER_PIN_LOCK_MS);
    expect(lockedUntilStored).toBeLessThanOrEqual(pageNow + DRIVER_PIN_LOCK_MS);

    // a minute short of the end: still locked. A real macrotask is awaited after the jump, so a timer that fired early
    // has had its re-render before these checks read the screen (the exact millisecond is in the unit tests).
    await page.clock.fastForward(DRIVER_PIN_LOCK_MS - 60_000 - 1_000);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const channel = new MessageChannel();
          channel.port1.onmessage = () => resolve();
          channel.port2.postMessage(0);
        }),
    );
    await expect(lockedMessage).toContainText(until);
    await expect(page.getByRole("button", { name: "1", exact: true })).toBeDisabled();
    await page.clock.fastForward(61_000);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "1", exact: true })).toBeEnabled();

    // a clean count: one wrong PIN leaves max - 1 attempts, then the right PIN signs in
    await typePin(page, BAD_PIN);
    await expect(page.getByRole("alert")).toHaveText(t.signIn.wrong);
    await typePin(page, GOOD_PIN);
    await expect(page).toHaveURL(/\/fr\/missions$/);
  });

  test("a lock set earlier is shown on arrival, and a clock already past it opens the keypad", async ({
    page,
  }) => {
    const start = new Date("2026-12-09T10:00:00Z");
    await page.clock.install({ time: start });
    await openSignIn(page);
    for (let n = 0; n < DRIVER_PIN_MAX_ATTEMPTS; n++) await typePin(page, BAD_PIN);
    await expect(page.getByRole("button", { name: "1", exact: true })).toBeDisabled();
    await page.clock.fastForward(DRIVER_PIN_LOCK_MS + 1_000);
    await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      fill(t.signIn.greeting, { name: SAMI.firstName }),
    );
    await expect(page.getByRole("button", { name: "1", exact: true })).toBeEnabled();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });
});

test.describe("LIV-01 guard", () => {
  test("a screen without a session goes to sign-in and comes back to it after the PIN", async ({
    page,
  }) => {
    await knowDevice(page, "fr");
    await page.goto("/fr/profil");
    await expect(page).toHaveURL(`/fr/connexion?next=${encodeURIComponent("/profil")}`);
    await typePin(page, GOOD_PIN);
    await expect(page).toHaveURL(/\/fr\/profil$/);
    await expect(page.getByRole("heading", { level: 2, name: SAMI.firstName })).toBeVisible();
  });

  for (const [name, next] of [
    ["an absolute URL", "https://evil.example/x"],
    ["a protocol-relative URL", "//evil.example"],
    ["a backslash path", "/\\evil.example"],
    ["the sign-in page itself", "/connexion"],
  ] as const) {
    test(`a next that is ${name} is not followed`, async ({ page }) => {
      await openSignIn(page, `?next=${encodeURIComponent(next)}`);
      await typePin(page, GOOD_PIN);
      await expect(page).toHaveURL(/\/fr\/missions$/);
    });
  }

  test("the language chosen on the sign-in screen keeps the target", async ({ page }) => {
    await knowDevice(page, "fr");
    await page.goto("/fr/caisse");
    await expect(page).toHaveURL(`/fr/connexion?next=${encodeURIComponent("/caisse")}`);
    await page.getByRole("link", { name: t.language.title }).click();
    await page.getByRole("radio", { name: text("ar").language.options.ar }).check();
    await page.getByRole("button", { name: t.language.save }).click();
    await expect(page).toHaveURL(`/ar/connexion?next=${encodeURIComponent("/caisse")}`);
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await typePin(page, GOOD_PIN);
    await expect(page).toHaveURL(/\/ar\/caisse$/);
  });

  test("an unknown device cannot sign in and has no keypad, even with a session item written by hand", async ({
    page,
  }) => {
    await page.goto("/fr/connexion");
    await page.evaluate((id) => {
      localStorage.setItem(
        "fg.driver.session",
        JSON.stringify({ driverId: id, firstName: "Sami", deviceId: "x" }),
      );
    }, SAMI.id);
    await page.goto("/fr/profil");
    await expect(page).toHaveURL(`/fr/connexion?next=${encodeURIComponent("/profil")}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.unknownDevice.title);
  });

  test("a signed-in driver who opens the sign-in screen goes on to the app", async ({ page }) => {
    await signIn(page, "fr");
    await page.goto("/fr/connexion");
    await expect(page).toHaveURL(/\/fr\/missions$/);
  });
});
