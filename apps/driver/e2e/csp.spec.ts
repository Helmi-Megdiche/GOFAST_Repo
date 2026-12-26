import { expect, test, type Page } from "@playwright/test";
import { code128 } from "@fastgo/domain";
import { FIXTURE_MISSIONS } from "../src/lib/data/fixtures/missions";
import { goOnDuty, noChat, putMissions, signIn, text, typePin } from "./helpers";
import { FIRST, createFakeStack } from "./fake-stack";

// #650: the app under the Content-Security-Policy of the driver image (csp.caddy; vite.config.ts and fake-stack.ts send it).

/** Every blocked resource of the page. Call before the first goto. */
async function watch(page: Page): Promise<string[]> {
  const found: string[] = [];
  page.on("console", (message) => {
    if (/Content Security Policy/i.test(message.text())) found.push(message.text());
  });
  return found;
}

test("#650 the page has the policy, the theme script runs before the app, no violation", async ({
  page,
}) => {
  const violations = await watch(page);
  await page.emulateMedia({ colorScheme: "dark" });
  // The app itself does not load: only the inline script can set the theme.
  await page.route("**/assets/*.js", (route) => route.abort());
  const response = await page.goto("/fr/connexion");
  expect(response!.headers()["content-security-policy"]).toContain("script-src 'self' 'wasm-");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(violations).toEqual([]);
});

test("#650 the camera reads a label with its wasm, no violation", async ({ page }) => {
  const violations = await watch(page);
  const mission = { ...FIXTURE_MISSIONS[0]!, id: "p1", status: "arrived" };
  const barcode = mission.items[0]!.barcode;
  await page.addInitScript(
    (widths) => {
      navigator.mediaDevices.getUserMedia = async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 1280;
        canvas.height = 720;
        const ink = canvas.getContext("2d") as CanvasRenderingContext2D;
        const draw = () => {
          ink.fillStyle = "white";
          ink.fillRect(0, 0, 1280, 720);
          ink.fillStyle = "black";
          let x = 100;
          widths.forEach((width, index) => {
            if (index % 2 === 0) ink.fillRect(x, 200, width * 4, 300);
            x += width * 4;
          });
        };
        draw();
        setInterval(draw, 100);
        return canvas.captureStream(10);
      };
    },
    [...code128(barcode)],
  );
  await signIn(page, "fr");
  await putMissions(page, { p1: mission });
  await noChat(page);
  await goOnDuty(page, "fr");
  await page.getByRole("article").getByRole("link").first().click();
  await page.getByRole("link", { name: text("fr").pickup.scan }).click();
  await expect(page.getByText(text("fr").scan.added)).toBeVisible({ timeout: 20_000 });
  expect(violations).toEqual([]);
});

test("#650 an inline script or handler put in the page does not run", async ({ page }) => {
  const violations = await watch(page);
  await page.goto("/fr/connexion");
  await page.evaluate(() => {
    const script = document.createElement("script");
    script.textContent = "window.__injected = true";
    document.body.append(script);
    const image = document.createElement("img");
    image.setAttribute("onerror", "window.__injected = true");
    image.src = "/brand/none.png";
    document.body.append(image);
  });
  await expect.poll(() => violations.length).toBeGreaterThanOrEqual(2);
  expect(await page.evaluate(() => "__injected" in window)).toBe(false);
});

test("#650 the API build: sign-in, worker and live channel, no violation", async ({ page }) => {
  const stack = await createFakeStack();
  try {
    const violations = await watch(page);
    const live = page.waitForEvent("websocket");
    await page.addInitScript(() => localStorage.setItem("fg.driver.permissionsSeen", "1"));
    await page.goto(`${stack.url}/fr/connexion`);
    await typePin(page, FIRST.pin);
    await expect(page.getByText(FIRST.trackingCode).first()).toBeVisible();
    expect((await live).url()).toContain("/v1/live");
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    expect(violations).toEqual([]);
  } finally {
    await stack.stop();
  }
});
