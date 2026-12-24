import { expect, test } from "@playwright/test";
import { checkScreen, h1, LOCALES, text } from "./helpers";
import { main, newsApi, signedIn } from "./order-api";

const fr = text("fr");

test("APP-04 the bell and the account row open the notifications; a browser has the SMS only", async ({
  page,
}) => {
  const api = await newsApi(page, "fr", ["received", "confirmed", "assigned", "in_transit"]);
  await signedIn(page, "fr");
  await page.goto("/fr");
  await page.getByRole("link", { name: fr.push.metaTitle }).click();
  await expect(h1(page)).toHaveText(fr.push.metaTitle);
  await expect(main(page)).toContainText(fr.push.unavailable);
  await expect(main(page)).toContainText(fr.push.smsNote);
  await expect(page.getByRole("switch")).toHaveCount(0);
  // newest first, and only what is worth telling
  const items = main(page).getByRole("listitem");
  await expect(items).toHaveCount(2);
  await expect(items.first()).toContainText(fr.clientApp.notifications.inTransit);
  const code = api.orders[0]!.tracking_number;
  await expect(items.first().getByRole("link")).toHaveAttribute(
    "href",
    `/fr/compte/commandes/${code}`,
  );
  await page.goto("/fr/compte");
  await page.getByRole("link", { name: fr.push.metaTitle }).click();
  await expect(h1(page)).toHaveText(fr.push.metaTitle);
});

for (const locale of LOCALES) {
  test(`APP-04 a failed list offers to try again (${locale.code})`, async ({ page }) => {
    const words = text(locale.code);
    const api = await newsApi(page, locale.code, ["delivered"]);
    const list = api.answers["GET /v1/orders"]!;
    api.answers["GET /v1/orders"] = () => ({ status: 500 });
    await signedIn(page, locale.code);
    await page.goto(`/${locale.code}/compte/notifications`);
    await expect(main(page).getByRole("alert")).toContainText(words.clientApp.home.failed);
    await checkScreen(page, locale);
    api.answers["GET /v1/orders"] = list;
    await main(page).getByRole("button", { name: words.order.service.retry }).click();
    await expect(main(page)).toContainText(words.apiPush.delivered.title);
  });
}

test("APP-04 a signed-out person is sent to the sign-in", async ({ page }) => {
  await newsApi(page, "fr", []);
  await page.goto("/fr/compte/notifications");
  await expect(page).toHaveURL(/\/fr\/connexion\?next=%2Fcompte%2Fnotifications$/);
});
