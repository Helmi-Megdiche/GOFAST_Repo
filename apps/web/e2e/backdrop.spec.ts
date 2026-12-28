import type { Page } from "@playwright/test";
import { axe, openForm } from "./helpers";
import { expect, test } from "./texts";

// BG1: the moving background of the website (src/app/backdrop.css). Contrasts: packages/ui/src/styles/contrast.test.ts.

/** The state of every animation of the background, and what each one changes. */
const moving = (page: Page) =>
  page.evaluate(() =>
    document
      .getAnimations()
      .filter((a) => (a.effect as KeyframeEffect).target?.closest(".bk"))
      .map((a) => ({
        state: a.playState,
        endless: a.effect!.getTiming().iterations === Infinity,
        changes: (a.effect as KeyframeEffect)
          .getKeyframes()
          .flatMap((frame) => Object.keys(frame))
          .filter((key) => !["offset", "computedOffset", "easing", "composite"].includes(key)),
      })),
  );
const states = async (page: Page) => [...new Set((await moving(page)).map((a) => a.state))];
const stop = (page: Page) => page.getByRole("checkbox", { name: "Arrêter l'animation" });

for (const [width, count] of [
  [1440, 6],
  [360, 4],
] as const)
  test(`BG1 at ${width}px only transform and opacity move, behind the page, with no scroll`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/fr/commercants");
    const all = await moving(page);
    expect(all).toHaveLength(count);
    expect([...new Set(all.flatMap((a) => a.changes))].sort()).toEqual(["opacity", "transform"]);
    const seen = await page.evaluate(() => ({
      hidden: document.querySelector(".bk")!.getAttribute("aria-hidden"),
      scroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    expect(seen).toEqual({ hidden: "true", scroll: 0 });
  });

test("BG1 the visitor stops it, it stays stopped on the next page, and it starts again", async ({
  page,
}) => {
  await page.goto("/fr/aide");
  expect(await states(page)).toEqual(["running"]);
  await stop(page).check();
  expect(await states(page)).toEqual(["paused"]);
  // A change of language makes a new <html> without a new page.
  await page.getByRole("banner").getByRole("link", { name: "EN", exact: true }).first().click();
  await expect(page).toHaveURL(/\/en\/aide$/);
  await expect(page.getByRole("checkbox", { name: /animation/i })).toBeChecked();
  expect(await states(page)).toEqual(["paused"]);
  await page.goto("/fr");
  await expect(stop(page)).toBeChecked();
  expect(await states(page)).toEqual(["paused"]);
  // The dot of the home map obeys the same control.
  const dot = () =>
    page.locator(".hz-dot").evaluate((el) => getComputedStyle(el).animationPlayState);
  expect(await dot()).toBe("paused");
  await stop(page).uncheck();
  expect(await states(page)).toEqual(["running"]);
  expect(await dot()).toBe("running");
});

test("BG1 it does not start without JavaScript, where nothing could stop it", async ({
  browser,
}) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto("/fr/aide");
  await expect(page.locator(".bk-warm")).toHaveCSS("animation-name", "none");
  await expect(stop(page)).toBeHidden();
  await context.close();
});

test("BG1 it is still for a visitor who asked for less motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/fr/aide");
  expect(await moving(page)).toEqual([]);
  await expect(stop(page)).toBeHidden();
});

for (const path of ["/fr/connexion", "/fr/commander/expediteur"])
  test(`BG1 ${path}: no lights, and the glows settle once`, async ({ page }) => {
    await page.goto(path);
    const all = await moving(page);
    expect(all.filter((a) => a.endless)).toEqual([]);
    expect(all.length).toBeLessThanOrEqual(2);
  });

test("BG1 it waits while somebody types", async ({ page }) => {
  await openForm(page, "/fr/contact");
  expect(await states(page)).toEqual(["running"]);
  await page.locator("main textarea").focus();
  expect(await states(page)).toEqual(["paused"]);
});

test("BG1 the recipient link has the stop control too, axe", async ({ page }) => {
  await page.goto("/fr/d/Fx7kM2qPzR9tLw3NvB8cYa");
  await expect(stop(page)).toBeVisible();
  expect(await axe(page)).toEqual([]);
});

test("BG1 the shared check finds a text on the background in a colour that has no limit there", async ({
  page,
}) => {
  await page.goto("/fr/aide");
  await page.evaluate(() => {
    const text = Object.assign(document.createElement("p"), { textContent: "Sans limite" });
    text.style.color = "var(--fg-info-dark)";
    document.querySelector("footer")!.before(text);
  });
  expect((await axe(page)).map((finding) => finding.id)).toContain("text-on-the-background");
});
