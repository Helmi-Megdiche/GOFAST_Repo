import { expect, test } from "@playwright/test";
import type { Locale } from "@fastgo/i18n/locales";
import { noOverflow, text } from "./helpers";
import { main, money } from "./order-api";
import { openAt } from "./orders-fakes";
import { finishedOrder, recurringOf } from "./recurring-fakes";

/** CMD-11 in the app: repeat a finished order, then answer a day that waits. Fake data only. */

test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: new Date("2026-11-04T08:30:00Z") });
});

for (const locale of ["fr", "ar"] as const) {
  const words = (code: Locale) => text(code).recurring;

  test(`CMD-11 R205 ${locale}: a finished order is repeated and listed`, async ({ page }) => {
    const { api, order } = await finishedOrder(page, locale);
    await openAt(page, `/compte/commandes/${order.tracking_number}`, locale);
    await main(page)
      .getByRole("link", { name: words(locale).button, exact: true })
      .click();
    await main(page)
      .getByRole("checkbox", { name: words(locale).weekdays["1"], exact: true })
      .check();
    await main(page).locator('input[name="recurring-window"]').nth(2).check();
    await main(page).locator("#recurring-payment-cashPickup").check();
    await main(page).locator("#recurring-terms").check();
    await expect(main(page).getByTestId("day-total")).toContainText(money(12_750, locale));
    await main(page)
      .getByRole("button", { name: words(locale).new.activate, exact: true })
      .click();
    await expect(main(page)).toContainText(words(locale).list.created);
    const sent = api.calls.filter(
      (call) => call.method === "POST" && call.path === "/v1/recurring-orders",
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toMatchObject({
      source_order_id: order.id,
      weekdays: [1],
      pickup_start: "14:00",
      accepted_total_millimes: 12_750,
    });
  });
}

test("CMD-11 R205 from the orders list: a waiting day is ordered at today's price", async ({
  page,
}) => {
  const fr = text("fr").recurring;
  const { api } = await finishedOrder(page, "fr", [recurringOf()]);
  await openAt(page, "/compte/commandes", "fr");
  await page.getByRole("link", { name: fr.listLink, exact: true }).click();
  await main(page).getByRole("button", { name: fr.waiting.see, exact: true }).click();
  await expect(main(page).getByTestId("price-now")).toContainText(money(12_750, "fr"));
  await main(page).getByRole("button", { name: fr.waiting.order, exact: true }).click();
  await expect(main(page)).toContainText(fr.waiting.done);
  expect(api.calls.filter((call) => call.path.endsWith("/days/2026-11-04/order"))).toHaveLength(1);
});

test("CMD-11: the home tells of a waiting day and leads to it", async ({ page }) => {
  const fr = text("fr").recurring;
  await finishedOrder(page, "fr", [recurringOf()]);
  await openAt(page, "/", "fr");
  await page.getByRole("link", { name: fr.home.answer, exact: true }).click();
  await expect(main(page).getByRole("button", { name: fr.waiting.see, exact: true })).toBeVisible();
});

test("CMD-11: a failed read of the recurring orders leaves the home standing", async ({ page }) => {
  const fr = text("fr").recurring;
  const { api } = await finishedOrder(page, "fr");
  api.answers["GET /v1/recurring-orders"] = () => ({ status: 500, body: {} });
  await openAt(page, "/", "fr");
  await expect
    .poll(() => api.calls.filter((call) => call.path === "/v1/recurring-orders").length)
    .toBeGreaterThan(0);
  await expect(main(page).getByRole("textbox").or(main(page).getByRole("combobox"))).toBeVisible();
  await expect(page.getByRole("link", { name: fr.home.answer, exact: true })).toHaveCount(0);
});

test("CMD-11 R901: a wider system font makes no button of the list leave a 360 px screen", async ({
  page,
}) => {
  const fr = text("fr").recurring;
  await finishedOrder(page, "fr", [recurringOf()]);
  await openAt(page, "/compte/commandes/recurrentes", "fr");
  await expect(
    main(page).getByRole("button", { name: fr.list.skipNext, exact: true }),
  ).toBeVisible();
  // The same on every machine, whatever fonts it has.
  await page.addStyleTag({ content: "button { letter-spacing: 0.1em !important }" });
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
});
