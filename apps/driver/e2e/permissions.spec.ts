import { expect, test, type Page } from "@playwright/test";
import {
  GOOD_PIN,
  LOCALES,
  checkScreen,
  fill,
  goOnDuty,
  knowDevice,
  putMissions,
  signIn,
  text,
  typePin,
} from "./helpers";

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

type Answer = "granted" | "denied" | "prompt";

/**
 * Camera and notifications as the test wants them (headless Chromium has no camera and answers notifications by itself). Each
 * request is answered with `answers`. The location stays the browser's own (granted by the config).
 */
async function stubPermissions(
  page: Page,
  start: { camera: Answer; notifications: Answer },
  answers: { camera: Answer; notifications: Answer } = {
    camera: "granted",
    notifications: "granted",
  },
) {
  await page.addInitScript(
    ([initial, next]) => {
      const state = { ...initial };
      const real = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (descriptor) =>
        (descriptor.name as string) === "camera"
          ? Promise.resolve({ state: state.camera } as PermissionStatus)
          : real(descriptor);
      navigator.mediaDevices.getUserMedia = () => {
        state.camera = next.camera;
        return next.camera === "granted"
          ? Promise.resolve(new MediaStream())
          : Promise.reject(new DOMException("no", "NotAllowedError"));
      };
      const native = () => (state.notifications === "prompt" ? "default" : state.notifications);
      class FakeNotification {
        static get permission() {
          return native();
        }
        static requestPermission() {
          state.notifications = next.notifications;
          return Promise.resolve(native());
        }
      }
      Object.defineProperty(window, "Notification", {
        value: FakeNotification,
        configurable: true,
      });
    },
    [start, answers] as const,
  );
}

for (const locale of LOCALES) {
  const t = text(locale.code);
  const p = t.permissions;
  const allow = (name: string) => fill(p.allowName, { permission: name });

  test.describe(`LIV-02 permissions screens (${locale.code})`, () => {
    test("LIV-02 AL02 by its route: chips, allowing a row, Continuer goes home", async ({
      page,
    }) => {
      await stubPermissions(page, { camera: "prompt", notifications: "granted" });
      await signIn(page, locale.code);
      await page.goto(`/${locale.code}/autorisations`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(p.title);
      await expect(page.getByRole("navigation", { name: t.tabs.label })).toHaveCount(0);
      const rows = page.getByRole("listitem");
      await expect(rows.nth(0)).toContainText(p.granted.location);
      await expect(rows.nth(1)).toContainText(p.granted.notifications);
      await checkScreen(page, locale, "AL02-autorisations");

      await page.getByRole("button", { name: allow(p.names.camera) }).click();
      await expect(rows.nth(2)).toContainText(p.granted.camera);
      await expect(page.getByRole("button", { name: allow(p.names.camera) })).toHaveCount(0);

      await page.getByRole("button", { name: p.continue }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
    });

    test("LIV-02 AL02: a refused permission is told and never blocks Continuer", async ({
      page,
    }) => {
      await stubPermissions(
        page,
        { camera: "prompt", notifications: "prompt" },
        { camera: "denied", notifications: "granted" },
      );
      await signIn(page, locale.code);
      await page.goto(`/${locale.code}/autorisations`);
      await page.getByRole("button", { name: allow(p.names.notifications) }).click();
      await expect(page.getByRole("listitem").nth(1)).toContainText(p.granted.notifications);
      await page.getByRole("button", { name: allow(p.names.camera) }).click();
      await expect(page.getByRole("listitem").nth(2)).toContainText(p.blocked);
      await checkScreen(page, locale, "AL02-autorisations-refused");
      await page.getByRole("button", { name: p.continue }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
    });

    test("LIV-02 the refused-position alert on the home screen links to the permissions", async ({
      page,
      context,
    }) => {
      await context.clearPermissions();
      await signIn(page, locale.code);
      await putMissions(page, {});
      await goOnDuty(page, locale.code);
      await page.getByRole("link", { name: t.position.openPermissions }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(p.title);
    });

    test.describe("iPhone", () => {
      test.use({ userAgent: IPHONE });

      test("LIV-02 R305 IP03 comes after the first sign-in, starts the duty and does not come back", async ({
        page,
      }) => {
        await stubPermissions(page, { camera: "prompt", notifications: "granted" });
        await knowDevice(page, locale.code);
        await page.goto(`/${locale.code}/connexion`);
        await typePin(page, GOOD_PIN);
        await expect(page).toHaveURL(new RegExp(`/${locale.code}/autorisations$`));
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(p.titleIphone);
        await expect(page.getByRole("listitem").nth(0)).toContainText(p.granted.location);
        await checkScreen(page, locale, "IP03-autorisations");

        await page.getByRole("button", { name: p.startDuty }).click();
        await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.missions.header);

        await page.reload();
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.missions.header);
        await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
      });
    });
  });
}
