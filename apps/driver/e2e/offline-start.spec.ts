import { readdirSync } from "node:fs";
import path from "node:path";
import { expect, test as base, type BrowserContext, type Page } from "@playwright/test";
import {
  FIRST,
  MANAGER_PHONE,
  NEW_BUILD_META,
  SECOND,
  createFakeStack,
  type FakeDriver,
  type FakeStack,
} from "./fake-stack";
import { LOCALES, checkScreen, shot, text, typePin } from "./helpers";

// ZC2 (LIV-01, LIV-10, R407): the web app installed on the iPhone opens without network. The API-mode build on a fake server.

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const test = base.extend<{ stack: FakeStack }>({
  // eslint-disable-next-line no-empty-pattern -- a Playwright fixture takes its dependencies as a pattern, here none.
  stack: async ({}, provide) => {
    const stack = await createFakeStack();
    await provide(stack);
    await stack.stop().catch(() => {});
    expect(stack.problems).toEqual([]);
  },
});

/** A home-screen app: iOS sets `navigator.standalone`. */
async function installed(context: BrowserContext, locale: "fr" | "ar" = "fr") {
  await context.addInitScript((chosen) => {
    // The language the driver chose: a home-screen app starts at "/".
    localStorage.setItem("fg.driver.locale", chosen);
    Object.defineProperty(Navigator.prototype, "standalone", {
      get: () => true,
      configurable: true,
    });
    localStorage.setItem("fg.driver.permissionsSeen", "1");
  }, locale);
}
test.use({ userAgent: IPHONE });

const controlled = (page: Page) =>
  page.waitForFunction(() => navigator.serviceWorker.controller !== null);

/** The kept list, as text: "" when there is no database or no row. */
const keptCopy = (page: Page) =>
  page.evaluate(async () => {
    const made = (await indexedDB.databases()).some((d) => d.name === "fg.driver.offline");
    if (!made) return "";
    return new Promise<string>((resolve, reject) => {
      const request = indexedDB.open("fg.driver.offline");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const names = [...db.objectStoreNames];
        if (names.length === 0) return resolve("");
        const all = db.transaction(names[0]!).objectStore(names[0]!).getAll();
        all.onsuccess = () => {
          db.close();
          resolve(all.result.length === 0 ? "" : JSON.stringify(all.result));
        };
      };
    });
  });

async function signInOn(page: Page, url: string, driver: FakeDriver, locale: "fr" | "ar" = "fr") {
  await page.goto(`${url}/${locale}/connexion`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await typePin(page, driver.pin);
  await expect(page).toHaveURL(new RegExp(`/${locale}/missions$`));
  await expect(page.getByText(driver.shop)).toBeVisible();
}

async function cut(stack: FakeStack, context: BrowserContext) {
  await stack.stop();
  await context.setOffline(true);
}

async function restore(stack: FakeStack, context: BrowserContext) {
  await stack.start();
  await context.setOffline(false);
}

/** The app closed (every page of it) and opened again from the home screen. */
async function reopen(page: Page, context: BrowserContext, url: string) {
  const next = await context.newPage();
  await page.close();
  await next.goto(`${url}/`);
  return next;
}

const arrivals = (stack: FakeStack) =>
  stack.writes.filter((w) => (w.body as { type?: string } | undefined)?.type === "arrived");

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
  test(`T21 LIV-01 LIV-10 R407: installed, closed, reopened without network: the missions are there, an arrival is kept, then sent when the network is back (${locale.code})`, async ({
    page,
    context,
    stack,
  }) => {
    const t = text(locale.code);
    await installed(context, locale.code);
    await signInOn(page, stack.url, FIRST, locale.code);
    await controlled(page);
    await expect.poll(() => keptCopy(page)).toContain(FIRST.trackingCode);

    await cut(stack, context);
    const again = await reopen(page, context, stack.url);
    await expect(again.getByText(FIRST.shop)).toBeVisible();
    await checkScreen(again, locale, "zc2-reopened-offline");

    await again.getByRole("link", { name: new RegExp(FIRST.shop) }).click();
    await again.getByRole("button", { name: t.pickup.arrive }).click();
    const notice = again.getByText(t.offline.arrivalKept);
    await expect(notice).toBeVisible();
    expect(arrivals(stack)).toHaveLength(0);
    await checkScreen(again, locale, "zc2-arrival-kept");

    await restore(stack, context);
    await expect.poll(() => arrivals(stack).length).toBe(1);
    await expect(notice).toHaveCount(0);
    expect(arrivals(stack)).toHaveLength(1);
  });
}

test("LIV-01 AL20: the PIN changes on the server, and the app reopened without network still calls the manager and shows the help", async ({
  page,
  context,
  stack,
}) => {
  const t = text("fr");
  await installed(context);
  await signInOn(page, stack.url, FIRST);
  await controlled(page);
  await expect.poll(() => keptCopy(page)).toContain(FIRST.trackingCode);
  await page.getByRole("link", { name: t.tabs.profile }).click();
  await page.getByRole("link", { name: t.profile.changePin }).click();
  for (const [title, pin] of [
    [t.changePin.current, FIRST.pin],
    [t.changePin.next, "9753"],
    [t.changePin.confirm, "9753"],
  ] as const) {
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
    await typePin(page, pin);
  }
  await expect(page.getByRole("status").filter({ hasText: t.profile.pinChanged })).toBeVisible();
  expect(stack.writes.filter((w) => w.path === "/v1/driver/pin")).toEqual([
    { method: "PUT", path: "/v1/driver/pin", body: { current_pin: FIRST.pin, new_pin: "9753" } },
  ]);
  // As a whole value (#712): the copy holds a time in milliseconds, which can contain the same digits.
  expect(await keptCopy(page)).not.toMatch(/(?<![\w.-])9753(?![\w.-])/);

  await cut(stack, context);
  const again = await reopen(page, context, stack.url);
  await expect(again.getByText(FIRST.shop)).toBeVisible();
  await again.getByRole("link", { name: t.tabs.profile }).click();
  await expect(again.getByRole("link", { name: t.profile.callManager })).toHaveAttribute(
    "href",
    `tel:${MANAGER_PHONE}`,
  );
  await again.getByRole("link", { name: t.profile.help }).click();
  await expect(again.getByRole("heading", { level: 1 })).toHaveText(t.help.title);
  await expect(again.locator(`a[href="tel:${MANAGER_PHONE}"]`)).toBeVisible();
});

test("LIV-01 ZC2 R402: nothing under /v1 is in a cache, and every cached address is a file of the build", async ({
  page,
  context,
  stack,
}) => {
  await installed(context);
  await signInOn(page, stack.url, FIRST);
  await controlled(page);
  const cached = await page.evaluate(async () => {
    const found: string[] = [];
    for (const name of await caches.keys())
      for (const request of await (await caches.open(name)).keys())
        found.push(new URL(request.url).pathname);
    return found;
  });
  const dist = path.resolve(import.meta.dirname, "../dist-e2e-api");
  const built = new Set(
    readdirSync(dist, { recursive: true, encoding: "utf8" }).map(
      (name) => `/${name.split(path.sep).join("/")}`,
    ),
  );
  built.add("/");
  expect(cached.length).toBeGreaterThan(3);
  expect(cached).toContain("/");
  expect(cached.filter((p) => p === "/v1" || p.startsWith("/v1/"))).toEqual([]);
  expect(cached.filter((p) => !built.has(p))).toEqual([]);
});

/** Reopened without network: the message of AL01, and nothing of a driver. */
async function expectNothingKept(page: Page, stack: FakeStack, context: BrowserContext) {
  await expect.poll(() => keptCopy(page)).toBe("");
  await cut(stack, context);
  const again = await reopen(page, context, stack.url);
  await expect(again.getByText(text("fr").signIn.offline)).toBeVisible();
  await expect(again.getByText(FIRST.shop)).toHaveCount(0);
  await expect(again.getByText(FIRST.firstName)).toHaveCount(0);
  expect(await keptCopy(again)).toBe("");
}

test("LIV-01 LIV-10 ZC2: after a sign-out, the app reopened without network has no mission and no name", async ({
  page,
  context,
  stack,
}) => {
  const t = text("fr");
  await installed(context);
  await signInOn(page, stack.url, FIRST);
  await controlled(page);
  await expect.poll(() => keptCopy(page)).toContain(FIRST.trackingCode);
  await page.getByRole("link", { name: t.tabs.profile }).click();
  await page.getByRole("button", { name: t.profile.signOut }).click();
  await expect(page).toHaveURL(/\/fr\/connexion/);
  await expectNothingKept(page, stack, context);
});

test("LIV-01 ZC2: after a 401, the app reopened without network has no mission and no name", async ({
  page,
  context,
  stack,
}) => {
  await installed(context);
  await signInOn(page, stack.url, FIRST);
  await controlled(page);
  await expect.poll(() => keptCopy(page)).toContain(FIRST.trackingCode);
  stack.endSessions();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page).toHaveURL(/\/fr\/connexion/);
  await expectNothingKept(page, stack, context);
});

test("LIV-01 ZC2: another driver on the same phone: reopened without network, only theirs", async ({
  page,
  context,
  stack,
}) => {
  const t = text("fr");
  await installed(context);
  await signInOn(page, stack.url, FIRST);
  await controlled(page);
  await page.getByRole("link", { name: t.tabs.profile }).click();
  await page.getByRole("button", { name: t.profile.signOut }).click();
  await expect(page).toHaveURL(/\/fr\/connexion/);
  await typePin(page, SECOND.pin);
  await expect(page.getByText(SECOND.shop)).toBeVisible();
  await expect.poll(() => keptCopy(page)).toContain(SECOND.trackingCode);
  expect(await keptCopy(page)).not.toContain(FIRST.trackingCode);

  await cut(stack, context);
  const again = await reopen(page, context, stack.url);
  await expect(again.getByText(SECOND.shop)).toBeVisible();
  await expect(again.getByText(FIRST.shop)).toHaveCount(0);
});

/** The answer of a worker, or null: a question sent to a worker while it stops may never be answered. */
const ask = <T>(answer: Promise<T>): Promise<T | null> => {
  let timer: NodeJS.Timeout;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), 500);
  });
  return Promise.race([answer.catch(() => null), late]).finally(() => clearTimeout(timer));
};

/** True when no worker of the app waits or installs any more: the browser lets the new one in once every page is closed. */
const tookOver = async (context: BrowserContext) => {
  const states = await Promise.all(
    context.serviceWorkers().map((worker) =>
      ask(
        worker.evaluate(() => {
          const { registration } = self as unknown as { registration: ServiceWorkerRegistration };
          return !registration.waiting && !registration.installing;
        }),
      ),
    ),
  );
  // Without the old worker, which is gone.
  const alive = states.filter((state) => state !== null);
  return alive.length > 0 && alive.every(Boolean);
};

/**
 * Waits for `done` once a new worker was let in. A browser replaces the old worker when it is idle and stopped; with the test tools
 * attached Chromium may keep it running for minutes, so it is stopped here. A new worker that was not let in still waits after that.
 */
async function onceIdle(page: Page, context: BrowserContext, done: () => Promise<boolean>) {
  const cdp = await context.newCDPSession(page);
  const versions = new Map<string, string>();
  cdp.on("ServiceWorker.workerVersionUpdated", (event) => {
    for (const version of event.versions) versions.set(version.versionId, version.status);
  });
  // Only the worker about to be replaced: stopping the new one would cut the files of the page it just reloaded.
  const old = () =>
    [...versions.values()].includes("installed")
      ? [...versions].filter(([, status]) => status === "activated").map(([id]) => id)
      : [];
  await cdp.send("ServiceWorker.enable");
  await expect
    .poll(async () => {
      if (await done()) return true;
      for (const versionId of old())
        await cdp.send("ServiceWorker.stopWorker", { versionId }).catch(() => {});
      return false;
    })
    .toBe(true);
  await cdp.detach().catch(() => {});
}
const onNewBuild = (page: Page) => async () =>
  (await page
    .locator(NEW_BUILD_META)
    .count()
    // The page is reloading.
    .catch(() => 0)) === 1;

/** The windows of the app, as its workers count them. */
const windows = async (context: BrowserContext) => {
  const counts = await Promise.all(
    context.serviceWorkers().map((worker) =>
      worker.evaluate(async () => {
        const { clients } = self as unknown as {
          clients: { matchAll(options: object): Promise<unknown[]> };
        };
        return (await clients.matchAll({ type: "window", includeUncontrolled: true })).length;
      }),
    ),
  );
  return Math.max(...counts);
};

/** True once a new worker waits. */
const waiting = (page: Page) =>
  page.evaluate(async () => Boolean((await navigator.serviceWorker.getRegistration())?.waiting));

test("LIV-10 ZC2: a new version waits while a driver is on the missions, and is there at the next launch", async ({
  page,
  context,
  stack,
}) => {
  await installed(context);
  await signInOn(page, stack.url, FIRST);
  await controlled(page);
  await page.evaluate(() => Object.assign(window, { sameDocument: true }));
  stack.deploy();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => waiting(page)).toBe(true);
  await expect(page.getByText(FIRST.shop)).toBeVisible();
  expect(await page.evaluate(() => "sameDocument" in window)).toBe(true);
  await expect(page.locator(NEW_BUILD_META)).toHaveCount(0);

  // The app closed, then opened again. Opened while the worker is still changing, Chromium may keep the old one for minutes.
  const again = await context.newPage();
  await page.close();
  await onceIdle(again, context, () => tookOver(context));
  await again.goto(`${stack.url}/`);
  await expect(again.locator(NEW_BUILD_META)).toHaveCount(1);
  await expect(again.getByText(FIRST.shop)).toBeVisible();
});

test("LIV-10 ZC2: a new version that waits at launch is applied at once", async ({
  page,
  context,
  stack,
}) => {
  await installed(context);
  await signInOn(page, stack.url, FIRST);
  await controlled(page);
  stack.deploy();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => waiting(page)).toBe(true);
  await page.reload();
  await onceIdle(page, context, onNewBuild(page));
  await expect(page.locator(NEW_BUILD_META)).toHaveCount(1);
  await expect(page.getByText(FIRST.shop)).toBeVisible();
});

test("LIV-10 ZC2: a new version waits while a second window is open", async ({
  page,
  context,
  stack,
}) => {
  await installed(context);
  await page.goto(`${stack.url}/fr/connexion`);
  await controlled(page);
  const second = await context.newPage();
  await second.goto(`${stack.url}/fr/connexion`);
  await expect(second.getByRole("button", { name: "1", exact: true })).toBeVisible();
  stack.deploy();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => waiting(page)).toBe(true);
  // Answered by the worker that waits after the messages it already had.
  expect(await windows(context)).toBe(2);
  expect(await waiting(page)).toBe(true);
  await expect(page.locator(NEW_BUILD_META)).toHaveCount(0);
});

test("LIV-10 ZC2: on the PIN screen with no digit typed, a new version applies by itself", async ({
  page,
  context,
  stack,
}) => {
  await installed(context);
  await page.goto(`${stack.url}/fr/connexion`);
  await expect(page.getByRole("button", { name: "1", exact: true })).toBeVisible();
  await controlled(page);
  stack.deploy();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await onceIdle(page, context, onNewBuild(page));
  await expect(page.locator(NEW_BUILD_META)).toHaveCount(1);
});

test("LIV-01 ZC2: in a browser, not installed, the app opens without network, says so and keeps no mission", async ({
  page,
  context,
  stack,
}) => {
  // An iPhone's Safari: past the permissions screen, like a driver who pressed its button.
  await context.addInitScript(() => localStorage.setItem("fg.driver.permissionsSeen", "1"));
  await signInOn(page, stack.url, FIRST);
  await controlled(page);
  expect(await keptCopy(page)).toBe("");
  await cut(stack, context);
  const again = await reopen(page, context, stack.url);
  await expect(again.getByText(text("fr").signIn.offline)).toBeVisible();
  await expect(again.getByText(FIRST.shop)).toHaveCount(0);
  await shot(again, `zc2-browser-offline-fr-${again.viewportSize()?.width}`);
});
