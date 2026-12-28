import { expect, test, type Page } from "@playwright/test";
import { CASH_GAP, ITEMS } from "./cash-fixtures";
import { LOCALES, fakeApi, me } from "./helpers";

// DR27 A22: what every list of the back office shares, seen on the cash list beside its open panel (the narrowest table of a laptop).

const LAPTOP = { width: 1280, height: 800 };

async function openCash(page: Page, locale: string) {
  await page.setViewportSize(LAPTOP);
  await fakeApi(page, {
    me: me("accountant"),
    cash: { status: 200, body: { items: ITEMS, next_cursor: null } },
  });
  await page.goto(`/${locale}/caisses?caisse=${CASH_GAP}`);
  await expect(page.locator("main aside h2")).toBeVisible();
  return page.locator("main table");
}

for (const locale of LOCALES) {
  test(`DR27 A22 at 1280px in ${locale.code}: a table and not cards, rows of 44 px, each cell under its header`, async ({
    page,
  }) => {
    const table = await openCash(page, locale.code);
    const rows = table.locator("tbody tr");
    await expect(rows).toHaveCount(ITEMS.length);
    const seen = await table.evaluate((t: HTMLTableElement) => {
      const lefts = (row: HTMLTableRowElement) =>
        [...row.cells].map((cell) => Math.round(cell.getBoundingClientRect().left));
      return {
        display: getComputedStyle(t).display,
        head: lefts(t.tHead!.rows[0]!),
        rows: [...t.tBodies[0]!.rows].map((row) => ({
          lefts: lefts(row),
          height: Math.round(row.getBoundingClientRect().height),
        })),
      };
    });
    expect(seen.display).toBe("table");
    for (const row of seen.rows) {
      // A red bar drawn on the row itself becomes one more cell and moves the others.
      expect(row.lefts).toEqual(seen.head);
      expect(row.height).toBeLessThanOrEqual(45);
    }
  });
}

test("DR27 A22 red is a bar and a badge, never the whole row", async ({ page }) => {
  const table = await openCash(page, "fr");
  const gap = table.locator("tbody tr").filter({ hasText: "Walid M." });
  await expect(gap.locator("td").first()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const bar = await gap
    .locator("td")
    .first()
    .evaluate((cell) => getComputedStyle(cell, "::before").width);
  expect(bar).toBe("3px");
});

test("DR27 A22 the header stays at the top of the window in a long list", async ({ page }) => {
  const table = await openCash(page, "fr");
  await page.setViewportSize({ width: 1280, height: 200 });
  const last = table.locator("tbody tr").last();
  await last.evaluate((row) => row.scrollIntoView({ block: "end" }));
  await expect.poll(() => table.evaluate((t) => t.getBoundingClientRect().top)).toBeLessThan(0);
  await expect
    .poll(async () => Math.round((await table.locator("th").first().boundingBox())!.y))
    .toBe(0);
});
