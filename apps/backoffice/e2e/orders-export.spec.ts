import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { parseCsv } from "./csv";
import { downloadsOf, hold } from "./held";
import { LOCALES, apiError, checkPage, fakeApi, me } from "./helpers";
import { ITEMS, LAST_ITEM, ZONE_LAC } from "./orders-fixtures";

// BO-03: the CSV export of A02 (every page of the current filters), against a faked /v1/orders of two pages.

const twoPages = (query: URLSearchParams) =>
  query.get("cursor") === "cur-1"
    ? { status: 200, body: { items: [LAST_ITEM], next_cursor: null } }
    : { status: 200, body: { items: ITEMS, next_cursor: "cur-1" } };

const HEADER = {
  fr: "Numéro;Créée le;Statut;Expéditeur;Départ;Arrivée;Offre;Règlement",
  ar: "الرقم;تاريخ الإنشاء;الحالة;المرسل;الانطلاق;الوصول;العرض;الدفع",
  en: "Number;Created on;Status;Sender;From;To;Offer;Payment",
} as const;

for (const locale of LOCALES) {
  test(`BO-03 export the orders of both pages as CSV in ${locale.code}`, async ({ page }) => {
    const api = await fakeApi(page, { me: me("agent"), orders: twoPages });
    await page.goto(`/${locale.code}/commandes?status=in_transit&status=received`);
    await expect(page.getByText("FG-R9XT-4MLA").first()).toBeVisible();
    // The screen is on page 1 only; the export still reads every page.
    const button = page.locator("main").getByRole("button", { name: /CSV/ });
    const download = page.waitForEvent("download");
    await button.click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^apex-delivery-commandes-\d{4}-\d{2}-\d{2}\.csv$/);
    const text = await readFile((await file.path())!, "utf8");
    expect(text.startsWith("\uFEFF")).toBe(true);
    const lines = text.slice(1, -2).split("\r\n");
    expect(lines[0]).toContain(HEADER[locale.code]);
    expect(lines).toHaveLength(1 + ITEMS.length + 1);
    expect(text.endsWith("\r\n")).toBe(true);
    for (const code of ["FG-R9XT-4MLA", "FG-7K4M-2QXP", "FG-D7WS-3KCN"]) {
      expect(text).toContain(code);
    }
    // Integer millimes, never a float.
    expect(lines[1]).toContain(";16660;");
    const exports = api.calls.filter(
      (c) => c.path === "/v1/orders" && c.search.includes("limit=100"),
    );
    expect(exports.map((c) => new URLSearchParams(c.search).get("cursor"))).toEqual([
      null,
      "cur-1",
    ]);
    for (const c of exports)
      expect(new URLSearchParams(c.search).getAll("status")).toEqual(["received", "in_transit"]);
    await checkPage(page, locale);
  });
}

test("BO-03 a failed page gives the error and no file", async ({ page }) => {
  await fakeApi(page, {
    me: me("agent"),
    orders: (query) =>
      query.get("limit") === "100" ? apiError(503, "PROVIDER_UNAVAILABLE") : twoPages(query),
  });
  await page.goto("/fr/commandes");
  await expect(page.getByText("FG-R9XT-4MLA").first()).toBeVisible();
  let downloaded = false;
  page.on("download", () => (downloaded = true));
  await page.locator("main").getByRole("button", { name: /CSV/ }).click();
  await expect(page.locator("main").getByRole("alert")).toContainText("Impossible d'exporter");
  expect(downloaded).toBe(false);
});

test("BO-03 the export follows the offer, zone and no-driver filters", async ({ page }) => {
  const api = await fakeApi(page, { me: me("agent"), orders: twoPages });
  await page.goto(`/fr/commandes?service=express&zone=${ZONE_LAC}&unassigned=1`);
  await expect(page.getByText("FG-R9XT-4MLA").first()).toBeVisible();
  const download = page.waitForEvent("download");
  await page.locator("main").getByRole("button", { name: /CSV/ }).click();
  await download;
  const exports = api.calls.filter((c) => c.search.includes("limit=100"));
  expect(exports).toHaveLength(2);
  for (const c of exports) {
    const query = new URLSearchParams(c.search);
    expect([query.get("service"), query.get("zone"), query.get("unassigned")]).toEqual([
      "express",
      ZONE_LAC,
      "true",
    ]);
  }
});

// An export must never save the file of filters the person has left.

const ALL = ["FG-R9XT-4MLA", "FG-7K4M-2QXP", "FG-D7WS-3KCN"];
/** "Sans livreur" answers one order only, so a file says which filter it was made with. */
const byFilter = (query: URLSearchParams) =>
  query.get("unassigned") === "true"
    ? { status: 200, body: { items: [ITEMS[1]], next_cursor: null } }
    : twoPages(query);

const exportButton = (page: Page) => page.locator("main").getByRole("button", { name: /CSV/ });
const exporting = (page: Page) => page.locator('main button[aria-busy="true"]');
const isExport = (url: URL) =>
  url.pathname === "/v1/orders" && url.searchParams.get("limit") === "100";
const chip = (page: Page) => page.getByRole("button", { name: "Sans livreur", exact: true });

async function openList(page: Page, path = "/fr/commandes") {
  await fakeApi(page, { me: me("admin"), orders: byFilter });
  await page.goto(path);
  await expect(page.getByText("FG-7K4M-2QXP").first()).toBeVisible();
}

/** The tracking numbers of the file that the button gives now. */
async function exported(page: Page) {
  const download = page.waitForEvent("download");
  await exportButton(page).click();
  const text = await readFile((await (await download).path())!, "utf8");
  return parseCsv(text)
    .slice(1)
    .map((row) => row[0])
    .filter(Boolean);
}

/** Lets the held export go on and waits for its last page: a file made from it would come before the next one. */
async function finish(page: Page, release: () => void) {
  const last = page.waitForResponse((r) => r.url().includes("cursor=cur-1"));
  release();
  await (await last).finished();
}

test("BO-03 a filter changed during the export: no file of the old filters", async ({ page }) => {
  await openList(page);
  const downloads = downloadsOf(page);
  const release = await hold(page, isExport);
  await exportButton(page).click();
  await expect(exporting(page)).toHaveCount(1);
  await chip(page).click();
  await expect(page).toHaveURL(/unassigned=1/);
  await expect(exportButton(page)).toHaveAttribute("aria-disabled", "false");
  await finish(page, release);
  expect(await exported(page)).toEqual(["FG-7K4M-2QXP"]);
  expect(downloads).toHaveLength(1);
});

test("BO-03 Back to the earlier filters during the export: no file", async ({ page }) => {
  await openList(page);
  await chip(page).click();
  await expect(page).toHaveURL(/unassigned=1/);
  await expect(page.getByText("FG-R9XT-4MLA")).toHaveCount(0);
  const downloads = downloadsOf(page);
  // The export of "Sans livreur" is one page: the answer itself is held.
  const release = await hold(page, isExport);
  await exportButton(page).click();
  await expect(exporting(page)).toHaveCount(1);
  await page.goBack();
  await expect(page).not.toHaveURL(/unassigned/);
  const old = page.waitForResponse((r) => r.url().includes("unassigned=true"));
  release();
  await (await old).finished();
  expect(await exported(page)).toEqual(ALL);
  expect(downloads).toHaveLength(1);
});

test("BO-03 leaving the list by the menu during the export: no file", async ({ page }) => {
  await openList(page);
  const downloads = downloadsOf(page);
  const release = await hold(page, isExport);
  await exportButton(page).click();
  await expect(exporting(page)).toHaveCount(1);
  await page.getByRole("link", { name: "Journal d'audit", exact: true }).click();
  await expect(page.locator("main h1")).toHaveText("Journal d'audit");
  await finish(page, release);
  await page.getByRole("link", { name: "Commandes", exact: true }).click();
  await expect(page.getByText("FG-7K4M-2QXP").first()).toBeVisible();
  expect(await exported(page)).toEqual(ALL);
  expect(downloads).toHaveLength(1);
});

test("BO-03 an export while the new filter's list is still read holds the new filter's rows", async ({
  page,
}) => {
  await openList(page);
  await hold(page, (url) => url.searchParams.get("unassigned") === "true" && !isExport(url));
  await chip(page).click();
  await expect(page).toHaveURL(/unassigned=1/);
  await expect(page.getByText("Chargement")).toBeVisible();
  expect(await exported(page)).toEqual(["FG-7K4M-2QXP"]);
});
