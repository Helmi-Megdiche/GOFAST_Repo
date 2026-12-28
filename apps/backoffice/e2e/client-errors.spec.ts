import { expect, test, type Page } from "@playwright/test";
import { isBrowserErrorReport } from "@fastgo/domain";
import { fakeApi, me, watchCsp } from "./helpers";

// #32: an error in the browser is one report to our own origin, under the page's content policy.

const fake = (page: Page, over: Parameters<typeof fakeApi>[1] = {}) =>
  fakeApi(page, {
    me: me("accountant"),
    handlers: [(call) => (call.path === "/v1/client-errors" ? { status: 204 } : undefined)],
    ...over,
  });
const reports = (api: Awaited<ReturnType<typeof fakeApi>>) =>
  api.calls.filter((call) => call.path === "/v1/client-errors").map((call) => call.body);

test("#32 a thrown error makes exactly one report", async ({ page }) => {
  const violations = await watchCsp(page);
  const api = await fake(page);
  await page.route("**/e2e-boom.js", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: "const boom = () => { undefined.price }; setTimeout(boom); setTimeout(boom, 20);",
    }),
  );
  await page.goto("/fr/caisses");
  await expect(page.locator("main h1")).toBeVisible();
  await page.addScriptTag({ url: "/e2e-boom.js" });
  await expect.poll(() => reports(api).length).toBe(1);
  await page.waitForTimeout(200);
  expect(reports(api)).toHaveLength(1);
  expect(isBrowserErrorReport(reports(api)[0])).toBe(true);
  expect(reports(api)[0]).toMatchObject({
    app: "backoffice",
    name: "TypeError",
    where: "/caisses",
  });
  expect(violations).toEqual([]);
});

// Next 16 catches a render error in its own error page: it must still reach the reporter in a production build.
test("#32 an error while a screen renders is reported too", async ({ page }) => {
  const violations = await watchCsp(page);
  // An answer without its list: the screen cannot render it.
  const api = await fake(page, { cash: { status: 200, body: {} } });
  await page.goto("/fr/caisses");
  await expect.poll(() => reports(api).length).toBe(1);
  expect(isBrowserErrorReport(reports(api)[0])).toBe(true);
  expect(reports(api)[0]).toMatchObject({
    app: "backoffice",
    name: "TypeError",
    message: expect.stringMatching(/^Cannot read properties of undefined/),
    where: "/caisses",
  });
  expect(violations).toEqual([]);
});
