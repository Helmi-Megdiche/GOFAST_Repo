import { expect, test, type Page } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { messages } from "@fastgo/i18n";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import { ID_A, ITEMS, ORDER_A } from "./orders-fixtures";
import { onToday } from "./today";

// PRO-06 BO-08 (ZC7b): A6 or thermal labels, chosen beside the three label buttons and remembered on the device.

const P1 = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b3001";
const PARCEL: components["schemas"]["ParcelDetail"] = {
  parcel_id: P1,
  barcode: "FG-R9XT-4MLA-1",
  order_id: ID_A,
  tracking_number: "FG-R9XT-4MLA",
  order_status: "in_transit",
  status: "at_depot",
  position: 1,
  parcel_count: 2,
  attempts: 0,
  attempts_max: 2,
  last_failure: null,
  recipient_slot: null,
  sender_name: "Maison Rim",
  recipient_name: "Sonia T.",
  next_action: null,
  deadline_at: null,
  claim_ref: null,
  weight_declared_g: 2000,
  weight_measured_g: null,
  weight_over_tolerance: false,
  return_fee_millimes: 5000,
  loss_declaration: null,
  delivery_mission: null,
  agent_validation: null,
  moves: [],
};

const label = messages.fr.backoffice.orders.list.labels.format;
const format = (page: Page) => page.getByLabel(label, { exact: true });
const orderLink = (page: Page) =>
  page.getByRole("link", { name: "Imprimer les étiquettes de la commande FG-R9XT-4MLA" });

/** The three screens answer; `asked` holds the format of each file made from the list. */
async function open(page: Page, path: string) {
  await onToday(page);
  await fakeApi(page, {
    me: me("logistics"),
    orders: { status: 200, body: { items: ITEMS, next_cursor: null } },
    order: { status: 200, body: ORDER_A },
    handlers: [
      (call) =>
        call.path === `/v1/parcels/${P1}` && call.method === "GET"
          ? { status: 200, body: PARCEL }
          : undefined,
    ],
  });
  const asked: (string | null)[] = [];
  await page.route("**/v1/parcel-labels**", (route) => {
    asked.push(new URL(route.request().url()).searchParams.get("format"));
    return route.fulfill({ status: 200, contentType: "application/pdf", body: "%PDF-1.4" });
  });
  await page.goto(path);
  return asked;
}

const openStep = (page: Page, locale: "fr" | "ar" | "en" = "fr") =>
  page
    .locator("main")
    .getByRole("button", {
      name: messages[locale].backoffice.orders.list.labels.button,
    })
    .first()
    .click();
const orderStep = (page: Page, locale: "fr" | "ar" | "en" = "fr") =>
  page
    .getByRole("button", {
      name: messages[locale].backoffice.orders.detail.printLabelsOf.replace(
        "{number}",
        "FG-R9XT-4MLA",
      ),
    })
    .click();

/** Ticks one order, opens the print step, leaves the format as `choose` sets it, and makes the file. */
async function printFromList(page: Page, choose?: () => Promise<void>) {
  await page.getByRole("checkbox", { name: /FG-R9XT-4MLA/ }).check();
  await openStep(page);
  await choose?.();
  const file = page.waitForEvent("download");
  await page.getByRole("dialog").getByRole("button", { name: "Imprimer", exact: true }).click();
  await file;
}

test("PRO-06 BO-08: the choice made on the list reaches the three label buttons and holds after a reload", async ({
  page,
}) => {
  const asked = await open(page, "/fr/commandes");
  await printFromList(page, () => expect(format(page)).toHaveValue("a6"));
  await openStep(page);
  await format(page).selectOption("thermal");
  await expect(page.getByText("choisissez le papier 100 × 150 mm")).toBeVisible();
  await page.reload();
  await printFromList(page, () => expect(format(page)).toHaveValue("thermal"));
  expect(asked).toEqual(["a6", "thermal"]);

  await page.goto(`/fr/commandes/${ID_A}`);
  await orderStep(page);
  await expect(format(page)).toHaveValue("thermal");
  await expect(orderLink(page)).toHaveAttribute(
    "href",
    `/v1/parcel-labels?order_id=${ID_A}&lang=fr&format=thermal`,
  );

  await page.goto(`/fr/colis/${P1}`);
  await expect(format(page)).toHaveValue("thermal");
  const link = page.locator('main a[href^="/v1/parcel-labels"]');
  const thermal = `/v1/parcel-labels?order_id=${ID_A}&parcel_id=${P1}&lang=fr&format=thermal`;
  await expect(link).toHaveAttribute("href", thermal);
  await format(page).selectOption("a6");
  await expect(link).toHaveAttribute("href", thermal.replace("thermal", "a6"));
  await page.reload();
  await expect(format(page)).toHaveValue("a6");
});

for (const locale of LOCALES)
  for (const viewport of VIEWPORTS)
    test(`PRO-06 BO-08: the format fits beside each button in ${locale.code} at ${viewport.width} px`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      for (const [name, path] of [
        ["list", "/commandes"],
        ["order", `/commandes/${ID_A}`],
        ["parcel", `/colis/${P1}`],
      ] as const) {
        await open(page, `/${locale.code}${path}`);
        if (name === "list") {
          await page.getByRole("checkbox").nth(1).check();
          await openStep(page, locale.code);
        }
        if (name === "order") await orderStep(page, locale.code);
        const select = page.getByLabel(messages[locale.code].backoffice.orders.list.labels.format, {
          exact: true,
        });
        await select.selectOption("thermal");
        const hint = messages[locale.code].parcelLabels.thermalHint;
        await expect(page.getByText(hint)).toBeVisible();
        await expect(select).toHaveAccessibleDescription(hint);
        await page.screenshot({
          path: `test-results/shots/label-format-${name}-${locale.code}-${viewport.width}.png`,
        });
        await checkPage(page, locale);
      }
    });
