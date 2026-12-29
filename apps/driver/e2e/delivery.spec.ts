import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { offlineFingerprint } from "@fastgo/domain";
import { formatDate } from "@fastgo/i18n/format";
import {
  DELIVERY_ITERATIONS,
  DELIVERY_PARCEL_A,
  DELIVERY_PARCEL_B,
  DELIVERY_SALT,
  DELIVERY_SECRETS,
  FIXTURE_DELIVERY_COD,
  FIXTURE_MISSIONS,
} from "../src/lib/data/fixtures/missions";
import { base64urlToBytes } from "../src/lib/delivery-proof";
import {
  LOCALES,
  checkScreen,
  fill,
  goOnDuty,
  missionRows,
  photoCount,
  putMissions,
  queued,
  setOffline,
  signIn,
  text,
  type LocaleCase,
} from "./helpers";

const PHOTO = path.join(import.meta.dirname, "fixtures", "photo.png");
const MIS2 = FIXTURE_MISSIONS.find((m) => m.id === "mis-2");
if (!MIS2) throw new Error("fixture missing");
const BARCODE_A = "FG-3H9D-8WLN-1";
const BARCODE_B = "FG-3H9D-8WLN-2";
const codeOf = (parcelId: string) => DELIVERY_SECRETS[parcelId]?.code ?? "";

/** A 4-digit code whose offline fingerprint is not the parcel's (so the phone refuses it offline). */
async function wrongCode(parcelId: string) {
  const salt = base64urlToBytes(DELIVERY_SALT) as Uint8Array;
  for (let n = 1111; n < 9999; n += 1111) {
    const code = String(n);
    if (
      (await offlineFingerprint(code, salt, parcelId, DELIVERY_ITERATIONS)) !==
      DELIVERY_SECRETS[parcelId]?.fingerprint
    )
      return code;
  }
  throw new Error("no wrong code");
}

const arrivedRow = (row: object = MIS2) => ({ ...row, status: "arrived" });
const status = async (page: Page, id: string) =>
  (await missionRows(page)).find((m) => m.id === id)?.status;
/** A signature drawn with the mouse. */
async function sign(page: Page, label: string) {
  const pad = page.getByLabel(label);
  await pad.scrollIntoViewIfNeeded();
  const box = (await pad.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 30);
  await page.mouse.down();
  await page.mouse.move(box.x + 80, box.y + 70, { steps: 5 });
  await page.mouse.up();
}

async function typeCode(page: Page, code: string) {
  for (const digit of code) await page.getByRole("button", { name: digit, exact: true }).click();
}

async function open(page: Page, locale: LocaleCase, rows: Record<string, object>, url: string) {
  await signIn(page, locale.code);
  await putMissions(page, rows);
  await goOnDuty(page, locale.code);
  await page.goto(`/${locale.code}${url}`);
}

for (const locale of LOCALES) {
  const t = text(locale.code);
  const hand = (page: Page, barcode: string) =>
    // The next parcel is the action at the bottom, the others are their own line.
    page.getByRole("link", { name: barcode });
  const codeUrl = (parcelId: string, id = "mis-2") => `/missions/${id}/remise/${parcelId}`;

  test.describe(`LIV-06 LIV-07 delivery with proof (${locale.code})`, () => {
    // On duty the app watches the position, and Chromium's emulated phone then answers no other reading: each code sent waited its
    // whole 3 s for one, 5 wrong codes 17 s (CI8). A phone that refuses the location sends the same proof, without the wait.
    // The test that needs a position grants it.
    test.beforeEach(({ context }) => context.clearPermissions());

    test("T15 no hand-over without a proof: Continuer needs 4 digits, a wrong code shows the attempts left, the agent after the limit", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, "/missions/mis-2");
      await hand(page, BARCODE_A).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.code.title);
      const next = page.getByRole("button", { name: t.code.submit });
      await expect(next).toBeDisabled();
      await typeCode(page, "482");
      await expect(next).toBeDisabled();
      await typeCode(page, "9");
      await expect(next).toBeEnabled();
      await next.click();
      await expect(page.getByRole("alert")).toContainText("4");
      // Nothing was handed over.
      expect(await status(page, "mis-2")).toBe("arrived");
      // The limit (provisional: 5): four more wrong codes, then the agent and no more entry.
      for (let i = 0; i < 8; i += 1) {
        if (await page.getByText(t.code.locked).isVisible()) break;
        await typeCode(page, "9999");
        await page.getByRole("button", { name: t.code.submit }).click();
        await expect(page.getByRole("alert")).toBeVisible();
      }
      await expect(page.getByRole("alert")).toHaveText(t.code.locked);
      await expect(page.getByLabel(t.code.inputLabel)).toBeDisabled();
      await page.goto(`/${locale.code}/missions/mis-2`);
      await expect(hand(page, BARCODE_A)).toBeVisible();
    });

    test("DR1 DR2 LIV-07 at rest, the action of the step is on the screen, and the code keys are all above it", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, "/missions/mis-2");
      await expect(hand(page, BARCODE_A)).toBeInViewport({ ratio: 1 });
      // The way back is in the bar, where the screen's title is.
      await expect(
        page.locator("header").getByRole("link", { name: t.pickup.back }),
      ).toBeInViewport({ ratio: 1 });
      await hand(page, BARCODE_A).click();
      const action = page.getByRole("button", { name: t.code.submit });
      await expect(action).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      const foot = (await page.locator("[data-step-foot]").boundingBox())!;
      const zero = page.getByRole("button", { name: "0", exact: true });
      const last = (await zero.boundingBox())!;
      expect(last.y + last.height).toBeLessThanOrEqual(foot.y);
      // The same on a phone 640 px high, also with the message of a wrong code.
      await page.setViewportSize({ ...page.viewportSize()!, height: 640 });
      await typeCode(page, "9999");
      await action.click();
      await expect(page.getByRole("alert")).toBeVisible();
      const short = (await page.locator("[data-step-foot]").boundingBox())!;
      const key = (await zero.boundingBox())!;
      expect(key.y + key.height).toBeLessThanOrEqual(short.y);
      // A real keyboard writes in the boxes too.
      const field = page.getByLabel(t.code.inputLabel);
      await field.pressSequentially("48a29");
      await expect(field).toHaveValue("4829");
      await expect(action).toBeEnabled();
    });

    test("DR2 a mission opened from the end of a scrolled list starts at its top", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, "/missions");
      const link = page.locator('a[href$="/missions/mis-2"]').first();
      await expect(link).toBeVisible();
      await page.addStyleTag({ content: "#main { padding-block: 600px }" });
      await page.evaluate(() => window.scrollTo(0, 400));
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(400);
      await link.click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.delivery.title);
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    });

    test("T15 the right code hands the parcel over; the last one ends the mission on AL13", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, codeUrl(DELIVERY_PARCEL_A));
      await typeCode(page, codeOf(DELIVERY_PARCEL_A));
      await page.getByRole("button", { name: t.code.submit }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2$`));
      await expect(page.getByText(t.delivery.handedOver, { exact: true })).toBeVisible();
      expect(await status(page, "mis-2")).toBe("arrived");
      await hand(page, BARCODE_B).click();
      await typeCode(page, codeOf(DELIVERY_PARCEL_B));
      await page.getByRole("button", { name: t.code.submit }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2/termine$`));
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.deliveryDone.title);
      await expect(page.getByText("FG-3H9D-8WLN").first()).toBeVisible();
      expect(await status(page, "mis-2")).toBe("finished");
      await checkScreen(page, locale, "al13");
      await page.getByRole("link", { name: t.deliveryDone.next }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
    });

    test("SUI-03 LIV-04 the delivery stop shows the landmark the recipient corrected and the position they shared, with a route to it", async ({
      page,
    }) => {
      const shared = MIS2.delivery.recipientPosition;
      if (shared === null) throw new Error("fixture has no shared position");
      await open(page, locale, { "mis-2": MIS2 }, "/missions/mis-2");
      const stop = page.getByRole("region", { name: t.delivery.stop });
      await expect(
        stop.getByText(
          fill(t.delivery.instructionLine, { note: `\u2068${MIS2.delivery.note}\u2069` }),
        ),
      ).toBeVisible();
      await expect(stop.locator("#recipient-position")).toHaveText(
        t.delivery.sharedPosition.replace(
          "<time></time>",
          formatDate(shared.sharedAt, locale.code, "time"),
        ),
      );
      const at = `${shared.latitude.toFixed(6)},${shared.longitude.toFixed(6)}`;
      const route = stop.getByRole("group", { name: t.delivery.sharedRoute });
      await route.getByRole("button", { name: t.missions.navigate }).click();
      await expect(route.getByRole("link", { name: t.delivery.sharedRouteGoogle })).toHaveAttribute(
        "href",
        `https://www.google.com/maps/dir/?api=1&destination=${at}`,
      );
      await expect(route.getByRole("link", { name: t.delivery.sharedRouteWaze })).toHaveAttribute(
        "href",
        `https://waze.com/ul?ll=${at}&navigate=yes`,
      );
      // The address pin keeps its own route (R403 compares the proof with it, not with the shared point).
      await expect(stop.getByRole("group", { name: t.missions.route, exact: true })).toBeVisible();
      await checkScreen(page, locale, "al09-shared");
    });

    test("T16 offline: the right code passes pending, the mission is not finished until the server answers (retry button)", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, codeUrl(DELIVERY_PARCEL_A));
      await setOffline(page, true);
      await typeCode(page, codeOf(DELIVERY_PARCEL_A));
      await page.getByRole("button", { name: t.code.submit }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2$`));
      await expect(page.getByRole("button", { name: t.delivery.pendingRetry })).toBeVisible();
      await expect(
        page.getByRole("listitem").getByText(t.delivery.pendingCheck, { exact: true }),
      ).toBeVisible();
      // The driver may go on with the next parcel.
      await expect(hand(page, BARCODE_B)).toBeVisible();
      expect(await status(page, "mis-2")).toBe("arrived");
      // Still offline: the retry keeps it pending.
      await page.getByRole("button", { name: t.delivery.pendingRetry }).click();
      await expect(page.getByRole("button", { name: t.delivery.pendingRetry })).toBeVisible();
      await setOffline(page, false);
      await page.getByRole("button", { name: t.delivery.pendingRetry }).click();
      await expect(page.getByRole("button", { name: t.delivery.pendingRetry })).toHaveCount(0);
      await expect(page.getByText(t.delivery.handedOver, { exact: true })).toBeVisible();
    });

    test("T16 the typed code and the offline check never reach localStorage or sessionStorage, pending or settled", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, codeUrl(DELIVERY_PARCEL_A));
      await setOffline(page, true);
      await typeCode(page, codeOf(DELIVERY_PARCEL_A));
      await page.getByRole("button", { name: t.code.submit }).click();
      await expect(page.getByRole("button", { name: t.delivery.pendingRetry })).toBeVisible();
      // Needles that cannot match by chance (uuids, ids and timestamps are in storage): the salt of the fixture, the key names of the
      // offline check (as a key, or as `"name":` inside a JSON value; `offlineCheck` only as a key or an object), and the code only as a quoted JSON value or a whole stored value.
      const code = codeOf(DELIVERY_PARCEL_A);
      const needles = {
        salt: DELIVERY_SALT,
        names: ["fingerprint", "offline_check", "salt"],
        code,
      };
      expect(code).toMatch(/^\d{4}$/);
      // LIV-10 ruling: a queued proof keeps the code in its queue row until it is sent. That row is the only place; it never holds the salt or
      // the offline check, and once the proof is sent the code is nowhere.
      const leaks = (queueMayHoldCode = false) =>
        page.evaluate(
          ([n, queueOk]) => {
            const found: string[] = [];
            for (const store of [localStorage, sessionStorage])
              for (let i = 0; i < store.length; i += 1) {
                const key = store.key(i) ?? "";
                const value = store.getItem(key) ?? "";
                for (const part of [key, value]) {
                  if (part.includes(n.salt)) found.push(`salt in ${key}`);
                  for (const name of n.names)
                    if (part === name || part.includes(`"${name}"`))
                      found.push(`${name} in ${key}`);
                  // The mock server's own rows hold `"offlineCheck":null`: only a filled object is a leak.
                  if (part === "offlineCheck" || /"offlineCheck"\s*:\s*\{/.test(part))
                    found.push(`offlineCheck in ${key}`);
                  if (
                    (part === n.code || part.includes(`"${n.code}"`)) &&
                    !(queueOk && key.startsWith("fg.driver.queue.") && part === value)
                  )
                    found.push(`code in ${key}`);
                }
              }
            return found;
          },
          [needles, queueMayHoldCode] as const,
        );
      expect(await leaks(true)).toEqual([]);
      // The row of the queue holds the code and nothing else the check needs.
      expect(
        await page.evaluate(() =>
          Object.entries(localStorage)
            .filter(([k]) => k.startsWith("fg.driver.queue."))
            .map(([, v]) => v)
            .join(""),
        ),
      ).toContain(code);
      await setOffline(page, false);
      await page.getByRole("button", { name: t.delivery.pendingRetry }).click();
      await expect(page.getByRole("button", { name: t.delivery.pendingRetry })).toHaveCount(0);
      // The button is only renamed while sending: the parcel handed over is what says the proof has left the row.
      await expect(page.getByText(t.delivery.handedOver, { exact: true })).toBeVisible();
      expect(await leaks()).toEqual([]);
    });

    test("T16 LIV-10 an offline proof survives an app reload and is sent when the network is back", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, codeUrl(DELIVERY_PARCEL_A));
      await setOffline(page, true);
      await typeCode(page, codeOf(DELIVERY_PARCEL_A));
      await page.getByRole("button", { name: t.code.submit }).click();
      await expect(page.getByRole("button", { name: t.delivery.pendingRetry })).toBeVisible();
      await page.reload();
      // Still waiting after the reload (the start-up send got no network), and the next parcel can still be handed over.
      await expect(page.getByRole("button", { name: t.delivery.pendingRetry })).toBeVisible();
      await expect(
        page.getByRole("listitem").getByText(t.delivery.pendingCheck, { exact: true }),
      ).toBeVisible();
      expect(await status(page, "mis-2")).toBe("arrived");
      // The network is back: the 'online' event sends the stored proof, the same one (the server replays by its event id).
      await setOffline(page, false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(page.getByRole("button", { name: t.delivery.pendingRetry })).toHaveCount(0);
      await expect(page.getByText(t.delivery.handedOver, { exact: true })).toBeVisible();
      // The queue is empty and the code is gone from the storage.
      expect(
        await page.evaluate(() =>
          Object.entries(localStorage)
            .filter(([k]) => k.startsWith("fg.driver.queue."))
            .map(([, v]) => JSON.parse(v).items.length),
        ),
      ).toEqual([0]);
    });

    test("T16 offline: the last parcel pending, then the network is back ('online' event): sent by itself, mission ends", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, codeUrl(DELIVERY_PARCEL_A));
      await typeCode(page, codeOf(DELIVERY_PARCEL_A));
      await page.getByRole("button", { name: t.code.submit }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2$`));
      await setOffline(page, true);
      await hand(page, BARCODE_B).click();
      await typeCode(page, codeOf(DELIVERY_PARCEL_B));
      await page.getByRole("button", { name: t.code.submit }).click();
      await expect(page.getByRole("button", { name: t.delivery.pendingRetry })).toBeVisible();
      expect(await status(page, "mis-2")).toBe("arrived");
      await setOffline(page, false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2/termine$`));
      expect(await status(page, "mis-2")).toBe("finished");
    });

    test("T16 LIV-10 the phone cannot store what waits: the driver is told on AL13, the list and AL15 until a write works again", async ({
      page,
    }) => {
      const warning = page.getByRole("status").filter({ hasText: t.offline.unsaved });
      const mission = { "mis-2": arrivedRow({ ...MIS2, cashMillimes: 48_500 }) };
      await open(page, locale, mission, codeUrl(DELIVERY_PARCEL_A));
      await setOffline(page, true);
      // No room: every write of the driver's queue row fails from here on.
      await page.evaluate(() => {
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key: string, value: string) {
          if (key.startsWith("fg.driver.queue."))
            throw new DOMException("full", "QuotaExceededError");
          write.call(this, key, value);
        };
        (window as unknown as { freeRoom(): void }).freeRoom = () => {
          Storage.prototype.setItem = write;
        };
      });
      await typeCode(page, codeOf(DELIVERY_PARCEL_A));
      await page.getByRole("button", { name: t.code.submit }).click();
      await expect(warning).toBeVisible();
      await hand(page, BARCODE_B).click();
      await typeCode(page, codeOf(DELIVERY_PARCEL_B));
      await page.getByRole("button", { name: t.code.submit }).click();
      await page.getByRole("button", { name: t.cashEntry.asExpected }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2/termine$`));
      await expect(warning).toBeVisible();
      await checkScreen(page, locale, "al13-unsaved");
      await page.getByRole("link", { name: t.deliveryDone.next }).click();
      await expect(warning).toBeVisible();
      // By its address: "Voir" is also in the name of the link to the phone's permissions, shown while the location is refused.
      await page.locator(`a[href$="/${locale.code}/en-attente"]`).click();
      await expect(warning).toBeVisible();
      await page.evaluate(() => (window as unknown as { freeRoom(): void }).freeRoom());
      // Still no network: the retry writes the row again, so nothing is in memory only any more.
      await page.getByRole("button", { name: t.offline.retry }).click();
      await expect(warning).toHaveCount(0);
      await expect(page.getByRole("listitem")).toHaveCount(3);
    });

    test("T16 offline: a wrong code is refused and counted, nothing is handed over", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, codeUrl(DELIVERY_PARCEL_A));
      await setOffline(page, true);
      await typeCode(page, await wrongCode(DELIVERY_PARCEL_A));
      await page.getByRole("button", { name: t.code.submit }).click();
      await expect(page.getByRole("alert")).toContainText("4");
      await expect(page).toHaveURL(new RegExp(`/remise/${DELIVERY_PARCEL_A}$`));
      expect(await status(page, "mis-2")).toBe("arrived");
    });

    test("LIV-06 'Pas de code' at the photo level: photo with the position hands the parcel over", async ({
      page,
      context,
    }) => {
      await context.grantPermissions(["geolocation"]);
      await context.setGeolocation({ latitude: 36.8065, longitude: 10.1815, accuracy: 20 });
      // The test browser answers the screen's one reading only when the position changes, and a move while it asks can leave
      // every later reading "position unavailable" (seen 1 run in 5 under load). The phone here answers that one reading at once.
      await page.addInitScript(() => {
        navigator.geolocation.getCurrentPosition = (ok) =>
          ok({
            coords: { latitude: 36.8066, longitude: 10.1816, accuracy: 20 },
            timestamp: Date.now(),
          } as GeolocationPosition);
      });
      await open(page, locale, { "mis-2": arrivedRow() }, codeUrl(DELIVERY_PARCEL_A));
      await page.getByRole("link", { name: t.code.noCode }).click();
      await expect(page.getByText(t.deliveryProof.positionOk)).toBeVisible();
      await expect(page.getByLabel(t.deliveryProof.sigLabel)).toHaveCount(0);
      await page.locator("#delivery-photo").setInputFiles(PHOTO);
      await page.getByRole("button", { name: t.deliveryProof.send }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2$`));
      await expect(page.getByText(t.delivery.handedOver, { exact: true })).toBeVisible();
    });

    test("LIV-06 'Pas de code' with no position: signature and photo, the signature is required", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, codeUrl(DELIVERY_PARCEL_A));
      await page.getByRole("link", { name: t.code.noCode }).click();
      const pad = page.getByLabel(t.deliveryProof.sigLabel);
      await expect(pad).toBeVisible();
      await expect(page.getByText(t.deliveryProof.positionNone)).toBeVisible();
      await checkScreen(page, locale, "al11");
      await page.locator("#delivery-photo").setInputFiles(PHOTO);
      await page.getByRole("button", { name: t.deliveryProof.send }).click();
      await expect(page.getByRole("alert")).toHaveText(t.deliveryProof.sigMissing);
      const box = (await pad.boundingBox())!;
      await page.mouse.move(box.x + 20, box.y + 30);
      await page.mouse.down();
      await page.mouse.move(box.x + 80, box.y + 70, { steps: 5 });
      await page.mouse.up();
      await page.getByRole("button", { name: t.deliveryProof.send }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2$`));
      await expect(page.getByText(t.delivery.handedOver, { exact: true })).toBeVisible();
    });

    const COD_PARCEL = FIXTURE_DELIVERY_COD.items[0]?.parcelId ?? "";
    const hold = (page: Page, on: boolean) =>
      page.evaluate((value) => {
        if (value) localStorage.setItem("fg.driver.mock.agentHold", "1");
        else localStorage.removeItem("fg.driver.mock.agentHold");
      }, on);
    const drawing = (page: Page) =>
      page.locator("canvas").evaluate((c) => (c as HTMLCanvasElement).toDataURL());
    async function signAndPhoto(page: Page) {
      const pad = page.getByLabel(t.deliveryProof.sigLabel);
      await pad.scrollIntoViewIfNeeded();
      const box = (await pad.boundingBox())!;
      await page.mouse.move(box.x + 30, box.y + 100);
      await page.mouse.down();
      await page.mouse.move(box.x + 90, box.y + 40, { steps: 5 });
      await page.mouse.move(box.x + 150, box.y + 110, { steps: 5 });
      await page.mouse.move(box.x + 250, box.y + 60, { steps: 5 });
      await page.mouse.up();
      await page.locator("#delivery-photo").setInputFiles(PHOTO);
      await expect(page.getByRole("img", { name: t.deliveryProof.photoPreview })).toBeVisible();
    }
    const panel = (page: Page) => page.getByRole("status").first();
    const ask = (page: Page) => page.getByRole("button", { name: t.deliveryProof.agent.ask });
    const waitingSend = (page: Page) =>
      page.getByRole("button", { name: t.deliveryProof.agent.waiting });

    test("T15 LIV-07 COD without a code: ask, wait, the agent validates, signature and photo, then the cash screen", async ({
      page,
    }) => {
      await open(
        page,
        locale,
        { "mis-cod": arrivedRow(FIXTURE_DELIVERY_COD) },
        codeUrl(COD_PARCEL, "mis-cod"),
      );
      await page.getByRole("link", { name: t.code.noCode }).click();
      await expect(panel(page)).toContainText(t.code.agentOnly);
      await expect(page.locator('a[href^="tel:"]')).toHaveCount(0);
      await expect(waitingSend(page)).toBeDisabled();
      await page.evaluate(() => window.scrollTo(0, 0));
      await checkScreen(page, locale, "ra2-demander");
      await hold(page, true);
      await ask(page).click();
      await expect(panel(page)).toContainText(t.deliveryProof.agent.waiting);
      await expect(ask(page)).toHaveCount(0);
      await signAndPhoto(page);
      const signed = await drawing(page);
      await expect(waitingSend(page)).toBeDisabled();
      await page.evaluate(() => window.scrollTo(0, 0));
      await checkScreen(page, locale, "ra2-attente");
      expect(await status(page, "mis-cod")).toBe("arrived");
      await hold(page, false);
      // The poll reads the missions again: nothing typed or taken is lost.
      await expect(panel(page)).toContainText(t.deliveryProof.agent.validated, { timeout: 20_000 });
      expect(await drawing(page)).toBe(signed);
      await expect(page.getByRole("img", { name: t.deliveryProof.photoPreview })).toBeVisible();
      await page.evaluate(() => window.scrollTo(0, 0));
      await checkScreen(page, locale, "ra2-validee");
      await page.getByRole("button", { name: t.deliveryProof.send }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-cod/especes$`));
      expect(await status(page, "mis-cod")).toBe("finished");
    });

    test("T15 LIV-07 the wait is still shown after a reload and after leaving the screen", async ({
      page,
    }) => {
      await open(
        page,
        locale,
        { "mis-cod": arrivedRow(FIXTURE_DELIVERY_COD) },
        `${codeUrl(COD_PARCEL, "mis-cod")}/photo`,
      );
      await hold(page, true);
      await ask(page).click();
      await expect(panel(page)).toContainText(t.deliveryProof.agent.waiting);
      await page.reload();
      await expect(panel(page)).toContainText(t.deliveryProof.agent.waiting);
      await page.getByRole("link", { name: t.deliveryProof.backToCode }).click();
      await page.getByRole("link", { name: t.code.noCode }).click();
      await expect(panel(page)).toContainText(t.deliveryProof.agent.waiting);
      await expect(ask(page)).toHaveCount(0);
      await expect(waitingSend(page)).toBeDisabled();
    });

    test("T15 LIV-07 R401 after the wrong-code lock the driver asks an agent and hands over with signature and photo", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, codeUrl(DELIVERY_PARCEL_A));
      for (let i = 0; i < 5; i += 1) {
        await typeCode(page, "9999");
        await page.getByRole("button", { name: t.code.submit }).click();
        // A wrong code empties the field; the last one locks it.
        if (i < 4) await expect(page.getByLabel(t.code.inputLabel)).toHaveValue("");
      }
      await expect(page.getByRole("alert")).toHaveText(t.code.locked);
      await page.getByRole("link", { name: t.code.noCode }).click();
      await expect(panel(page)).toContainText(t.deliveryProof.agent.locked);
      await ask(page).click();
      await signAndPhoto(page);
      await expect(panel(page)).toContainText(t.deliveryProof.agent.validated, { timeout: 20_000 });
      await page.getByRole("button", { name: t.deliveryProof.send }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2$`));
      await expect(page.getByText(t.delivery.handedOver, { exact: true })).toBeVisible();
    });

    test("T15 T16 LIV-07 R401 a lock decided offline below the cash level: ask, wait, the agent validates, send", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, codeUrl(DELIVERY_PARCEL_A));
      await setOffline(page, true);
      const wrong = await wrongCode(DELIVERY_PARCEL_A);
      for (let i = 0; i < 5; i += 1) {
        await typeCode(page, wrong);
        await page.getByRole("button", { name: t.code.submit }).click();
        if (i < 4) await expect(page.getByLabel(t.code.inputLabel)).toHaveValue("");
      }
      await expect(page.getByRole("alert")).toHaveText(t.code.locked);
      await setOffline(page, false);
      await page.getByRole("link", { name: t.code.noCode }).click();
      await expect(panel(page)).toContainText(t.deliveryProof.agent.locked);
      await hold(page, true);
      await ask(page).click();
      await expect(panel(page)).toContainText(t.deliveryProof.agent.waiting);
      await signAndPhoto(page);
      await expect(waitingSend(page)).toBeDisabled();
      await hold(page, false);
      await expect(panel(page)).toContainText(t.deliveryProof.agent.validated, { timeout: 20_000 });
      await page.getByRole("button", { name: t.deliveryProof.send }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2$`));
      await expect(page.getByText(t.delivery.handedOver, { exact: true })).toBeVisible();
    });

    test("T18 failed delivery requires a reason, a comment for other and a photo; every parcel gets its own photo", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, "/missions/mis-2/echec");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.deliveryFail.title);
      await expect(page.getByRole("radio")).toHaveCount(5);
      await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(2);
      await page.getByRole("button", { name: t.deliveryFail.send }).click();
      await expect(page.getByRole("alert")).toHaveText(t.deliveryFail.reasonMissing);
      await page.getByRole("radio", { name: t.deliveryFail.reason.other }).check();
      await page.getByRole("button", { name: t.deliveryFail.send }).click();
      await expect(page.getByRole("alert")).toContainText(t.pickup.refusal.reasonNoteRequired);
      await page.getByRole("textbox", { name: t.deliveryFail.note }).fill("Portail fermé");
      await page.getByRole("button", { name: t.deliveryFail.send }).click();
      await expect(page.getByRole("alert")).toHaveText(t.deliveryFail.photoMissing);
      await page.locator("#delivery-fail-photo").setInputFiles(PHOTO);
      await page.getByRole("button", { name: t.deliveryFail.send }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
      await expect(page.getByText(t.deliveryFail.doneNotice)).toBeVisible();
      expect(await status(page, "mis-2")).toBe("finished");
    });

    test("T18 one parcel failed, the other still to hand over: back on the mission", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, "/missions/mis-2/echec");
      await page.getByRole("checkbox").nth(1).uncheck();
      await page.getByRole("radio", { name: t.deliveryFail.reason.recipientAbsent }).check();
      await page.locator("#delivery-fail-photo").setInputFiles(PHOTO);
      await page.getByRole("button", { name: t.deliveryFail.send }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2$`));
      await expect(page.getByText(t.delivery.failed, { exact: true })).toBeVisible();
      await expect(hand(page, BARCODE_B)).toBeVisible();
      await expect(hand(page, BARCODE_A)).toHaveCount(0);
      expect(await status(page, "mis-2")).toBe("arrived");
    });

    test("T16 LIV-10 signature and photo taken offline: shown waiting, kept over a reload, sent with no tap when the network is back", async ({
      page,
    }) => {
      // No position: the signature comes with the photo.
      await open(page, locale, { "mis-2": arrivedRow() }, `${codeUrl(DELIVERY_PARCEL_A)}/photo`);
      await setOffline(page, true);
      await expect(page.getByText(t.deliveryProof.positionNone)).toBeVisible();
      await sign(page, t.deliveryProof.sigLabel);
      await page.locator("#delivery-photo").setInputFiles(PHOTO);
      await page.getByRole("button", { name: t.deliveryProof.send }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2$`));
      const badge = page.getByRole("listitem").getByText(t.delivery.pendingCheck, { exact: true });
      await expect(badge).toBeVisible();
      await expect(page.getByRole("button", { name: t.delivery.pendingRetry })).toBeVisible();
      await checkScreen(page, locale, "al09-waiting");
      expect(await photoCount(page)).toBe(2);
      await page.reload();
      await expect(badge).toBeVisible();
      expect(await photoCount(page)).toBe(2);
      await page.goto(`/${locale.code}/en-attente`);
      await expect(page.getByRole("listitem")).toHaveCount(1);
      await checkScreen(page, locale, "al15-photo");
      // Tried again and again with no answer: the line says so, and it still goes once the network is back.
      const retry = page.getByRole("button", { name: t.offline.retry });
      await expect(async () => {
        await retry.click({ timeout: 1000 });
        await expect(page.getByText(t.offline.stuck)).toBeVisible({ timeout: 300 });
      }).toPass();
      await expect(retry).toBeVisible();
      await checkScreen(page, locale, "al15-stuck");
      await setOffline(page, false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(page.getByText(t.offline.empty)).toBeVisible();
      expect(await photoCount(page)).toBe(0);
      // The server (mock) holds the hand-over: the parcels the phone settled are memory only, so read it there.
      const row = (await missionRows(page)).find((m) => m.id === "mis-2");
      expect(row).toMatchObject({
        deliveryParcels: { [DELIVERY_PARCEL_A]: { status: "handed_over" } },
      });
    });

    test("T18 LIV-10 failed delivery offline with a photo: kept over a reload, sent with no tap when the app is shown again", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, "/missions/mis-2/echec");
      await setOffline(page, true);
      await page.getByRole("radio", { name: t.deliveryFail.reason.recipientAbsent }).check();
      await page.locator("#delivery-fail-photo").setInputFiles(PHOTO);
      await page.getByRole("button", { name: t.deliveryFail.send }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
      await expect(page.getByText(t.deliveryFail.keptNotice)).toBeVisible();
      await page.goto(`/${locale.code}/missions/mis-2`);
      await expect(page.getByText(t.delivery.pendingFailure, { exact: true })).toHaveCount(2);
      await expect(hand(page, BARCODE_A)).toHaveCount(0);
      // One file for the two parcels.
      expect(await photoCount(page)).toBe(1);
      await page.reload();
      await expect(page.getByText(t.delivery.pendingFailure, { exact: true })).toHaveCount(2);
      await page.goto(`/${locale.code}/en-attente`);
      await expect(page.getByRole("listitem")).toHaveCount(1);
      await checkScreen(page, locale, "al15-failure");
      expect(await status(page, "mis-2")).toBe("arrived");
      await setOffline(page, false);
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(page.getByText(t.offline.empty)).toBeVisible();
      expect(await status(page, "mis-2")).toBe("finished");
      expect(await photoCount(page)).toBe(0);
    });

    test("T16 LIV-10 a photo lost from the phone: the refusal is listed on AL15 until 'Compris'", async ({
      page,
    }) => {
      await open(page, locale, { "mis-2": arrivedRow() }, "/missions/mis-2/echec");
      await setOffline(page, true);
      await page.getByRole("radio", { name: t.deliveryFail.reason.recipientAbsent }).check();
      await page.locator("#delivery-fail-photo").setInputFiles(PHOTO);
      await page.getByRole("button", { name: t.deliveryFail.send }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
      await page.evaluate(
        () =>
          new Promise<void>((resolve, reject) => {
            const request = indexedDB.open("fg.driver.photos");
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              const db = request.result;
              const change = db.transaction("photos", "readwrite");
              change.objectStore("photos").clear();
              change.oncomplete = () => {
                db.close();
                resolve();
              };
            };
          }),
      );
      await page.goto(`/${locale.code}/en-attente`);
      await setOffline(page, false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(page.getByText(t.delivery.problem.photoLost)).toBeVisible();
      await checkScreen(page, locale, "al15-refused");
      await page.reload();
      await expect(page.getByText(t.delivery.problem.photoLost)).toBeVisible();
      await page.getByRole("button", { name: t.offline.refusedDismiss }).click();
      await expect(page.getByText(t.delivery.problem.photoLost)).toHaveCount(0);
    });

    test("T16 LIV-10 a whole delivery without network: arrived, both codes, cash; sent with no tap once it is back", async ({
      page,
    }) => {
      const row = { ...MIS2, status: "accepted", cashMillimes: 48_500 };
      await open(page, locale, { "mis-2": row }, "/missions/mis-2");
      await setOffline(page, true);
      await page.getByRole("button", { name: t.pickup.arrive }).click();
      await expect(page.getByText(t.offline.arrivalKept)).toBeVisible();
      await checkScreen(page, locale, "al09-arrival-kept");
      await hand(page, BARCODE_A).click();
      await typeCode(page, codeOf(DELIVERY_PARCEL_A));
      await page.getByRole("button", { name: t.code.submit }).click();
      await hand(page, BARCODE_B).click();
      await typeCode(page, codeOf(DELIVERY_PARCEL_B));
      await page.getByRole("button", { name: t.code.submit }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2/especes$`));
      await page.getByRole("button", { name: t.cashEntry.asExpected }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/mis-2/termine$`));
      expect((await queued(page)).items).toEqual(["arrival", "proof", "proof", "cash"]);
      expect(await status(page, "mis-2")).toBe("accepted");
      await setOffline(page, false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect.poll(() => queued(page)).toEqual({ items: [], refused: [], problems: [] });
      expect(await status(page, "mis-2")).toBe("finished");
    });

    test("LIV-06 'Je suis arrivé' comes first on an accepted delivery", async ({ page }) => {
      await open(page, locale, { "mis-2": MIS2 }, "/missions/mis-2");
      await expect(hand(page, BARCODE_A)).toHaveCount(0);
      await page.getByRole("button", { name: t.pickup.arrive }).click();
      await expect(hand(page, BARCODE_A)).toBeVisible();
    });

    for (const [name, rows, url] of [
      ["AL09 accepted", { "mis-2": MIS2 }, "/missions/mis-2"],
      ["AL09 arrived", { "mis-2": arrivedRow() }, "/missions/mis-2"],
      ["AL10", { "mis-2": arrivedRow() }, codeUrl(DELIVERY_PARCEL_A)],
      ["AL14", { "mis-2": arrivedRow() }, "/missions/mis-2/echec"],
    ] as const) {
      test(`${name}: axe, lang, dir, no horizontal scroll, no tab bar`, async ({ page }) => {
        await open(page, locale, rows, url);
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        await expect(page.getByRole("navigation", { name: t.tabs.label })).toHaveCount(0);
        await checkScreen(page, locale, name.split(" ")[0]?.toLowerCase() ?? "al");
      });
    }
  });
}
