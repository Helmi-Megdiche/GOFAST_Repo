import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { FIXTURE_MISSIONS } from "../src/lib/data/fixtures/missions";
import {
  LOCALES,
  checkScreen,
  fill,
  goOnDuty,
  missionRows,
  noChat,
  photoCount,
  putMissions,
  queued,
  setOffline,
  sendOffer,
  signIn,
  text,
  type LocaleCase,
} from "./helpers";

const PHOTO = path.join(import.meta.dirname, "fixtures", "photo.png");
const BASE = FIXTURE_MISSIONS[0];
if (!BASE) throw new Error("fixture missing");

/** A pickup mission of Sami with two parcels, in the given state. */
const pickup = (status: "accepted" | "arrived", id = "p1") => ({
  ...BASE,
  id,
  status,
  parcels: { ...BASE.parcels, count: 2 },
  items: [
    { parcelId: "pa", barcode: "FG-TEST-0001-1", offlineCheck: null, agentValidation: null },
    { parcelId: "pb", barcode: "FG-TEST-0001-2", offlineCheck: null, agentValidation: null },
  ],
});
const rowStatus = async (page: Page, id: string) =>
  (await missionRows(page)).find((m) => m.id === id) as
    { status: string; taken?: string[] } | undefined;

async function open(page: Page, locale: LocaleCase, row: object, id = "p1") {
  await signIn(page, locale.code);
  const delivery = FIXTURE_MISSIONS.find((m) => m.id === "mis-2");
  await putMissions(page, { [id]: row, "mis-2": delivery });
  await goOnDuty(page, locale.code);
}

for (const locale of LOCALES) {
  const t = text(locale.code);
  const here = (page: Page, suffix = "") =>
    expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/p1${suffix}$`));

  test.describe(`LIV-05 T21 pickup and scan (${locale.code})`, () => {
    test("T21 an accepted offer: detail, I have arrived, scan by hand 1 of 1, picked up, the mission leaves the list", async ({
      page,
    }) => {
      await signIn(page, locale.code);
      await putMissions(page, {});
      await goOnDuty(page, locale.code);
      await sendOffer(page, locale.code, "noDelay");
      const alert = page.getByRole("alertdialog");
      await alert.getByRole("button", { name: t.alert.accept }).click();
      await page.getByRole("article").getByRole("link").first().click();

      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.pickup.title);
      await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
      await expect(page.getByText(t.pickup.step)).toBeVisible();
      // Collecte impossible and the scan only exist once arrived.
      await expect(page.getByRole("link", { name: t.pickup.fail })).toHaveCount(0);
      await page.getByRole("button", { name: t.pickup.arrive }).click();
      await expect(page.getByRole("link", { name: t.pickup.fail })).toBeVisible();
      await page.getByRole("link", { name: t.pickup.scan }).click();

      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.scan.heading);
      const mission = (await missionRows(page)).find((m) => m.status === "arrived");
      expect(mission).toBeDefined();
      const code = `${mission?.trackingCode}-1`;
      await expect(
        page.getByText(fill(t.scan.progress, { scanned: "0", total: "1" })),
      ).toBeVisible();
      await page.getByLabel(t.scan.manualLabel).fill(code);
      await page.getByRole("button", { name: t.scan.add }).click();
      await expect(
        page.getByText(fill(t.scan.progress, { scanned: "1", total: "1" })),
      ).toBeVisible();
      await page.getByRole("button", { name: t.scan.confirm }).click();

      // LIV-08: this pickup collects cash, so AL12 comes before the list.
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/[^/]+/especes$`));
      await page.getByRole("button", { name: t.cashEntry.asExpected }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
      await expect(page.getByText(t.pickup.doneNotice)).toBeVisible();
      await expect(page.getByRole("article")).toHaveCount(0);
      expect((await missionRows(page)).find((m) => m.id === mission?.id)?.status).toBe("finished");
    });

    test("T14 T21 R304 D8 the delivery not offered: after the cash, the list says to keep the parcels", async ({
      page,
    }) => {
      await open(page, locale, { ...pickup("arrived"), deliveryOffered: false });
      await noChat(page);
      await page.goto(`/${locale.code}/missions/p1/scan`);
      for (const code of ["FG-TEST-0001-1", "FG-TEST-0001-2"]) {
        await page.getByLabel(t.scan.manualLabel).fill(code);
        await page.getByRole("button", { name: t.scan.add }).click();
      }
      await page.getByRole("button", { name: t.scan.confirm }).click();
      // A reload on AL12 keeps the fact with the finished pickup.
      await expect(page).toHaveURL(/especes$/);
      await page.reload();
      await page.getByRole("button", { name: t.cashEntry.asExpected }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
      await expect(page.getByText(t.pickup.keepNotice)).toBeVisible();
      await expect(page.getByText(t.pickup.doneNotice, { exact: true })).toHaveCount(0);
      await checkScreen(page, locale, "collecte-garder");
    });

    test("T21 a partial scan asks for a confirmation that names the cancelled parcel, Retour keeps the scan", async ({
      page,
    }) => {
      await open(page, locale, pickup("arrived"));
      await page.goto(`/${locale.code}/missions/p1/scan`);
      await page.getByLabel(t.scan.manualLabel).fill("FG-TEST-0001-1");
      await page.getByRole("button", { name: t.scan.add }).click();
      await page.getByRole("button", { name: t.scan.confirm }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.scan.partialTitle);
      await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
      expect((await rowStatus(page, "p1"))?.status).toBe("arrived");
      await page.getByRole("button", { name: t.scan.partialBack }).click();
      await expect(
        page.getByText(fill(t.scan.progress, { scanned: "1", total: "2" })),
      ).toBeVisible();
      await page.getByRole("button", { name: t.scan.confirm }).click();
      await page.getByRole("button", { name: t.scan.partialConfirm }).click();
      // The fixture pickup collects cash: AL12 first (LIV-08).
      await page.getByRole("button", { name: t.cashEntry.asExpected }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
      expect(await rowStatus(page, "p1")).toMatchObject({
        status: "finished",
        taken: ["FG-TEST-0001-1"],
      });
    });

    test("T21 an unknown barcode is an inline error and nothing is sent; a duplicate is ignored; the button needs one scan", async ({
      page,
    }) => {
      await open(page, locale, pickup("arrived"));
      await page.goto(`/${locale.code}/missions/p1/scan`);
      const confirm = page.getByRole("button", { name: t.scan.confirm });
      await expect(confirm).toBeDisabled();
      await page.getByLabel(t.scan.manualLabel).fill("FG-NOPE-9999-1");
      await page.getByRole("button", { name: t.scan.add }).click();
      await expect(page.getByRole("alert")).toHaveText(t.scan.unknown);
      await expect(confirm).toBeDisabled();
      await page.getByLabel(t.scan.manualLabel).fill("FG-TEST-0001-2");
      await page.getByRole("button", { name: t.scan.add }).click();
      await page.getByLabel(t.scan.manualLabel).fill("FG-TEST-0001-2");
      await page.getByRole("button", { name: t.scan.add }).click();
      await expect(page.getByText(t.scan.duplicate)).toBeVisible();
      await expect(
        page.getByText(fill(t.scan.progress, { scanned: "1", total: "2" })),
      ).toBeVisible();
      expect((await rowStatus(page, "p1"))?.status).toBe("arrived");
    });

    test("LIV-05 camera denied: a line says so and the manual entry stays", async ({ page }) => {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "mediaDevices", {
          configurable: true,
          value: {
            getUserMedia: () =>
              Promise.reject(Object.assign(new Error("denied"), { name: "NotAllowedError" })),
          },
        });
      });
      await open(page, locale, pickup("arrived"));
      await page.goto(`/${locale.code}/missions/p1/scan`);
      await expect(page.getByText(t.scan.denied)).toBeVisible();
      await expect(page.getByLabel(t.scan.manualLabel)).toBeVisible();
    });

    test("R502 T21 pickup failed: a reason, a comment for other, a photo; then the mission leaves the list", async ({
      page,
    }) => {
      await open(page, locale, pickup("arrived"));
      await page.goto(`/${locale.code}/missions/p1/collecte-impossible`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.pickupFail.title);
      await page.getByRole("button", { name: t.pickupFail.send }).click();
      await expect(page.getByRole("alert")).toHaveText(t.pickupFail.reasonMissing);
      await page.getByRole("radio", { name: t.pickupFail.reason.other }).check();
      await page.getByRole("button", { name: t.pickupFail.send }).click();
      await expect(page.getByRole("alert")).toContainText(t.pickup.refusal.reasonNoteRequired);
      await page
        .getByRole("textbox", { name: t.pickupFail.note })
        .fill("Portail fermé, personne ne répond");
      await page.getByRole("button", { name: t.pickupFail.send }).click();
      await expect(page.getByRole("alert")).toHaveText(t.pickupFail.photoMissing);
      await page.locator("#pickup-photo").setInputFiles(PHOTO);
      await expect(page.getByAltText(t.pickupFail.photoPreview)).toBeVisible();
      await page.getByRole("button", { name: t.pickupFail.send }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
      await expect(page.getByText(t.pickup.failedNotice)).toBeVisible();
      expect((await rowStatus(page, "p1"))?.status).toBe("finished");
    });

    test("R502 the five reasons are the contract's, a file that is not an image is refused", async ({
      page,
    }) => {
      await open(page, locale, pickup("arrived"));
      await page.goto(`/${locale.code}/missions/p1/collecte-impossible`);
      await expect(page.getByRole("radio")).toHaveCount(5);
      await page.locator("#pickup-photo").setInputFiles({
        name: "a.png",
        mimeType: "image/png",
        buffer: Buffer.from("not an image"),
      });
      await expect(page.getByRole("alert")).toHaveText(t.pickupFail.photoInvalid);
    });

    test("LIV-05 Collecte impossible and the scan need the mission arrived; a delivery mission is AL09 with its own way back", async ({
      page,
    }) => {
      await open(page, locale, pickup("accepted"));
      await page.goto(`/${locale.code}/missions/p1/scan`);
      await here(page);
      await expect(page.getByRole("button", { name: t.pickup.arrive })).toBeVisible();
      await page.goto(`/${locale.code}/missions/p1/collecte-impossible`);
      await here(page);
      await page.goto(`/${locale.code}/missions/mis-2`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.delivery.title);
      const back = page.getByRole("link", { name: t.pickup.back });
      await expect(back).toBeVisible();
      await back.click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
    });

    test("T21 LIV-10 a whole pickup without network: arrived, scanned, picked up, cash; sent with no tap once it is back", async ({
      page,
    }) => {
      await open(page, locale, pickup("accepted"));
      await noChat(page);
      await page.goto(`/${locale.code}/missions/p1`);
      await setOffline(page, true);
      await page.getByRole("button", { name: t.pickup.arrive }).click();
      await expect(page.getByText(t.offline.arrivalKept)).toBeVisible();
      await checkScreen(page, locale, "al06-arrival-kept");
      await page.getByRole("link", { name: t.pickup.scan }).click();
      for (const code of ["FG-TEST-0001-1", "FG-TEST-0001-2"]) {
        await page.getByLabel(t.scan.manualLabel).fill(code);
        await page.getByRole("button", { name: t.scan.add }).click();
      }
      await page.getByRole("button", { name: t.scan.confirm }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions/p1/especes$`));
      await page.getByRole("button", { name: t.cashEntry.asExpected }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
      await expect(page.getByText(t.pickup.keptNotice)).toBeVisible();
      // The mission is over for the driver: it left the list, the server does not know yet.
      await expect(page.locator('a[href$="/missions/p1"]')).toHaveCount(0);
      expect((await queued(page)).items).toEqual(["arrival", "pickup", "cash"]);
      expect((await rowStatus(page, "p1"))?.status).toBe("accepted");
      await setOffline(page, false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect.poll(() => queued(page)).toEqual({ items: [], refused: [], problems: [] });
      expect((await rowStatus(page, "p1"))?.status).toBe("finished");
    });

    test("R502 LIV-10 a failed pickup with its photo without network: kept over a reload, then sent", async ({
      page,
    }) => {
      await open(page, locale, pickup("arrived"));
      await noChat(page);
      await page.goto(`/${locale.code}/missions/p1/collecte-impossible`);
      await setOffline(page, true);
      await page.getByRole("radio", { name: t.pickupFail.reason.recipientAbsent }).check();
      await page.locator("#pickup-photo").setInputFiles(PHOTO);
      await expect(page.getByAltText(t.pickupFail.photoPreview)).toBeVisible();
      await page.getByRole("button", { name: t.pickupFail.send }).click();
      await expect(page).toHaveURL(new RegExp(`/${locale.code}/missions$`));
      await expect(page.getByText(t.pickup.failedKeptNotice)).toBeVisible();
      expect(await photoCount(page)).toBe(1);
      await page.reload();
      await page.goto(`/${locale.code}/missions/p1`);
      await expect(page.getByText(t.offline.pickupFailureKept)).toBeVisible();
      await expect(page.getByRole("link", { name: t.pickup.scan })).toHaveCount(0);
      await checkScreen(page, locale, "al06-failure-kept");
      await page.goto(`/${locale.code}/en-attente`);
      await expect(page.getByRole("listitem")).toHaveCount(1);
      await checkScreen(page, locale, "al15-pickup-failure");
      expect((await rowStatus(page, "p1"))?.status).toBe("arrived");
      await setOffline(page, false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(page.getByText(t.offline.empty)).toBeVisible();
      expect((await rowStatus(page, "p1"))?.status).toBe("finished");
      expect(await photoCount(page)).toBe(0);
    });

    for (const [name, status, suffix] of [
      ["AL06 accepted", "accepted", ""],
      ["AL06 arrived", "arrived", ""],
      ["AL07 scan", "arrived", "/scan"],
      ["AL08 pickup failed", "arrived", "/collecte-impossible"],
    ] as const) {
      test(`${name}: axe, lang, dir, no horizontal scroll`, async ({ page }) => {
        await open(page, locale, pickup(status));
        await page.goto(`/${locale.code}/missions/p1${suffix}`);
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        // The step screens have no bottom tab bar (mockups AL06 to AL08); it would cover the submit button.
        await expect(page.getByRole("navigation", { name: t.tabs.label })).toHaveCount(0);
        await checkScreen(page, locale, name.split(" ")[0]?.toLowerCase() ?? "al");
      });
    }
  });
}
