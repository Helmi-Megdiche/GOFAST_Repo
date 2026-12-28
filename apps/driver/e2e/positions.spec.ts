import { expect, test, type Page } from "@playwright/test";
import { LOCALES, SAMI, checkScreen, goOnDuty, putMissions, signIn, text } from "./helpers";

const TUNIS = { latitude: 36.8065, longitude: 10.1815, accuracy: 15 };

/** The mock table keeps counts and event ids only, never coordinates. */
const table = (page: Page) =>
  page.evaluate(
    (id) =>
      (
        JSON.parse(localStorage.getItem("fg.driver.mock.positions") ?? "{}") as Record<
          string,
          { recorded: number; ignored: number; received: string[] }
        >
      )[id] ?? null,
    SAMI.id,
  );

for (const locale of LOCALES) {
  const t = text(locale.code);

  test.describe(`LIV-02 R305 positions (${locale.code})`, () => {
    test("T13 LIV-02 on duty the points reach the mock table, with no coordinates stored; off duty none", async ({
      page,
      context,
    }) => {
      await context.grantPermissions(["geolocation"]);
      await context.setGeolocation(TUNIS);
      // Counts the watches opened and closed, so "stopped reading" is observed, not assumed.
      await page.addInitScript(() => {
        const w = window as unknown as { __watch: { open: Set<number> } };
        w.__watch = { open: new Set() };
        const geo = navigator.geolocation;
        const watch = geo.watchPosition.bind(geo);
        const clear = geo.clearWatch.bind(geo);
        geo.watchPosition = (...args) => {
          const id = watch(...args);
          w.__watch.open.add(id);
          return id;
        };
        geo.clearWatch = (id) => {
          w.__watch.open.delete(id);
          clear(id);
        };
      });
      const openWatches = () =>
        page.evaluate(
          () => (window as unknown as { __watch: { open: Set<number> } }).__watch.open.size,
        );
      await signIn(page, locale.code);
      await putMissions(page, {});
      await goOnDuty(page, locale.code);
      await expect.poll(openWatches).toBe(1);
      await expect.poll(async () => (await table(page))?.recorded ?? 0).toBeGreaterThanOrEqual(1);
      // The times are blanked first: their seconds can read "36.80" too.
      const stored = await page.evaluate(() => localStorage.getItem("fg.driver.mock.positions"));
      expect(stored?.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "")).not.toContain("36.80");
      await checkScreen(page, locale, "positions-sharing");

      // Off duty: the reading stops, nothing more is recorded.
      await page.getByRole("button", { name: t.home.goOff }).click();
      await expect(page.getByRole("button", { name: t.home.goOn })).toBeVisible();
      const before = (await table(page))?.recorded ?? 0;
      await context.setGeolocation({ ...TUNIS, latitude: 36.81 });
      await page.waitForTimeout(500);
      expect((await table(page))?.recorded ?? 0).toBe(before);
      expect(await openWatches()).toBe(0);

      // The counter of the phone test (dev screen) shows what arrived, and can start again.
      await page.goto(`/${locale.code}/dev`);
      await expect(page.getByTestId("positionsCount")).toHaveText(String(before));
      await page.getByRole("button", { name: t.dev.positionsReset }).click();
      await expect(page.getByTestId("positionsCount")).toHaveText("0");
    });

    test("T13 LIV-02 a refused permission shows the alert and sends nothing", async ({
      page,
      context,
    }) => {
      await context.clearPermissions();
      await signIn(page, locale.code);
      await putMissions(page, {});
      await goOnDuty(page, locale.code);
      await expect(page.getByRole("alert").filter({ hasText: t.position.denied })).toBeVisible();
      expect(await table(page)).toBeNull();
      await checkScreen(page, locale, "positions-denied");
    });

    test("T13 R305 iPhone: back after 5 minutes off screen shows IP05; Reprendre le service clears it", async ({
      page,
      context,
    }) => {
      await context.grantPermissions(["geolocation"]);
      await context.setGeolocation(TUNIS);
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
        // This phone has been through IP03 (permissions.spec covers the first time).
        localStorage.setItem("fg.driver.permissionsSeen", "1");
      });
      await page.clock.install();
      await signIn(page, locale.code);
      await putMissions(page, {});
      await goOnDuty(page, locale.code);
      await expect(page.getByText(t.position.iphoneSharing)).toBeVisible();
      const visibility = (state: "hidden" | "visible") =>
        page.evaluate((s) => {
          Object.defineProperty(document, "visibilityState", { value: s, configurable: true });
          document.dispatchEvent(new Event("visibilitychange"));
        }, state);
      await visibility("hidden");
      await page.clock.fastForward(6 * 60_000);
      await visibility("visible");
      await expect(page.getByText(t.position.lostTitle)).toBeVisible();
      await expect(page.getByText(t.position.lostTitle).locator("..")).toContainText("6");
      // The page scrolls under the sticky tab bar on a short phone: the duty button must be reachable, as a driver would scroll to it.
      await page.getByRole("button", { name: t.home.goOff }).scrollIntoViewIfNeeded();
      await checkScreen(page, locale, "positions-lost");
      await page.getByRole("button", { name: t.position.resume }).click();
      await expect(page.getByText(t.position.lostTitle)).toHaveCount(0);
    });
  });
}
