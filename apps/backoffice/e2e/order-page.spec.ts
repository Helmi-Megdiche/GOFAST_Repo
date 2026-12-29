import { expect, test, type Page } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import {
  ID_A,
  ID_B,
  ORDER_A,
  ORDER_CONFIRMED,
  ORDER_MAY_HAVE_FEE,
  ORDER_RECEIVED,
} from "./orders-fixtures";

// BO10 (A03): one filled orange button, chosen by the state, and the step line under the title.

const FAILED_DELIVERY = {
  ...ORDER_A,
  parcels: ORDER_A.parcels.map((p, i) =>
    i === 0 ? { ...p, status: "delivery_failed" as const } : p,
  ),
};
const WAITING = {
  ...ORDER_CONFIRMED,
  staff: { channel: "web" as const, driver: null, active_mission: null, hold_reasons: [] },
};

/** The filled orange buttons and links on screen. */
const orange = (page: Page) =>
  page.locator("main :is(a, button).bg-orange").filter({ visible: true });

async function open(page: Page, order: typeof ORDER_A, role = "operations") {
  await fakeApi(page, { me: me(role), order: { status: 200, body: order } });
  await page.goto(`/fr/commandes/${order.id}`);
  await expect(page.locator("main h1")).toHaveText(order.tracking_number);
}

test("BO10 received: Confirmer", async ({ page }) => {
  await open(page, ORDER_RECEIVED);
  await expect(orange(page)).toHaveText(["Confirmer"]);
});

test("BO10 waiting for a driver: Affecter, to the dispatch with this order", async ({ page }) => {
  await open(page, WAITING);
  await expect(orange(page)).toHaveText(["Affecter"]);
  await expect(orange(page)).toHaveAttribute("href", `/fr/dispatch?order=${ID_B}`);
});

test("BO10 failed pickup: a new window, in the dialog of A09", async ({ page }) => {
  await open(page, ORDER_MAY_HAVE_FEE);
  await expect(orange(page)).toHaveText(["Nouvelle fenêtre"]);
  await orange(page).click();
  await expect(page.getByRole("dialog")).toContainText("FG-R9XT-4MLA");
});

test("BO10 failed delivery: to the parcel that failed", async ({ page }) => {
  await open(page, FAILED_DELIVERY);
  await expect(orange(page)).toHaveText(["Traiter l'échec"]);
  await expect(orange(page)).toHaveAttribute("href", `/fr/colis/${ORDER_A.parcels[0]!.id}`);
});

test("BO10 nothing waits, or a role that may not: no orange; the slip and the call are there", async ({
  page,
}) => {
  await open(page, ORDER_A);
  await expect(orange(page)).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Bon de la commande FG-R9XT-4MLA" })).toHaveAttribute(
    "href",
    `/v1/orders/${ID_A}/slip?lang=fr`,
  );
  await expect(page.getByRole("link", { name: /^Appeler le client/ })).toHaveAttribute(
    "href",
    `tel:${ORDER_A.sender.phone}`,
  );
  await page.unroute("**/v1/**");
  await open(page, ORDER_RECEIVED, "logistics");
  await expect(orange(page)).toHaveCount(0);
});

test("BO10 the step line is a list with the times of the history and what is late", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-12-10T12:48:00Z"));
  await open(page, ORDER_A);
  const steps = page.getByRole("list", { name: "Avancement de la commande" });
  await expect(steps.getByRole("listitem")).toHaveText([
    /^Créée, fait10 décembre 2026 à 08\sh\s50$/,
    /^Confirmée, fait/,
    /^Collectée, fait10 décembre 2026 à 10\sh\s30$/,
    /^En livraison, en échec10 décembre 2026 à 12\sh\s40Délai dépassé de 8\smin$/,
    /^Livrée, à venirPromise avant le 10 décembre 2026 à 13\sh\s40$/,
  ]);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO10 ${locale.code} at ${viewport.width}px: a failed pickup and the print step: axe, no sideways scroll`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await fakeApi(page, {
        me: me("operations"),
        order: { status: 200, body: ORDER_MAY_HAVE_FEE },
      });
      await page.goto(`/${locale.code}/commandes/${ID_A}`);
      await expect(page.locator("main h1")).toHaveText("FG-R9XT-4MLA");
      await checkPage(page, locale);
      const t = messages[locale.code].backoffice.orders.detail;
      await page
        .getByRole("button", { name: t.printLabelsOf.replace("{number}", "FG-R9XT-4MLA") })
        .click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await checkPage(page, locale);
    });
  }
}
