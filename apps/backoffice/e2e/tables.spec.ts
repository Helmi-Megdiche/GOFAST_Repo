import { expect, test, type Page } from "@playwright/test";
import { CASH_GAP, ITEMS } from "./cash-fixtures";
import { LOCALES, fakeApi, me } from "./helpers";

// DR27 A22: what every list of the back office shares, seen on the cash list beside its open panel (the narrowest table of a laptop).

// A window of 1280 px whose scroll bar takes 17 px (Windows): the test browser draws none.
const LAPTOP = { width: 1263, height: 800 };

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
    await expect(page.locator("[data-fits] table")).toBeVisible();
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

for (const locale of LOCALES)
  test(`DR27 A22 red is a bar at the start of the row, never the whole row, in ${locale.code}`, async ({
    page,
  }) => {
    const table = await openCash(page, locale.code);
    const gap = table.locator("tbody tr").filter({ hasText: "Walid M." });
    await expect(gap.locator("td").first()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const bar = await gap
      .locator("td")
      .first()
      .evaluate((cell) => {
        const style = getComputedStyle(cell, "::before");
        return {
          width: style.width,
          side: style.right === "0px" ? "right" : style.left === "0px" ? "left" : "none",
          full: parseFloat(style.height) >= cell.clientHeight - 1,
        };
      });
    expect(bar).toEqual({
      width: "3px",
      side: locale.dir === "rtl" ? "right" : "left",
      full: true,
    });
  });

test("DR27 A22 the header stays under the top bar in a long list", async ({ page }) => {
  const table = await openCash(page, "fr");
  // As wide as its place: only then can the header stay.
  await expect(page.locator("[data-fits] table")).toBeVisible();
  await page.setViewportSize({ ...LAPTOP, height: 200 });
  const last = table.locator("tbody tr").last();
  await last.evaluate((row) => row.scrollIntoView({ block: "end" }));
  await expect.poll(() => table.evaluate((t) => t.getBoundingClientRect().top)).toBeLessThan(0);
  const bar = page.locator("header").filter({ has: page.getByRole("link", { name: /^Alertes/ }) });
  const { y, height } = (await bar.boundingBox())!;
  expect(y).toBe(0);
  await expect
    .poll(async () => Math.round((await table.locator("th").first().boundingBox())!.y))
    .toBe(height);
});

test("A22 WCAG 2.4.11: a link reached with Shift+Tab is never under the header", async ({
  page,
}) => {
  const table = await openCash(page, "fr");
  await page.setViewportSize({ ...LAPTOP, height: 200 });
  const links = table.locator("tbody").locator("a, button");
  await links.last().focus();
  for (let i = (await links.count()) - 1; i > 0; i--) {
    await page.keyboard.press("Shift+Tab");
    const seen = await page.evaluate(() => {
      const box = document.activeElement!.getBoundingClientRect();
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + 2);
      return document.activeElement!.contains(top);
    });
    expect(seen).toBe(true);
  }
});
