import { expect, test } from "@playwright/test";
import { isBrowserErrorReport } from "@fastgo/domain";
import { createFakeStack } from "./fake-stack";

// #32: the API build reports an error of the app to its own origin (the mock build sends nothing).

test("#32 a thrown error makes exactly one report, under the policy", async ({ page }) => {
  const stack = await createFakeStack();
  try {
    // Without a service worker: the page route below must see the script's request.
    await page.addInitScript(() => {
      delete (Navigator.prototype as { serviceWorker?: unknown }).serviceWorker;
    });
    const violations: string[] = [];
    page.on("console", (message) => {
      if (/Content Security Policy/i.test(message.text())) violations.push(message.text());
    });
    await page.route("**/e2e-boom.js", (route) =>
      route.fulfill({
        contentType: "text/javascript",
        body: "const boom = () => { undefined.price }; setTimeout(boom); setTimeout(boom, 20);",
      }),
    );
    const reports = () => stack.writes.filter((write) => write.path === "/v1/client-errors");
    await page.goto(`${stack.url}/fr/connexion`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.addScriptTag({ url: "/e2e-boom.js" });
    await expect.poll(() => reports().length).toBe(1);
    await page.waitForTimeout(200);
    expect(reports()).toHaveLength(1);
    expect(isBrowserErrorReport(reports()[0]!.body)).toBe(true);
    expect(reports()[0]!.body).toMatchObject({ app: "driver", where: "/connexion" });
    expect(violations).toEqual([]);
    expect(stack.problems).toEqual([]);
  } finally {
    await stack.stop();
  }
});
