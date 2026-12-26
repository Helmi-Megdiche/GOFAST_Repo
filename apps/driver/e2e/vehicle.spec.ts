import { expect, test, type Page } from "@playwright/test";
import {
  LOCALES,
  SAMI,
  axe,
  checkScreen,
  fill,
  goOnDuty,
  noChat,
  noOverflow,
  putMissions,
  signIn,
  text,
  typePin,
  wholePage,
  type LocaleCase,
} from "./helpers";
import { FIXTURE_MISSIONS } from "../src/lib/data/fixtures/missions";
import { AMINE } from "../src/lib/data/fixtures/drivers";

// The mock fixtures and the screens read this clock: Sami's inspection then ends on 20 January 2027.
const NOW = new Date("2026-12-23T10:00:00Z");
const PLATE = "123 TU 4567";

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(NOW);
});

const openProfile = async (page: Page, locale: LocaleCase) => {
  await page.getByRole("link", { name: text(locale.code).tabs.profile }).click();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
};

const papers = (page: Page, locale: LocaleCase) =>
  page.getByRole("list", { name: text(locale.code).vehicle.listLabel }).getByRole("listitem");

/** Amine has no dev button: this device is made his directly in the mock tables. */
async function signInAmine(page: Page, locale: string) {
  await expect(page).toHaveURL(new RegExp(`/${locale}/connexion$`));
  await page.evaluate((id) => {
    const device = localStorage.getItem("fg.driver.deviceId");
    localStorage.setItem("fg.driver.mock.devices", JSON.stringify({ [device as string]: id }));
  }, AMINE.id);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(AMINE.firstName);
  await typePin(page, AMINE.pin);
  await expect(page).toHaveURL(new RegExp(`/${locale}/missions$`));
}

/** Everything the page stored: localStorage and every IndexedDB record, as text. */
const stored = (page: Page) =>
  page.evaluate(async () => {
    const out = [JSON.stringify(localStorage)];
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(name as string);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      for (const store of db.objectStoreNames) {
        const rows = await new Promise((resolve, reject) => {
          const all = db.transaction(store).objectStore(store).getAll();
          all.onsuccess = () => resolve(all.result);
          all.onerror = () => reject(all.error);
        });
        out.push(JSON.stringify(rows));
      }
      db.close();
    }
    return out.join("\n");
  });

for (const locale of LOCALES) {
  const t = text(locale.code);

  test(`ZC8 GES-03 own vehicle and papers on the profile (${locale.code})`, async ({ page }) => {
    await signIn(page, locale.code);
    await openProfile(page, locale);
    await expect(page.locator("main header")).toContainText(t.vehicle.kinds.moto);
    await expect(page.locator("main header [dir=ltr]")).toHaveText(PLATE);
    const rows = papers(page, locale);
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText(t.vehicle.papers.licence);
    await expect(rows.nth(1)).toContainText(t.vehicle.papers.insurance);
    await expect(rows.nth(2)).toContainText(t.vehicle.papers.inspection);
    await expect(rows.nth(2)).toContainText("2027");
    await expect(rows.nth(2)).toContainText("28");
    await expect(rows.nth(2)).toContainText(t.vehicle.badge.renew);
    await expect(page.getByText(t.vehicle.blocked)).toHaveCount(0);
    await wholePage(page);
    await checkScreen(page, locale, "profile-vehicle");
  });

  test(`ZC8 GES-03 the off-duty screen warns about the paper to renew (${locale.code})`, async ({
    page,
  }) => {
    await signIn(page, locale.code);
    const warning = page.locator("main section").getByRole("status").filter({
      hasText: t.vehicle.papers.inspection,
    });
    await expect(warning).toContainText("28");
    await expect(warning).not.toContainText(t.vehicle.papers.insurance);
    await expect(page.getByText(t.vehicle.blocked)).toHaveCount(0);
    await expect(page.getByRole("button", { name: t.home.goOn })).toBeInViewport({ ratio: 1 });
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page)).toEqual([]);
    await page.getByRole("link", { name: t.vehicle.seeDocuments }).click();
    await expect(page).toHaveURL(new RegExp(`/${locale.code}/profil$`));
  });

  test(`ZC8 GES-03 a second driver sees their own, never the first's (${locale.code})`, async ({
    page,
  }) => {
    await signIn(page, locale.code);
    await openProfile(page, locale);
    await expect(page.getByText(PLATE)).toBeVisible();
    await page.getByRole("button", { name: t.profile.signOut }).click();
    await signInAmine(page, locale.code);
    await expect(page.getByText(t.vehicle.blocked)).toBeVisible();
    await openProfile(page, locale);
    await expect(papers(page, locale)).toHaveCount(3);
    await expect(page.getByText(PLATE)).toHaveCount(0);
    await expect(page.getByText(t.vehicle.missing)).toBeVisible();
    await expect(page.getByText(t.vehicle.blocked)).toBeVisible();
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    await wholePage(page);
    expect(await axe(page)).toEqual([]);
    expect(await stored(page)).not.toMatch(/123 TU|456 TU|2027-01-20|inspection|licence/);
  });

  test(`ZC8 GES-03 without network the profile says so and sign-out works (${locale.code})`, async ({
    page,
  }) => {
    await signIn(page, locale.code);
    await page.evaluate(() => localStorage.setItem("fg.driver.mock.offline", "1"));
    await openProfile(page, locale);
    await expect(page.getByText(t.vehicle.offline)).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    await wholePage(page);
    expect(await axe(page)).toEqual([]);
    await page.getByRole("button", { name: t.profile.signOut }).click();
    await expect(page).toHaveURL(new RegExp(`/${locale.code}/connexion$`));
    await expect(page.getByRole("heading", { level: 1 })).toContainText(SAMI.firstName);
  });
}

/**
 * A camera made from a canvas. `lamp`: the track says it has a torch; `refuses`: switching it fails; `stuck`: it goes on but not off. The constraints asked for are kept
 * in `window.__torch`.
 */
async function fakeCamera(page: Page, mode: "lamp" | "none" | "refuses" | "stuck") {
  await page.addInitScript((initial) => {
    const asked: unknown[] = [];
    (window as unknown as { __torch: unknown[] }).__torch = asked;
    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 480;
      const ink = canvas.getContext("2d") as CanvasRenderingContext2D;
      ink.fillStyle = "gray";
      ink.fillRect(0, 0, 640, 480);
      const stream = canvas.captureStream(5);
      const track = stream.getVideoTracks()[0] as MediaStreamTrack;
      track.getCapabilities = () => (initial === "none" ? {} : ({ torch: true } as never));
      track.applyConstraints = async (constraints) => {
        asked.push(constraints);
        const on = JSON.stringify(constraints).includes("true");
        if (initial === "refuses" || (initial === "stuck" && !on)) throw new Error("no torch");
      };
      return stream;
    };
  }, mode);
}

/** Signs in, goes on duty with one arrived pickup, then opens its scan screen through the screens. */
async function openScan(page: Page, locale: LocaleCase) {
  const t = text(locale.code);
  await signIn(page, locale.code);
  const arrived = { ...FIXTURE_MISSIONS[0], id: "p1", status: "arrived" };
  await putMissions(page, { p1: arrived });
  await noChat(page);
  await goOnDuty(page, locale.code);
  await page.getByRole("article").getByRole("link").first().click();
  await page.getByRole("link", { name: t.pickup.scan }).click();
  await expect(page.locator("video")).toBeVisible();
}

const torchCalls = (page: Page) =>
  page.evaluate(() => (window as unknown as { __torch: unknown[] }).__torch);

for (const locale of LOCALES) {
  const t = text(locale.code);

  test(`ZC8 the lamp button switches the torch (${locale.code})`, async ({ page }) => {
    await fakeCamera(page, "lamp");
    await openScan(page, locale);
    const lamp = page.getByRole("button", { name: t.scan.lamp });
    await expect(lamp).toHaveAttribute("aria-pressed", "false");
    const box = await lamp.boundingBox();
    expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(44);
    await lamp.click();
    await expect(lamp).toHaveAttribute("aria-pressed", "true");
    expect(await torchCalls(page)).toEqual([{ advanced: [{ torch: true }] }]);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page)).toEqual([]);
    await lamp.click();
    await expect(lamp).toHaveAttribute("aria-pressed", "false");
    // A new camera (the screen left and opened again) starts with the lamp off.
    await lamp.click();
    await page.getByRole("link", { name: t.scan.title, exact: true }).click();
    await page.getByRole("link", { name: t.pickup.scan }).click();
    await expect(lamp).toHaveAttribute("aria-pressed", "false");
  });
}

test("ZC8 no torch, no lamp button (fr)", async ({ page }) => {
  await fakeCamera(page, "none");
  await openScan(page, LOCALES[0]);
  await expect(page.getByText(text("fr").scan.cameraStarting)).toHaveCount(0);
  // Longer than the second look at the capabilities.
  await page.waitForTimeout(800);
  await expect(page.getByRole("button", { name: text("fr").scan.lamp })).toHaveCount(0);
});

test("ZC8 a refused torch removes the button and manual entry still works (fr)", async ({
  page,
}) => {
  const t = text("fr");
  await fakeCamera(page, "refuses");
  await openScan(page, LOCALES[0]);
  const lamp = page.getByRole("button", { name: t.scan.lamp });
  await lamp.click();
  await expect(lamp).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  const barcode = await page
    .getByRole("list", { name: t.scan.listLabel })
    .locator("[dir=ltr]")
    .first()
    .innerText();
  await page.getByLabel(t.scan.manualLabel).fill(barcode);
  await page.getByRole("button", { name: t.scan.add }).click();
  await expect(page.getByText(fill(t.scan.added, {}))).toBeVisible();
});

test("ZC8 a lamp that does not go off keeps its button, still pressed (fr)", async ({ page }) => {
  await fakeCamera(page, "stuck");
  await openScan(page, LOCALES[0]);
  const lamp = page.getByRole("button", { name: text("fr").scan.lamp });
  await lamp.click();
  await expect(lamp).toHaveAttribute("aria-pressed", "true");
  await lamp.click();
  await expect.poll(async () => (await torchCalls(page)).length).toBe(2);
  await expect(lamp).toHaveAttribute("aria-pressed", "true");
});
