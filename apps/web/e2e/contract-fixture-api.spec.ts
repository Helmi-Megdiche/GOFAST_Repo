import type { Page } from "@playwright/test";
import { expect, offContract, test } from "./contract";

/**
 * RV-12 (#183): the contract fixture itself. test.fail() inverts the result: these tests pass only
 * when the fixture reports the off-contract answer.
 */

const answer = (page: Page, status: number, headers?: Record<string, string>) =>
  page.route("**/v1/**", (route) =>
    route.fulfill({ status, contentType: "application/json", body: "{}", headers }),
  );

const call = (page: Page) => page.evaluate(() => fetch("/v1/no-such-route").then((r) => r.status));

test.describe("RV-12 contract fixture", () => {
  test("fails the test on an answer the contract does not allow", async ({ page }) => {
    test.fail();
    await page.goto("/fr/dev/ui");
    await answer(page, 501);
    expect(await call(page)).toBe(501);
  });

  test("fails the test on an answer given to a second tab", async ({ page }) => {
    test.fail();
    await page.goto("/fr/dev/ui");
    const other = await page.context().newPage();
    await other.goto("/fr/dev/ui");
    await answer(other, 501);
    expect(await call(other)).toBe(501);
  });

  test("lets an answer marked offContract through", async ({ page }) => {
    await page.goto("/fr/dev/ui");
    await answer(page, 501, offContract("RV-12: sent on purpose"));
    expect(await call(page)).toBe(501);
  });
});
