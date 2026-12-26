import { expect, test, type Page } from "@playwright/test";
import { LOCALES, type LocaleCase } from "./helpers";
import { SCREENS } from "./screen-list";

// APP-01: what the phone does to every screen: its clock over the top of the page, and its text size.
const FACTORS = [1.3, 1.6, 2];
const INSET = 32;
const WIDTH = 360;
const TABS = [
  "home-signed-out",
  "home",
  "home-orders",
  "account-signed-out",
  "account",
  "orders-list",
  "invoices-signed-out",
  "invoices",
];
const STEPS = [
  "order-sender",
  "order-recipient",
  "order-parcel",
  "order-service",
  "order-review",
  "order-review-errors",
];
const RECURRING = ["recurring-list", "recurring-new"];
const CLOSING = ["account-close", "account-close-refused"];
const MUST_SCROLL = ["home", "home-orders", ...STEPS];

test.skip(({ viewport }) => viewport?.width !== 360, "360 px only");

/**
 * Android's WebView multiplies every font size and line height by the phone's text size; px and rem lengths stay. The same here,
 * from the sizes the page has without it, so it can run again for another size or after a screen changed.
 */
async function textSize(page: Page, factor: number) {
  await page.evaluate((times) => {
    const elements = [...document.querySelectorAll<HTMLElement>("body, body *")];
    for (const element of elements) {
      if (element.dataset.textSize === undefined) continue;
      const [size, line] = JSON.parse(element.dataset.textSize) as [string, string];
      element.style.fontSize = size;
      element.style.lineHeight = line;
    }
    const read = elements.map((element) => {
      const style = getComputedStyle(element);
      return [parseFloat(style.fontSize), parseFloat(style.lineHeight)] as const;
    });
    elements.forEach((element, i) => {
      const [size, line] = read[i]!;
      element.dataset.textSize ??= JSON.stringify([
        element.style.fontSize,
        element.style.lineHeight,
      ]);
      element.style.fontSize = `${size * times}px`;
      // NaN is "normal", which follows the font size by itself.
      if (!Number.isNaN(line)) element.style.lineHeight = `${line * times}px`;
    });
  }, factor);
}

/** What does not fit at this text size, in words. */
const misfits = (page: Page, step: boolean) =>
  page.evaluate(
    ({ width, step }) => {
      const found: string[] = [];
      const page = document.documentElement;
      if (page.scrollWidth > width) found.push(`the page is ${page.scrollWidth} px wide`);

      const labels = [...document.querySelectorAll<HTMLElement>("#main + nav a")].map((link) => {
        const range = document.createRange();
        range.selectNodeContents([...link.childNodes].at(-1)!);
        return {
          text: link.textContent,
          link: link.getBoundingClientRect(),
          box: range.getBoundingClientRect(),
        };
      });
      labels.forEach(({ text, link, box }, i) => {
        if (
          box.left < Math.max(link.left, 0) - 0.5 ||
          box.right > Math.min(link.right, width) + 0.5 ||
          box.top < link.top - 0.5 ||
          box.bottom > Math.min(link.bottom, innerHeight) + 0.5
        )
          found.push(`the tab "${text}" is cut`);
        for (const other of labels.slice(i + 1))
          if (
            box.left < other.box.right + 4 &&
            other.box.left < box.right + 4 &&
            box.top < other.box.bottom - 0.5 &&
            other.box.top < box.bottom - 0.5
          )
            found.push(`the tabs "${text}" and "${other.text}" touch`);
      });

      // The shared buttons: none may spill out of its own box.
      for (const button of document.querySelectorAll<HTMLElement>(
        '[class*="whitespace-nowrap"]:is(a, button)',
      ))
        if (
          button.scrollHeight > button.clientHeight + 1 ||
          button.scrollWidth > button.clientWidth + 1
        )
          found.push(`"${button.textContent}" spills out of its button`);

      if (step) {
        const button = [...document.querySelectorAll("[data-app-bar] button")].at(-1);
        const box = button?.getBoundingClientRect();
        if (!box) found.push("no button in the bottom bar");
        else if (box.left < 0 || box.right > width || box.top < 0 || box.bottom > innerHeight + 0.5)
          found.push("the bottom bar's button is outside the screen");
      }
      return found;
    },
    { width: WIDTH, step },
  );

/** The pixels where the phone draws its clock. */
const underClock = (page: Page) =>
  page.screenshot({ clip: { x: 0, y: 0, width: WIDTH, height: INSET }, animations: "disabled" });

async function open(page: Page, screen: (typeof SCREENS)[number], locale: LocaleCase) {
  // The order's "choose in my contacts" button shows where the device has a picker.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "contacts", { value: { select: async () => [] } });
  });
  await screen.open(page, locale);
}

async function checkClock(page: Page, name: string) {
  await page.setViewportSize({ width: WIDTH, height: 480 });
  await page.evaluate((inset) => {
    document.documentElement.style.setProperty("--safe-area-inset-top", `${inset}px`);
    window.scrollTo(0, 0);
  }, INSET);
  const before = await underClock(page);
  const scrolled = await page.evaluate(() => {
    window.scrollTo(0, document.documentElement.scrollHeight);
    return window.scrollY;
  });
  if (MUST_SCROLL.includes(name)) expect(scrolled, "the screen scrolls").toBeGreaterThan(INSET);
  expect.soft((await underClock(page)).equals(before), "nothing shows under the clock").toBe(true);
  await page.evaluate(() => window.scrollTo(0, 0));
}

/** Every phone maker has its own font: the check runs with a wide one, the same on every machine. */
const WIDE_FONT =
  ":root{" +
  ["inter", "poppins", "arabic"]
    .map((name) => `--font-${name}:"DejaVu Sans",Verdana,system-ui!important;`)
    .join("") +
  "}";

async function checkTextSizes(page: Page, name: string) {
  await page.addStyleTag({ content: WIDE_FONT });
  await page.setViewportSize({ width: WIDTH, height: 740 });
  for (const factor of FACTORS) {
    await textSize(page, factor);
    expect.soft(await misfits(page, STEPS.includes(name)), `text size ${factor}`).toEqual([]);
  }
}

for (const screen of SCREENS) {
  test(`APP-01 ${screen.name} under the clock and with large text`, async ({ page }) => {
    await open(page, screen, LOCALES[0]);
    await checkClock(page, screen.name);
    await checkTextSizes(page, screen.name);
  });
}

for (const locale of LOCALES.filter(({ code }) => code !== "fr"))
  for (const screen of SCREENS.filter(({ name }) =>
    [...TABS, ...STEPS, ...RECURRING, ...CLOSING].includes(name),
  ))
    test(`APP-01 ${screen.name} with large text in ${locale.code}`, async ({ page }) => {
      await open(page, screen, locale);
      await checkTextSizes(page, screen.name);
    });

test("APP-01 the four tabs are one row of equal tabs at the normal text size", async ({ page }) => {
  for (const locale of LOCALES) {
    await open(
      page,
      SCREENS.find(({ name }) => name === "home-signed-out")!,
      locale,
    );
    const boxes = await page.locator("#main + nav a").evaluateAll((links) =>
      links.map((link) => {
        const { top, width, height } = link.getBoundingClientRect();
        return { top, width: Math.round(width), height };
      }),
    );
    expect(boxes).toEqual(Array(4).fill({ top: boxes[0]!.top, width: 90, height: 72 }));
  }
});
