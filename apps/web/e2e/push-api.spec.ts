import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { type BrowserContext, type Page, type Route } from "@playwright/test";
import { expect, offContract, test } from "./contract";
import { NOTIFICATIONS, apiError, uuid } from "./contract-fixtures";
import { axe, noOverflow } from "./helpers";
import { brandText } from "@fastgo/i18n/brand";

/**
 * IP02 (FE-13, #177): web push on the API adapter. The service worker is the real public/sw.js in
 * Chromium, and the message of packages/contract/push-message.example.json is delivered to it through
 * CDP. `pushManager.subscribe` cannot reach Google's push service from here, so it is stubbed by an
 * init script (with getSubscription), which also stands in for the permission prompt and the
 * installed app's display mode. Fake names only.
 */

const MESSAGE = JSON.parse(
  readFileSync(
    path.join(process.cwd(), "../../packages/contract/push-message.example.json"),
    "utf8",
  ),
) as { title: string; body: string; tag: string; url: string };

const ACCOUNT_ID = uuid(1);
const PATH = "/v1/me/push-subscriptions";
const PUBLIC_KEY = Buffer.from([4, ...Array(64).fill(7)]).toString("base64url");
const ENDPOINT = "https://push.example.test/send/e2e";
const KEYS = { p256dh: `B${"a".repeat(86)}`, auth: "b".repeat(22) };
const SHOTS = path.join(process.cwd(), "test-results", "shots", "push");

type Setup = {
  installed?: boolean;
  iphone?: boolean;
  permission?: NotificationPermission;
  /** What the prompt answers. */
  answer?: NotificationPermission;
  subscribed?: boolean;
  publicKey?: string | null;
  post?: number;
  merchant?: boolean;
  noPush?: boolean;
};

/** Runs in the page before its scripts. The stubbed subscription and its log live in localStorage. */
function browserStub(
  o: Required<Omit<Setup, "publicKey" | "post">> & { key: string; sub: object },
) {
  if (!sessionStorage.getItem("e2e.seeded")) {
    sessionStorage.setItem("e2e.seeded", "1");
    const merchant = o.merchant;
    localStorage.setItem(
      "fg.mock.session",
      JSON.stringify({
        accountId: "00000000-0000-4000-8000-000000000001",
        userId: "00000000-0000-4000-8000-000000000001",
        role: merchant ? "admin" : null,
        kind: merchant ? "merchant" : "customer",
        contract: merchant ? "validated" : null,
        phoneVerified: true,
        maskedPhone: "+216 55 ••• 456",
      }),
    );
    localStorage.setItem("e2e.permission", o.permission);
    if (o.subscribed) localStorage.setItem("e2e.subscribed", "1");
  }
  const log = (entry: string) =>
    localStorage.setItem(
      "e2e.log",
      JSON.stringify([...JSON.parse(localStorage.getItem("e2e.log") ?? "[]"), entry]),
    );
  const subscription = () => ({
    options: {},
    toJSON: () => o.sub,
    unsubscribe: async () => {
      log("unsubscribe");
      localStorage.removeItem("e2e.subscribed");
      return true;
    },
  });
  if (o.noPush) {
    delete (window as { PushManager?: unknown }).PushManager;
  } else {
    PushManager.prototype.getSubscription = async () =>
      localStorage.getItem("e2e.subscribed")
        ? (subscription() as unknown as PushSubscription)
        : null;
    PushManager.prototype.subscribe = async (options) => {
      log(`subscribe:${options?.userVisibleOnly}`);
      localStorage.setItem("e2e.subscribed", "1");
      return subscription() as unknown as PushSubscription;
    };
  }
  Object.defineProperty(Notification, "permission", {
    get: () => localStorage.getItem("e2e.permission"),
  });
  Notification.requestPermission = async () => {
    log("permission");
    localStorage.setItem("e2e.permission", o.answer);
    return o.answer;
  };
  if (o.iphone) {
    Object.defineProperty(Navigator.prototype, "standalone", { get: () => o.installed });
  } else if (o.installed) {
    const real = window.matchMedia.bind(window);
    window.matchMedia = (query) => {
      const list = real(query);
      if (query === "(display-mode: standalone)")
        Object.defineProperty(list, "matches", { value: true });
      return list;
    };
  }
}

const me = (merchant: boolean) => ({
  account_id: ACCOUNT_ID,
  user_id: ACCOUNT_ID,
  kind: merchant ? "merchant" : "customer",
  role: merchant ? "admin" : null,
  contract: merchant ? "validated" : null,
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
});

async function setup(context: BrowserContext, page: Page, options: Setup = {}) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  await page.addInitScript(browserStub, {
    installed: true,
    iphone: false,
    permission: "default" as const,
    answer: "granted" as const,
    subscribed: false,
    merchant: false,
    noPush: false,
    ...options,
    key: PUBLIC_KEY,
    sub: { endpoint: ENDPOINT, expirationTime: null, keys: KEYS },
  });
  await context.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const raw = request.postData();
    calls.push({
      method: request.method(),
      path: url.pathname,
      body: raw ? JSON.parse(raw) : null,
    });
    const json = (status: number, body?: unknown) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    switch (`${request.method()} ${url.pathname}`) {
      case "GET /v1/me":
        return json(200, me(options.merchant ?? false));
      case "GET /v1/me/balance":
        return json(200, { return_balance_millimes: 0, amount_due_millimes: 0 });
      case "GET /v1/orders":
        return json(200, { items: [], next_cursor: null });
      case `GET ${PATH}`:
        return json(200, {
          public_key: options.publicKey === undefined ? PUBLIC_KEY : options.publicKey,
        });
      case `POST ${PATH}`: {
        const status = options.post ?? 204;
        return json(status, status === 204 ? undefined : apiError(status));
      }
      case `DELETE ${PATH}`:
      case "DELETE /v1/sessions":
        return json(204);
      default:
        // The order page a click opens: its reads are not this spec's.
        return route.fulfill({
          status: 501,
          headers: offContract("fallback: this spec fakes no such route"),
        });
    }
  });
  return {
    sent: (method: string) => calls.filter((c) => c.method === method && c.path === PATH),
    calls,
  };
}

const log = (page: Page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem("e2e.log") ?? "[]") as string[]);
const main = (page: Page) => page.locator("main");
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });
const link = (page: Page, name: string) => main(page).getByRole("link", { name, exact: true });
const ON = "Les notifications sont activées sur ce téléphone.";
const SMS =
  "Sans notifications, suivez vos commandes depuis votre compte. Le destinataire reçoit toujours son lien de suivi par SMS.";
const ENABLE = "Activer les notifications";
const DISABLE = "Désactiver sur ce téléphone";
const SCREEN = "/fr/compte/notifications";

test("IP02: Activate asks, registers /sw.js, subscribes and sends the POST; turn off sends DELETE", async ({
  context,
  page,
}) => {
  const api = await setup(context, page);
  await page.goto(SCREEN);
  await expect(button(page, ENABLE)).toBeVisible();
  expect(await page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration()))).toBe(
    false,
  );
  await button(page, ENABLE).click();
  await expect(main(page).getByRole("status").filter({ hasText: ON })).toBeVisible();
  await expect(button(page, DISABLE)).toBeFocused();
  await expect(main(page).getByText(SMS)).toBeVisible();
  expect(await log(page)).toEqual(["permission", "subscribe:true"]);
  expect(api.sent("POST").map((c) => c.body)).toEqual([{ endpoint: ENDPOINT, keys: KEYS }]);
  const worker = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    return { scope: registration.scope, script: registration.active?.scriptURL };
  });
  expect(new URL(worker.scope).pathname).toBe("/");
  expect(new URL(worker.script!).pathname).toBe("/sw.js");

  await button(page, DISABLE).click();
  await expect(button(page, ENABLE)).toBeFocused();
  expect(api.sent("DELETE").map((c) => c.body)).toEqual([{ endpoint: ENDPOINT }]);
  expect((await log(page)).at(-1)).toBe("unsubscribe");
});

test("IP02: the real worker shows the contract message, and a click opens the order page", async ({
  context,
  page,
  baseURL,
}) => {
  await context.grantPermissions(["notifications"], { origin: baseURL });
  await setup(context, page);
  const cdp = await context.newCDPSession(page);
  const registrations: string[] = [];
  cdp.on("ServiceWorker.workerRegistrationUpdated", (event) => {
    for (const r of event.registrations) if (!r.isDeleted) registrations.push(r.registrationId);
  });
  await cdp.send("ServiceWorker.enable");
  await page.goto(SCREEN);
  await button(page, ENABLE).click();
  await expect(main(page).getByText(ON)).toBeVisible();
  // A page loaded after the registration is controlled, so the worker can navigate it.
  await page.goto("/fr/compte");
  await expect.poll(() => registrations.length).toBeGreaterThan(0);

  // The headless shell CI runs has no notification tray (getNotifications stays empty), so what the
  // worker asks to show is recorded in the worker. The worker, the push event and the message are real.
  const [worker] = context.serviceWorkers();
  await worker!.evaluate(() => {
    const scope = self as unknown as { registration: object; shown: unknown[] };
    scope.shown = [];
    Object.defineProperty(scope.registration, "showNotification", {
      value: async (title: string, options: object) => void scope.shown.push({ title, ...options }),
    });
  });
  await cdp.send("ServiceWorker.deliverPushMessage", {
    origin: new URL(baseURL!).origin,
    registrationId: registrations.at(-1)!,
    data: JSON.stringify(MESSAGE),
  });
  const shown = () => worker!.evaluate(() => (self as unknown as { shown: unknown[] }).shown);
  await expect.poll(shown).toEqual([
    expect.objectContaining({
      title: MESSAGE.title,
      body: MESSAGE.body,
      tag: MESSAGE.tag,
      data: { url: MESSAGE.url },
    }),
  ]);

  // CDP has no click either: the event is dispatched in the worker, with what was shown.
  const closed = await worker!.evaluate(() => {
    const scope = self as unknown as {
      shown: { data: unknown }[];
      dispatchEvent(event: Event): boolean;
    };
    let count = 0;
    const notification = { data: scope.shown[0]!.data, close: () => void (count += 1) };
    const click = Object.assign(new Event("notificationclick"), {
      notification,
      waitUntil: () => undefined,
    });
    scope.dispatchEvent(click);
    return count;
  });
  expect(closed).toBe(1);
  await expect(page).toHaveURL(new RegExp(`${MESSAGE.url}$`));
});

test("IP02: signing out unsubscribes this browser", async ({ context, page }) => {
  await setup(context, page, { subscribed: true, permission: "granted" });
  await page.goto(SCREEN);
  await button(page, ENABLE).or(button(page, DISABLE)).waitFor();
  // A registration exists once it was activated here.
  await page.evaluate(() => navigator.serviceWorker.register("/sw.js").then(() => undefined));
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.getByRole("button", { name: "Se déconnecter" }).click();
  await expect(page).toHaveURL(/\/connexion/);
  await expect.poll(() => log(page)).toContain("unsubscribe");
});

test("IP02: a refused permission says it is blocked and keeps the focus", async ({
  context,
  page,
}) => {
  const api = await setup(context, page, { answer: "denied" });
  await page.goto(SCREEN);
  await button(page, ENABLE).click();
  const blocked = main(page).getByRole("status").filter({ hasText: "sont bloquées" });
  await expect(blocked).toBeFocused();
  await expect(button(page, ENABLE)).toHaveCount(0);
  await expect(main(page).getByText(SMS)).toBeVisible();
  expect(api.sent("POST")).toEqual([]);
});

test("IP02: a refused POST unsubscribes and says the operation failed", async ({
  context,
  page,
}) => {
  await setup(context, page, { post: 503 });
  await page.goto(SCREEN);
  await button(page, ENABLE).click();
  await expect(main(page).getByRole("alert")).toHaveText("L'opération a échoué. Réessayez.");
  await expect(button(page, ENABLE)).toBeFocused();
  expect((await log(page)).at(-1)).toBe("unsubscribe");
});

test("IP02: a browser tab is told to install the app; an iPhone gets its own title", async ({
  context,
  page,
}) => {
  await setup(context, page, { installed: false, iphone: true, noPush: true });
  await page.goto(SCREEN);
  await expect(page.locator("h1")).toHaveText("Suivez vos colis sur votre iPhone");
  await expect(main(page).getByText("arrivent dans l'application Apex Delivery")).toBeVisible();
  await expect(link(page, "Voir comment l'installer")).toHaveAttribute("href", "/fr/installer");
  await expect(main(page).getByText(SMS)).toBeVisible();
  await expect(button(page, ENABLE)).toHaveCount(0);
});

for (const [name, options] of [
  ["no public key", { publicKey: null }],
  ["no PushManager", { noPush: true }],
  ["a merchant", { merchant: true }],
] as const) {
  test(`IP02: unavailable with ${name}`, async ({ context, page }) => {
    await setup(context, page, options);
    await page.goto(SCREEN);
    await expect(
      main(page).getByText("Les notifications ne sont pas disponibles sur ce téléphone."),
    ).toBeVisible();
    await expect(main(page).getByText(SMS)).toBeVisible();
    await expect(button(page, ENABLE)).toHaveCount(0);
  });
}

test("IP02 and C01: the invitation leads to the screen, and Later stops it on this phone", async ({
  context,
  page,
}) => {
  await setup(context, page);
  await page.goto("/fr/compte");
  const card = page.locator('[data-slot="pushInvite"]');
  await expect(card).toBeVisible();
  await expect(page.locator('[data-slot="installBanner"]')).toHaveCount(0);
  await card.getByRole("link", { name: "Choisir" }).click();
  await expect(page).toHaveURL(/\/compte\/notifications$/);
  await button(page, "Plus tard").click();
  await expect(page).toHaveURL(/\/fr\/compte$/);
  await page.reload();
  await expect(page.locator('[data-slot="inProgress"]')).toBeVisible();
  await expect(card).toHaveCount(0);
});

for (const [name, options] of [
  ["a browser tab", { installed: false }],
  ["a refused permission", { permission: "denied" }],
  ["notifications off on the server", { publicKey: null }],
] as const) {
  test(`IP02: no invitation on C01 with ${name}`, async ({ context, page }) => {
    await setup(context, page, options);
    await page.goto("/fr/compte");
    await expect(page.locator('[data-slot="inProgress"]')).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(page.locator('[data-slot="pushInvite"]')).toHaveCount(0);
  });
}

test("IP02: C01 posts an existing subscription again, without an invitation", async ({
  context,
  page,
}) => {
  const api = await setup(context, page, { subscribed: true, permission: "granted" });
  await page.goto("/fr/compte/profil");
  await page.evaluate(() => navigator.serviceWorker.register("/sw.js").then(() => undefined));
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.goto("/fr/compte");
  await expect.poll(() => api.sent("POST").length).toBe(1);
  await expect(page.locator('[data-slot="pushInvite"]')).toHaveCount(0);
});

const catalog = (locale: string) =>
  (
    JSON.parse(
      brandText(
        readFileSync(
          path.join(process.cwd(), `../../packages/i18n/src/messages/${locale}.json`),
          "utf8",
        ),
      ),
    ) as { push: { enable: string; on: string; profileLink: string; invite: { link: string } } }
  ).push;

for (const locale of ["fr", "ar", "en"]) {
  for (const width of [360, 1440]) {
    test.describe(`${locale} at ${width}`, () => {
      test.use({ viewport: { width, height: 800 }, deviceScaleFactor: 2 });

      test("IP02 idle and on, C01 card, C09 link: axe, no overflow, screenshots", async ({
        context,
        page,
      }) => {
        const push = catalog(locale);
        await setup(context, page);
        const check = async (name: string, shoot: boolean) => {
          await page.evaluate(() => document.fonts.ready);
          await expect(page.locator("html")).toHaveAttribute(
            "dir",
            locale === "ar" ? "rtl" : "ltr",
          );
          expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
          expect(await axe(page), "axe violations").toEqual([]);
          if (shoot) {
            mkdirSync(SHOTS, { recursive: true });
            await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
          }
        };
        const narrow = width === 360;
        const suffix = narrow ? locale : `${locale}-1440`;
        await page.goto(`/${locale}/compte/notifications`);
        await expect(button(page, push.enable)).toBeVisible();
        await check(`ip02-${suffix}`, narrow || locale === "fr");

        await page.goto(`/${locale}/compte`);
        await expect(link(page, push.invite.link)).toBeVisible();
        await check(`c01-${suffix}`, narrow);

        await page.goto(`/${locale}/compte/profil`);
        await expect(link(page, push.profileLink)).toBeVisible();
        await check(`c09-${suffix}`, narrow);

        await page.goto(`/${locale}/compte/notifications`);
        await button(page, push.enable).click();
        await expect(main(page).getByText(push.on)).toBeVisible();
        await check(`ip02-on-${suffix}`, narrow);
      });
    });
  }
}
