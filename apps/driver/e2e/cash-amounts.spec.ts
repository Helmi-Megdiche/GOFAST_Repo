import { expect, test, type Page } from "@playwright/test";
import { DELIVERY_PARCEL_COD, FIXTURE_DELIVERY_COD } from "../src/lib/data/fixtures/missions";
import { LOCALES, devCash, goOnDuty, putMissions, signIn, text, type LocaleCase } from "./helpers";

/** AL12, AL16 and AL17: the big amounts, at their mockup size and under Android's largest text (WC5). */

/** Seven digits, the widest amount the screens have to hold: 1 180,000 TND. */
const AMOUNT = 1_180_000;
const CODE_COD = "1593";

async function openAl12(page: Page, locale: LocaleCase, amount: number) {
  await signIn(page, locale.code);
  await putMissions(page, {
    "mis-cod": { ...FIXTURE_DELIVERY_COD, status: "arrived", cashMillimes: amount },
  });
  await goOnDuty(page, locale.code);
  await page.goto(`/${locale.code}/missions/mis-cod/remise/${DELIVERY_PARCEL_COD}`);
  for (const digit of CODE_COD)
    await page.getByRole("button", { name: digit, exact: true }).click();
  await page.getByRole("button", { name: text(locale.code).code.submit }).click();
}

async function openAl16(page: Page, locale: LocaleCase, amount: number) {
  await signIn(page, locale.code);
  await page
    .getByRole("navigation", { name: text(locale.code).tabs.label })
    .getByRole("link", { name: text(locale.code).tabs.cash })
    .click();
  expect(await devCash(page, { method: "addLine", args: [amount, "delivery"] })).toBe(true);
  await page.reload();
}

async function openAl17(page: Page, locale: LocaleCase, amount: number) {
  await openAl16(page, locale, amount);
  await page.getByRole("link", { name: text(locale.code).cash.handover }).click();
  await page.getByRole("button", { name: text(locale.code).handover.declare }).click();
}

const SCREENS = [
  { name: "LIV-08 AL12", testId: "expected", size: 40, open: openAl12 },
  { name: "LIV-09 AL16", testId: "cash-total", size: 36, open: openAl16 },
  { name: "LIV-09 AL17", testId: "declared", size: 44, open: openAl17 },
];

/**
 * Android's text size multiplies every font size and line height (as in apps/client/e2e/phone-display.spec.ts). The spans inside the
 * amount's fitting box are left to inherit: a fixed size there would not follow the box, as a percentage does on a phone.
 */
const doubleText = (page: Page, testId: string) =>
  page.evaluate((id) => {
    const elements = [
      ...document.querySelectorAll<HTMLElement>(`body, body *:not([data-testid="${id}"] > span *)`),
    ];
    const read = elements.map((element) => {
      const style = getComputedStyle(element);
      return [parseFloat(style.fontSize), parseFloat(style.lineHeight)] as const;
    });
    elements.forEach((element, i) => {
      const [size, line] = read[i]!;
      element.style.fontSize = `${size * 2}px`;
      // NaN is "normal", which follows the font size by itself.
      if (!Number.isNaN(line)) element.style.lineHeight = `${line * 2}px`;
    });
  }, testId);

/** What does not fit around the amount, in words. */
const misfits = (page: Page, testId: string) =>
  page.getByTestId(testId).evaluate((box) => {
    const found: string[] = [];
    const range = document.createRange();
    range.selectNodeContents(box);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0);
    const middles = rects.map((r) => r.top + r.height / 2);
    const half = parseFloat(getComputedStyle(box.firstElementChild!).fontSize) / 2;
    if (Math.max(...middles) - Math.min(...middles) > half)
      found.push("the amount is on more than one line");
    const { left, right } = box.getBoundingClientRect();
    const width = document.documentElement.clientWidth;
    if (
      rects.some((r) => r.left < Math.max(left, 0) - 0.5 || r.right > Math.min(right, width) + 0.5)
    )
      found.push("the amount overflows");
    // The other amounts and the buttons stay inside their own box: the start of a cut amount reads as another amount.
    for (const element of document.querySelectorAll<HTMLElement>(
      "#main b, #main button, #main a",
    )) {
      const text = document.createRange();
      text.selectNodeContents(element);
      const around = (
        element.matches("b") ? element.parentElement! : element
      ).getBoundingClientRect();
      const own = text.getBoundingClientRect();
      if (own.left < around.left - 0.5 || own.right > around.right + 0.5)
        found.push(`"${element.textContent}" is cut`);
    }
    const page = document.documentElement.scrollWidth;
    if (page > width) found.push(`the page is ${page} px wide`);
    return found;
  });

const fontSize = (page: Page, selector: string) =>
  page.locator(selector).evaluate((element) => parseFloat(getComputedStyle(element).fontSize));

for (const locale of LOCALES.filter(({ code }) => code !== "en")) {
  for (const screen of SCREENS) {
    const box = `[data-testid="${screen.testId}"]`;

    test(`${screen.name} the amount is ${screen.size} px at normal text (${locale.code})`, async ({
      page,
    }) => {
      await screen.open(page, locale, 48_500);
      await expect(page.locator(box)).toContainText("48");
      expect(await fontSize(page, box)).toBe(screen.size);
      expect(await fontSize(page, `${box} [dir="ltr"]`)).toBe(screen.size);
    });

    test(`${screen.name} a seven-digit amount stays on one line at the largest text (${locale.code})`, async ({
      page,
    }) => {
      await screen.open(page, locale, AMOUNT);
      await expect(page.locator(box)).toContainText("180");

      await doubleText(page, screen.testId);
      // The tab bar at this size is a separate matter.
      await page.addStyleTag({ content: "nav { display: none !important }" });
      await expect.poll(() => misfits(page, screen.testId)).toEqual([]);
      // Shrunk only as far as needed: the amount still fills its block.
      const filled = await page.locator(box).evaluate((element) => {
        const inner = element.firstElementChild as HTMLElement;
        return inner.offsetWidth / element.clientWidth;
      });
      expect(filled).toBeGreaterThan(0.9);
    });
  }
}
