import { isBrowserErrorReport } from "@fastgo/domain";
import { expect, test } from "./contract";
import { watchCspViolations } from "./helpers";

// #32: an error in the browser is one report to our own origin, under the page's content policy.

test("#32 a thrown error makes exactly one report, with no address and no name", async ({
  page,
}) => {
  const violations = watchCspViolations(page);
  const reports: unknown[] = [];
  await page.route("**/v1/**", (route) => {
    const request = route.request();
    if (new URL(request.url()).pathname !== "/v1/client-errors")
      return route.fulfill({
        status: 401,
        json: {},
        headers: { "x-fg-off-contract": "no session" },
      });
    reports.push(request.postDataJSON());
    return route.fulfill({ status: 204 });
  });
  // A script of our own origin that throws twice.
  await page.route("**/e2e-boom.js", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: "const boom = () => { undefined.price }; setTimeout(boom); setTimeout(boom, 20);",
    }),
  );
  await page.goto("/fr/contact?name=Fatma");
  await expect(page.locator("main h1")).toBeVisible();
  await page.addScriptTag({ url: "/e2e-boom.js" });
  await expect.poll(() => reports.length).toBe(1);
  await page.waitForTimeout(200);
  expect(reports).toHaveLength(1);
  expect(isBrowserErrorReport(reports[0])).toBe(true);
  expect(reports[0]).toMatchObject({ app: "web", name: "TypeError", where: "/contact" });
  expect(JSON.stringify(reports[0])).not.toContain("Fatma");
  expect(violations).toEqual([]);
});
