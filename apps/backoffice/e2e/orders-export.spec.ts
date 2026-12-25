import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { LOCALES, apiError, checkPage, fakeApi, me } from "./helpers";
import { ITEMS, LAST_ITEM, ZONE_LAC } from "./orders-fixtures";

// BO-03: the CSV export of A02 (every page of the current filters), against a faked /v1/orders of two pages.

const twoPages = (query: URLSearchParams) =>
  query.get("cursor") === "cur-1"
    ? { status: 200, body: { items: [LAST_ITEM], next_cursor: null } }
    : { status: 200, body: { items: ITEMS, next_cursor: "cur-1" } };

const HEADER = {
  fr: "Numéro,Créée le,Statut,Expéditeur,Départ,Arrivée,Offre,Règlement",
  ar: "الرقم,تاريخ الإنشاء,الحالة,المرسل,الانطلاق,الوصول,العرض,الدفع",
  en: "Number,Created on,Status,Sender,From,To,Offer,Payment",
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
    expect(file.suggestedFilename()).toMatch(/^gofast-commandes-\d{4}-\d{2}-\d{2}\.csv$/);
    const text = await readFile((await file.path())!, "utf8");
    expect(text.startsWith("\uFEFF")).toBe(true);
    const lines = text.slice(1).split("\r\n");
    expect(lines[0]).toContain(HEADER[locale.code]);
    expect(lines).toHaveLength(1 + ITEMS.length + 1);
    for (const code of ["FG-R9XT-4MLA", "FG-7K4M-2QXP", "FG-D7WS-3KCN"]) {
      expect(text).toContain(code);
    }
    // Integer millimes, never a float.
    expect(lines[1]).toContain(",16660,");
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
