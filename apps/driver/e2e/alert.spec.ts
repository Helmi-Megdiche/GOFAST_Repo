import { expect, test, type Page } from "@playwright/test";
import { POLL_MS } from "../src/lib/poll";
import {
  LOCALES,
  beeps,
  checkScreen,
  fill,
  goOnDuty,
  missionRows,
  offerName,
  putMissions,
  samiRows,
  sendOffer,
  signIn,
  stubAudio,
  text,
} from "./helpers";

const START = new Date("2026-12-09T10:00:00Z");
const REASON = "Trop loin pour moi";

/**
 * Negative waits ("nothing happens") run on the fake clock of the context: `runFor` fires the app's polling and sound timers
 * deterministically, instead of sleeping and hoping a poll came. The context clock also moves the tab that sends the offers.
 */
const useClock = (page: Page) => page.context().clock.install({ time: START });
const afterAPoll = (page: Page) => page.clock.runFor(POLL_MS + 100);

for (const locale of LOCALES) {
  const t = text(locale.code);
  const dialog = (page: Page) => page.getByRole("alertdialog");

  test.describe(`LIV-03 AL05 new-mission alert (${locale.code})`, () => {
    test("an offer opens the alert with its content; axe, lang, dir, no horizontal scroll", async ({
      page,
    }) => {
      await stubAudio(page, "blocked");
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);
      await expect(dialog(page)).toHaveCount(0);
      await sendOffer(page, locale.code);

      const alert = dialog(page);
      await expect(alert).toBeVisible();
      await expect(alert).toHaveAccessibleName(t.alert.title);
      await expect(alert.getByRole("timer")).toBeVisible();
      await expect(alert).toContainText(offerName(locale.code, "express"));
      await expect(alert).toContainText("Boutique Yasmine");
      await expect(alert).toContainText("Avenue Habib Bourguiba");
      // AL05 shows no recipient name: the server sends it only once the mission is accepted
      await expect(alert).not.toContainText("Amel B.");
      await expect(alert).toContainText(/48[.,]500[\s\u00a0]TND/);
      await expect(alert).toContainText(t.proof.codeOrAgentPhoneWithSignatureAndPhoto);
      await expect(
        alert.locator('bdi[dir="ltr"]').filter({ hasText: /^FG-[A-Z0-9]{4}-[A-Z0-9]{4}$/ }),
      ).toHaveCount(1);
      await expect(alert.getByRole("button", { name: t.alert.accept })).toBeFocused();
      await expect(alert.getByRole("button", { name: t.alert.refuse })).toBeVisible();
      // no Gain row, no distance
      await expect(alert).not.toContainText(/\d\s*km\b|\bgain\b/i);
      // the browser blocks audio: the alert still shows, and a visible line says the sound is off
      await expect(alert.getByText(t.alert.soundOff)).toBeVisible();
      await checkScreen(page, locale, "al05");
    });

    test("Accepter, even with a double click: the mission goes to the list, the alert closes", async ({
      page,
    }) => {
      await useClock(page);
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);
      await sendOffer(page, locale.code);
      const alert = dialog(page);
      await expect(alert).toBeVisible();
      await alert.getByRole("button", { name: t.alert.accept }).dblclick();
      await expect(alert).toHaveCount(0);
      const main = page.getByRole("main");
      await expect(
        main.getByRole("heading", { level: 2, name: fill(t.missions.nextTitle, { count: "3" }) }),
      ).toBeVisible();
      // the new mission is the last of the list
      await expect(main.getByRole("listitem").last()).toContainText("Boutique Yasmine");
      expect(await samiRows(page, "accepted")).toHaveLength(4);
      // the alert does not come back
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await afterAPoll(page);
      await expect(alert).toHaveCount(0);
    });

    test("Refuser: a reason is required; without one nothing is sent, with one the mission is refused and gone", async ({
      page,
    }) => {
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);
      await sendOffer(page, locale.code);
      const alert = dialog(page);
      await alert.getByRole("button", { name: t.alert.refuse }).click();

      await expect(alert).toHaveAccessibleName(t.alert.refuseTitle);
      const field = alert.getByRole("textbox", { name: new RegExp(t.alert.reasonLabel) });
      await expect(field).toBeFocused();
      await expect(
        alert.getByText(fill(t.alert.reasonCount, { count: "0", max: "200" })),
      ).toBeVisible();

      // empty, then only spaces, then too short: blocked with the error, no event
      const error = fill(t.alert.reasonError, { min: "3", max: "200" });
      for (const bad of ["", "   ", "ab"]) {
        await field.fill(bad);
        await alert.getByRole("button", { name: t.alert.send }).click();
        await expect(alert.getByText(error)).toBeVisible();
        await expect(field).toHaveAttribute("aria-invalid", "true");
        expect((await missionRows(page)).filter((m) => m.status === "proposed")).toHaveLength(1);
      }
      await checkScreen(page, locale, "al05-refuse");

      await field.fill(`  ${REASON}  `);
      await expect(
        alert.getByText(
          fill(t.alert.reasonCount, { count: String(REASON.length + 4), max: "200" }),
        ),
      ).toBeVisible();
      await alert.getByRole("button", { name: t.alert.send }).click();
      await expect(alert).toHaveCount(0);

      const rows = await missionRows(page);
      expect(rows.filter((m) => m.status === "refused")).toHaveLength(1);
      expect(rows.filter((m) => m.status === "proposed")).toHaveLength(0);
      expect(rows.find((m) => m.status === "refused")).toMatchObject({ refusalReason: REASON });
      // gone: not in the list (still the three of AL04)
      await expect(
        page
          .getByRole("main")
          .getByRole("heading", { level: 2, name: fill(t.missions.nextTitle, { count: "2" }) }),
      ).toBeVisible();
    });

    test("Retour from the reason step goes back to the offer", async ({ page }) => {
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);
      await sendOffer(page, locale.code);
      const alert = dialog(page);
      await alert.getByRole("button", { name: t.alert.refuse }).click();
      await alert.getByRole("button", { name: t.alert.back }).click();
      await expect(alert).toHaveAccessibleName(t.alert.title);
      await expect(alert.getByRole("button", { name: t.alert.accept })).toBeFocused();
    });

    test("the countdown runs to the server's expires_at; at 0 the alert says expired, the mission is expired, OK closes it", async ({
      page,
    }) => {
      await page.clock.install({ time: START });
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);
      await sendOffer(page, locale.code);
      const alert = dialog(page);
      await expect(alert).toBeVisible();

      const [offer] = (await missionRows(page)).filter(
        (m) => m.status === "proposed",
      ) as unknown as { expiresAt: string }[];
      const expiresAt = Date.parse(offer?.expiresAt ?? "");
      await page.clock.pauseAt(new Date(expiresAt - 102_000));
      await page.clock.runFor(250);
      await expect(alert.getByRole("timer")).toHaveText("1:42");
      await expect(alert.getByRole("timer")).toHaveAccessibleName(
        fill(t.alert.timeLeft, { time: "1:42" }),
      );
      await page.clock.runFor(60_000);
      await expect(alert.getByRole("timer")).toHaveText("0:42");

      await page.clock.runFor(42_000);
      await expect(alert).toHaveAccessibleName(t.alert.expiredTitle);
      await expect(alert.getByText(t.alert.expiredBody)).toBeVisible();
      await expect(alert.getByRole("timer")).toHaveCount(0);
      await expect
        .poll(
          async () =>
            (await missionRows(page)).map((m) => m.status).filter((s) => s === "expired").length,
        )
        .toBe(1);
      // axe needs real timers: let the clock run again (the expired view does not depend on it)
      await page.clock.resume();
      await checkScreen(page, locale, "al05-expired");

      await alert.getByRole("button", { name: t.alert.ok }).click();
      await expect(alert).toHaveCount(0);
      await page.clock.runFor(10_000);
      await expect(alert).toHaveCount(0);
    });

    test("Accepter clicked after the expiry (screen still shows the offer): the port refuses, the alert says expired, nothing is accepted", async ({
      page,
    }) => {
      await page.clock.install({ time: START });
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);
      await sendOffer(page, locale.code);
      const alert = dialog(page);
      await expect(alert).toBeVisible();
      const [offer] = (await missionRows(page)).filter(
        (m) => m.status === "proposed",
      ) as unknown as { expiresAt: string }[];
      const expiresAt = Date.parse(offer?.expiresAt ?? "");

      await page.clock.pauseAt(new Date(expiresAt - 1000));
      await page.clock.runFor(250);
      await expect(alert.getByRole("timer")).toHaveText("0:01");
      // The phone's timer has not fired, but the server's time has moved past expires_at.
      await page.clock.setFixedTime(new Date(expiresAt + 5000));
      await alert.getByRole("button", { name: t.alert.accept }).click();
      await expect(alert).toHaveAccessibleName(t.alert.expiredTitle);
      // Nothing was accepted.
      expect(await samiRows(page, "accepted")).toHaveLength(3);
      await expect.poll(async () => (await samiRows(page, "expired")).length).toBe(1);
    });

    test("an offer with no delay (expires_at null) shows no countdown and no expiry, and is answered as usual", async ({
      page,
    }) => {
      await useClock(page);
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);
      await sendOffer(page, locale.code, "noDelay");
      const alert = dialog(page);
      await expect(alert).toBeVisible();
      await expect(alert.getByRole("timer")).toHaveCount(0);
      expect((await missionRows(page)).find((m) => m.status === "proposed")?.expiresAt).toBeNull();
      // a long time later (fake clock) it is still there, still not expired
      // (every tick of the first minute, past any delay an offer has, then one jump: 10 minutes of ticks took 17 s, CI8)
      await page.clock.runFor(60_000);
      await page.clock.fastForward(9 * 60_000);
      await expect(alert).toBeVisible();
      await expect(alert).toHaveAccessibleName(t.alert.title);
      await expect(alert.getByRole("timer")).toHaveCount(0);
      await checkScreen(page, locale, "al05-nodelay");
      await alert.getByRole("button", { name: t.alert.accept }).click();
      await expect(alert).toHaveCount(0);
      expect(await samiRows(page, "accepted")).toHaveLength(4);
    });

    test("off duty: no alert and the dev button refuses to create an offer", async ({ page }) => {
      await useClock(page);
      await signIn(page, locale.code);
      const before = (await missionRows(page)).length;
      const message = await sendOffer(page, locale.code);
      expect(message).toBe(t.dev.offerOffDuty);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await afterAPoll(page);
      await expect(dialog(page)).toHaveCount(0);
      expect((await missionRows(page)).length).toBe(before);
    });

    test("going off duty while an alert is open closes it without accepting (RV-33)", async ({
      page,
    }) => {
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);
      await sendOffer(page, locale.code);
      const alert = dialog(page);
      await expect(alert).toBeVisible();

      // Another tab (or the server) turns the duty off: the storage event brings it to this tab.
      const other = await page.context().newPage();
      await other.goto(`/${locale.code}/dev`);
      await other.evaluate(() => {
        const table = JSON.parse(localStorage.getItem("fg.driver.mock.duty") ?? "{}") as Record<
          string,
          unknown
        >;
        for (const id of Object.keys(table)) table[id] = { onDuty: false, since: null };
        localStorage.setItem("fg.driver.mock.duty", JSON.stringify(table));
      });
      await other.close();

      await expect(alert).toHaveCount(0);
      await expect(page.getByRole("heading", { level: 2 })).toHaveText(t.home.offTitle);
      const rows = await missionRows(page);
      expect(rows.filter((m) => m.status === "proposed")).toHaveLength(1);
      expect(await samiRows(page, "accepted")).toHaveLength(3);
    });

    test("two offers at once: one alert at a time, the oldest first (by offered_at, not by id)", async ({
      page,
    }) => {
      await useClock(page);
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);
      // Written through the test helper with explicit times. Ids sort the other way round: the offer order is offered_at.
      const [first] = await missionRows(page);
      const at = await page.evaluate(() => Date.now());
      const offered = (id: string, trackingCode: string, ago: number) => [
        id,
        {
          ...first,
          id,
          trackingCode,
          status: "proposed",
          offeredAt: new Date(at - ago).toISOString(),
          expiresAt: new Date(at - ago + 120_000).toISOString(),
        },
      ];
      await putMissions(
        page,
        Object.fromEntries([
          offered("a-newer", "FG-NEW1-BBBB", 10_000),
          offered("z-older", "FG-OLD1-AAAA", 20_000),
        ]),
      );
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const alert = dialog(page);
      const code = alert.locator("bdi").filter({ hasText: /^FG-/ });
      await expect(alert).toHaveCount(1);
      await expect(code).toHaveText("FG-OLD1-AAAA");

      await alert.getByRole("button", { name: t.alert.accept }).click();
      // the second offer opens its own alert
      await expect(code).toHaveText("FG-NEW1-BBBB");
      await expect(alert).toHaveCount(1);
      await alert.getByRole("button", { name: t.alert.accept }).click();
      await expect(alert).toHaveCount(0);
    });

    test("an alert closed by going off duty comes back when the driver is on duty again before it expires (S1)", async ({
      page,
    }) => {
      await useClock(page);
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);
      await sendOffer(page, locale.code);
      const alert = dialog(page);
      await expect(alert).toBeVisible();
      const code = (await alert.locator("bdi").filter({ hasText: /^FG-/ }).innerText()).trim();

      const setDuty = async (onDuty: boolean) => {
        // Another tab (or the server) changes the duty: the storage event brings it to this tab.
        const other = await page.context().newPage();
        await other.goto(`/${locale.code}/dev`);
        await other.evaluate((on) => {
          const table = JSON.parse(localStorage.getItem("fg.driver.mock.duty") ?? "{}") as Record<
            string,
            unknown
          >;
          for (const id of Object.keys(table)) table[id] = { onDuty: on, since: null };
          localStorage.setItem("fg.driver.mock.duty", JSON.stringify(table));
        }, onDuty);
        await other.close();
      };
      await setDuty(false);
      await expect(alert).toHaveCount(0);
      await setDuty(true);
      await expect(alert).toBeVisible();
      await expect(alert.locator("bdi").filter({ hasText: /^FG-/ })).toHaveText(code);
      // nothing was answered on the way
      expect(await samiRows(page, "proposed")).toHaveLength(1);
      expect(await samiRows(page, "accepted")).toHaveLength(3);
    });
  });

  test.describe(`LIV-03 alert sound (${locale.code})`, () => {
    test("a tone repeats while the alert is open and stops on accept", async ({ page }) => {
      await useClock(page);
      await stubAudio(page, "running");
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);
      expect(await beeps(page)).toBe(0);
      await sendOffer(page, locale.code);
      await expect(dialog(page)).toBeVisible();
      await expect.poll(() => beeps(page)).toBeGreaterThanOrEqual(1);
      // no line about a muted sound when audio plays
      await expect(dialog(page).getByText(t.alert.soundOff)).toHaveCount(0);
      await expect.poll(() => beeps(page), { timeout: 5000 }).toBeGreaterThanOrEqual(2);

      await dialog(page).getByRole("button", { name: t.alert.accept }).click();
      await expect(dialog(page)).toHaveCount(0);
      const atClose = await beeps(page);
      await afterAPoll(page);
      expect(await beeps(page)).toBe(atClose);
    });

    test("the tone stops when the reason step opens, and starts again on Retour", async ({
      page,
    }) => {
      await useClock(page);
      await stubAudio(page, "running");
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);
      await sendOffer(page, locale.code);
      await expect.poll(() => beeps(page)).toBeGreaterThanOrEqual(1);
      await dialog(page).getByRole("button", { name: t.alert.refuse }).click();
      const atRefuse = await beeps(page);
      await afterAPoll(page);
      expect(await beeps(page)).toBe(atRefuse);
      await dialog(page).getByRole("button", { name: t.alert.back }).click();
      await expect.poll(() => beeps(page)).toBeGreaterThan(atRefuse);
    });

    test("blocked audio: the button Activer le son unlocks it for the session and the tone then plays", async ({
      page,
    }) => {
      await stubAudio(page, "blocked");
      await signIn(page, locale.code);
      // AL03 (off duty) has the button too
      const enable = page.getByRole("button", { name: t.sound.enable });
      await expect(enable).toBeVisible();
      await goOnDuty(page, locale.code);
      await expect(enable).toBeVisible();

      // The tap on the button creates the context and asks it to resume; the fake browser lets it run once the test allows it.
      await enable.click();
      await page.evaluate(() => (window as unknown as { __allowAudio: () => void }).__allowAudio());
      await expect(enable).toHaveCount(0);
      expect(await beeps(page)).toBe(0);
      await sendOffer(page, locale.code);
      await expect(dialog(page)).toBeVisible();
      await expect.poll(() => beeps(page)).toBeGreaterThanOrEqual(1);
      await expect(dialog(page).getByText(t.alert.soundOff)).toHaveCount(0);
    });

    test("no AudioContext and no vibrate in the browser: the alert still shows, with the line, and nothing throws", async ({
      page,
    }) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.addInitScript(() => {
        const w = window as unknown as Record<string, unknown>;
        w.AudioContext = undefined;
        w.webkitAudioContext = undefined;
        Object.defineProperty(navigator, "vibrate", { value: undefined, configurable: true });
      });
      await signIn(page, locale.code);
      await goOnDuty(page, locale.code);
      // nothing to unlock: no button
      await expect(page.getByRole("button", { name: t.sound.enable })).toHaveCount(0);
      await sendOffer(page, locale.code);
      await expect(dialog(page)).toBeVisible();
      await expect(dialog(page).getByText(t.alert.soundOff)).toBeVisible();
      await dialog(page).getByRole("button", { name: t.alert.accept }).click();
      await expect(dialog(page)).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  });
}
