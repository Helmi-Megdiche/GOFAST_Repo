import { expect, test } from "@playwright/test";
import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n/locales";
import { text } from "./helpers";
import { main, money, next, onStep, ZONES } from "./order-api";
import { delivered, openAt, ordersApi } from "./orders-fakes";

/** CMD-11 in the app: a finished order starts a new one, on the offers and at today's price. Fake data only. */

const copy: components["schemas"]["OrderCopy"] = {
  sender: {
    name: "Amel B.",
    phone: "+21650000000",
    address: {
      text: "Avenue Habib Bourguiba",
      landmark: "",
      pin: null,
      zone_id: ZONES.tunis,
    },
  },
  recipient: {
    name: "Youssef T.",
    phone: "+21622000000",
    address: { text: "Rue Ibn Khaldoun", landmark: "", pin: null, zone_id: ZONES.marsa },
    instructions: "",
    sms_locale: "fr",
  },
  parcel: {
    type: "small",
    parcels: [{ weight_g: 2500 }],
    content: "Livres",
    declared_value_millimes: null,
    fragile: false,
    packaging: false,
    cod_millimes: [0],
  },
  service: "standard",
};

async function finished(page: Parameters<typeof ordersApi>[0], locale: Locale) {
  const order = delivered();
  const api = await ordersApi(page, locale, [order]);
  api.answers[`GET /v1/orders/${order.id}/copy`] = () => ({ status: 200, body: copy });
  await openAt(page, `/compte/commandes/${order.tracking_number}`, locale);
  return { api, order };
}

const again = (page: Parameters<typeof ordersApi>[0], locale: Locale) =>
  main(page).getByRole("button", { name: text(locale).orders.again.button, exact: true });

for (const locale of ["fr", "ar"] as const) {
  test(`CMD-11 ${locale}: a finished order opens a new one on the offers, priced today`, async ({
    page,
  }) => {
    const { api } = await finished(page, locale);
    await again(page, locale).click();
    await onStep(page, "service", 4, locale);
    await expect(main(page).getByText(money(12_750, locale)).first()).toBeVisible();
    await expect(page.locator('select[name="pickup-slot"]')).not.toHaveValue("");
    await next(page).click();
    await onStep(page, "verification", 5, locale);
    expect(api.calls.filter((call) => call.path.endsWith("/copy"))).toHaveLength(1);
  });
}

test("CMD-11 the started order is replaced only after a yes", async ({ page }) => {
  const { order } = await finished(page, "fr");
  const started = () =>
    page.evaluate(() => JSON.parse(localStorage.getItem("fg.order.draft.v1") ?? "null"));
  await again(page, "fr").click();
  await onStep(page, "service", 4);
  const first = await started();
  await page.goto(`/fr/compte/commandes/${order.tracking_number}`);
  await again(page, "fr").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(text("fr").orders.again.replace);
  await dialog.getByRole("button", { name: text("fr").orders.again.cancel }).click();
  await expect(dialog).toBeHidden();
  expect((await started()).idempotencyKey).toBe(first.idempotencyKey);
  await again(page, "fr").click();
  await dialog.getByRole("button", { name: text("fr").orders.again.continue }).click();
  await onStep(page, "service", 4);
  expect((await started()).idempotencyKey).not.toBe(first.idempotencyKey);
});
