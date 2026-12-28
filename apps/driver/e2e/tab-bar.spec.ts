import { expect, test, type Page } from "@playwright/test";
import {
  LOCALES,
  SAMI,
  axe,
  noChat,
  noOverflow,
  scaleText,
  signIn,
  text,
  wholePage,
  type LocaleCase,
} from "./helpers";

/** The bottom tab bar, at the normal and at Android's largest text size (WC10). */

test.skip(({ viewport }) => viewport?.width !== 360, "360 px only");

/** Every phone maker has its own font: the check runs with a wide one, the same on every machine. */
const WIDE_FONT =
  ":root{" +
  ["inter", "poppins", "arabic"]
    .map((name) => `--font-${name}:"DejaVu Sans",Verdana,system-ui!important;`)
    .join("") +
  "}";

const PAGES = [
  {
    name: "missions",
    open: async (page: Page, locale: LocaleCase) => {
      await signIn(page, locale.code);
      await noChat(page);
      await page.reload();
      await expect(page.getByRole("heading", { level: 1 })).toContainText(SAMI.firstName);
    },
  },
  {
    name: "profile",
    open: async (page: Page, locale: LocaleCase) => {
      await signIn(page, locale.code);
      await noChat(page);
      await page.getByRole("link", { name: text(locale.code).tabs.profile }).click();
      await expect(
        page.getByRole("list", { name: text(locale.code).vehicle.listLabel }),
      ).toBeVisible();
    },
  },
];

const tabBar = (page: Page, locale: LocaleCase) =>
  page.getByRole("navigation", { name: text(locale.code).tabs.label });

/** The box of each tab and of its label's text. */
const measure = (page: Page) =>
  page.locator("#main + nav a").evaluateAll((links) =>
    links.map((link) => {
      const range = document.createRange();
      const node = link.lastChild!;
      // A word on two lines gives two boxes.
      const broken = [...node.textContent!.matchAll(/\S+/g)].some((word) => {
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        return range.getClientRects().length > 1;
      });
      range.selectNodeContents(node);
      return {
        broken,
        text: link.textContent!,
        cell: link.getBoundingClientRect().toJSON() as DOMRect,
        label: range.getBoundingClientRect().toJSON() as DOMRect,
      };
    }),
  );

/** What does not fit in the tab bar, in words. */
async function misfits(page: Page) {
  const tabs = await measure(page);
  const found: string[] = [];
  tabs.forEach(({ text, cell, label, broken }, i) => {
    if (broken) found.push(`"${text}" is broken inside a word`);
    if (
      label.left < Math.max(cell.left, 0) - 0.5 ||
      label.right > Math.min(cell.right, 360) + 0.5 ||
      label.top < cell.top - 0.5 ||
      label.bottom > cell.bottom + 0.5
    )
      found.push(`"${text}" is cut`);
    if (cell.width < 89.5 || cell.height < 79.5) found.push(`"${text}" is a smaller target`);
    for (const other of tabs.slice(i + 1)) {
      const beside = label.top < other.label.bottom && other.label.top < label.bottom;
      const gap = Math.max(other.label.left - label.right, label.left - other.label.right);
      if (beside && gap < 4)
        found.push(`"${text}" and "${other.text}" are ${gap.toFixed(1)} px apart`);
    }
  });
  return found;
}

for (const locale of LOCALES) {
  test(`LIV-04 four tabs in one row at the normal text size (${locale.code})`, async ({ page }) => {
    await PAGES[0]!.open(page, locale);
    const tabs = await measure(page);
    expect(tabs.map(({ cell }) => [cell.width, cell.height, cell.top])).toEqual(
      Array(4).fill([90, 80, tabs[0]!.cell.top]),
    );
  });

  // In between: no name may take width from its neighbours' targets.
  test(`LIV-04 the tab bar with large text, 1.6 times (${locale.code})`, async ({ page }) => {
    await PAGES[0]!.open(page, locale);
    await page.addStyleTag({ content: WIDE_FONT });
    await scaleText(page, { times: 1.6 });
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await misfits(page)).toEqual([]);
  });

  for (const screen of PAGES)
    test(`LIV-04 the tab bar with the largest text, ${screen.name} (${locale.code})`, async ({
      page,
    }) => {
      await screen.open(page, locale);
      await page.addStyleTag({ content: WIDE_FONT });
      await scaleText(page);

      expect.soft(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect.soft(await misfits(page)).toEqual([]);
      // Each name stays whole for a screen reader.
      for (const name of Object.values(text(locale.code).tabs).filter(
        (value) => value !== text(locale.code).tabs.label,
      ))
        await expect(tabBar(page, locale).getByRole("link", { name, exact: true })).toBeVisible();

      // The bar stays at the bottom, and the end of the page scrolls clear of it.
      const bottom = () =>
        tabBar(page, locale).evaluate((nav) => nav.getBoundingClientRect().bottom - innerHeight);
      expect(await bottom()).toBe(0);
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      expect(await bottom()).toBe(0);
      const hidden = await page
        .locator("#main")
        .evaluate(
          (main) =>
            main.getBoundingClientRect().bottom -
            main.nextElementSibling!.getBoundingClientRect().top,
        );
      expect(hidden).toBeLessThanOrEqual(0.5);

      await wholePage(page);
      expect(await axe(page)).toEqual([]);
    });

  test(`LIV-04 the keyboard focus is never behind the bars, largest text (${locale.code})`, async ({
    page,
  }) => {
    await PAGES[1]!.open(page, locale);
    await scaleText(page);
    const controls = page.locator("#main").locator("a[href], button:enabled");
    await controls.first().focus();
    const hidden: string[] = [];
    for (let i = 1; i < (await controls.count()); i++) {
      await page.keyboard.press("Tab");
      const behind = await page.evaluate(() => {
        const { top, bottom } = document.activeElement!.getBoundingClientRect();
        const header = document.querySelector("header")!.getBoundingClientRect();
        const bar = document.querySelector("#main + nav")!.getBoundingClientRect();
        // Taller than the space between the bars: its start is what must show.
        const room = bar.top - header.bottom;
        return top < header.bottom - 0.5 || (bottom - top <= room && bottom > bar.top + 0.5)
          ? document.activeElement!.textContent!
          : null;
      });
      if (behind !== null) hidden.push(behind);
    }
    expect(hidden).toEqual([]);
  });

  // A tap scrolls nothing: the next screen would open part-way down, its first links under the header.
  test(`LIV-04 a tap near the tab bar leaves the page in place (${locale.code})`, async ({
    page,
  }) => {
    await signIn(page, locale.code);
    await noChat(page);
    // The button is in the room kept for the tab bar, and the page is longer than the screen, as with a bigger font.
    await page.addStyleTag({ content: "#main{padding-bottom:120px}" });
    const button = page.getByRole("button", { name: text(locale.code).home.goOn });
    expect(
      await button.evaluate(
        (element) =>
          innerHeight - element.getBoundingClientRect().bottom < 200 &&
          document.documentElement.scrollHeight > innerHeight,
      ),
    ).toBe(true);
    await button.tap();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      text(locale.code).missions.header,
    );
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  });

  for (const times of [1, 2])
    test(`LIV-04 the page stays in place when a tab takes the focus, text ${times} times (${locale.code})`, async ({
      page,
    }) => {
      await PAGES[1]!.open(page, locale);
      if (times > 1) await scaleText(page, { times });
      await page.evaluate(() => window.scrollTo(0, 0));
      const tabs = page.locator("#main + nav a");
      const moved: number[] = [];
      await tabs.first().focus();
      for (let i = 0; i < (await tabs.count()); i++) {
        if (i > 0) await page.keyboard.press("Tab");
        await expect(tabs.nth(i)).toBeFocused();
        moved.push(await page.evaluate(() => window.scrollY));
      }
      expect(moved).toEqual([0, 0, 0, 0]);
    });
}
