import { expect, test, type Page } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import {
  ID_A,
  ID_B,
  ITEMS,
  ORDER_A,
  ORDER_CONFIRMED,
  ORDER_MAY_HAVE_FEE,
  ORDER_RECEIVED,
  ZONE_BARDO,
  ZONE_LAC,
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

async function open(
  page: Page,
  order: typeof ORDER_A,
  role = "operations",
  handlers: NonNullable<Parameters<typeof fakeApi>[1]>["handlers"] = [],
) {
  const api = await fakeApi(page, {
    me: me(role),
    order: { status: 200, body: order },
    handlers,
  });
  await page.goto(`/fr/commandes/${order.id}`);
  await expect(page.locator("main h1")).toHaveText(order.tracking_number);
  return api;
}

/** The place held for "Affecter" while the parcels are read. */
const held = (page: Page) => page.locator("main span.invisible");

/** A collected order with its first parcel in the given state and no driver: only the parcel read says whether it can leave. */
const collected = (status: "at_depot" | "taken") => ({
  ...ORDER_A,
  staff: { channel: "web" as const, driver: null, active_mission: null, hold_reasons: [] },
  parcels: ORDER_A.parcels.map((p, i) => (i === 0 ? { ...p, status } : p)),
});
const parcelRead =
  (status: string, attempts: number) =>
  ({ method, path }: { method: string; path: string }) =>
    method === "GET" && path.startsWith("/v1/parcels/")
      ? { status: 200, body: { status, attempts, attempts_max: 2, recover_from: null } }
      : undefined;
const parcelReads = (api: Awaited<ReturnType<typeof open>>) =>
  api.calls.filter((c) => c.path.startsWith("/v1/parcels/"));

test("BO10 received: Confirmer", async ({ page }) => {
  await open(page, ORDER_RECEIVED);
  await expect(orange(page)).toHaveText(["Confirmer"]);
});

test("BO10 waiting for a driver: Affecter, to the dispatch with this order", async ({ page }) => {
  await open(page, WAITING);
  await expect(orange(page)).toHaveText(["Affecter"]);
  await expect(orange(page)).toHaveAttribute(
    "href",
    `/fr/dispatch?zone=${ZONE_LAC}&service=${WAITING.service}&order=${ID_B}`,
  );
});

test("BO10 R501 a depot parcel with no try left: no Affecter", async ({ page }) => {
  const api = await open(page, collected("at_depot"), "logistics", [parcelRead("at_depot", 2)]);
  await expect.poll(() => parcelReads(api).length).toBe(1);
  await expect(page.getByRole("link", { name: /^Appeler le client/ })).toBeVisible();
  // Once the answer is "no", no place is held for the button.
  await expect(held(page)).toHaveCount(0);
  await expect(orange(page)).toHaveCount(0);
});

test("BO10 R503 a parcel taken whose delivery offer was refused: Affecter, to the recipient's zone", async ({
  page,
}) => {
  await open(page, collected("taken"), "logistics", [parcelRead("taken", 0)]);
  await expect(orange(page)).toHaveText(["Affecter"]);
  await expect(orange(page)).toHaveAttribute(
    "href",
    new RegExp(`zone=${ZONE_BARDO}&service=express&order=${ID_A}$`),
  );
});

test("BO10 the page shows before the parcel read, and the button then moves nothing", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const api = await fakeApi(page, {
    me: me("logistics"),
    order: { status: 200, body: collected("taken") },
    handlers: [parcelRead("taken", 0)],
  });
  await page.route("**/v1/parcels/*", async (route) => {
    await gate;
    await route.fallback();
  });
  await page.goto(`/fr/commandes/${ID_A}`);
  const slip = page.getByRole("link", { name: /^Bon de la commande/ });
  await expect(slip).toBeVisible();
  await expect(orange(page)).toHaveCount(0);
  await expect(held(page)).toHaveCount(1);
  const before = await slip.boundingBox();
  release();
  await expect(orange(page)).toHaveText(["Affecter"]);
  expect(await slip.boundingBox()).toEqual(before);
  expect(api.unexpected).toEqual([]);
});

test("BO10 no parcel is read for a role that cannot assign", async ({ page }) => {
  const api = await open(page, collected("taken"), "agent");
  await expect(page.getByRole("link", { name: /^Appeler le client/ })).toBeVisible();
  expect(parcelReads(api)).toEqual([]);
});

test("BO10 A03 at 1440 the states stand beside the title and the buttons hold on one line", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.setFixedTime(new Date("2026-12-10T12:48:00Z"));
  await open(page, WAITING);
  await expect(orange(page)).toHaveText(["Affecter"]);
  const box = async (l: ReturnType<Page["locator"]>) => (await l.boundingBox())!;
  const title = await box(page.locator("main h1"));
  for (const badge of [
    page.locator("main").getByText("Confirmée", { exact: true }).first(),
    page.locator("main").getByText(/^En retard/),
  ]) {
    const b = await box(badge);
    expect(b.y).toBeLessThan(title.y + title.height);
    expect(b.y + b.height).toBeGreaterThan(title.y);
  }
  const first = await box(page.getByRole("link", { name: "Modifier" }));
  expect((await box(orange(page))).y).toBe(first.y);
});

test("BO10 A03 in Arabic a Latin address and name keep their own order", async ({ page }) => {
  await open(page, ORDER_A, "agent");
  await page.goto(`/ar/commandes/${ORDER_A.id}`);
  await expect(page.locator("main bdi", { hasText: ORDER_A.sender.address! })).toBeVisible();
  await expect(page.locator("main bdi", { hasText: ORDER_A.sender.name! }).first()).toBeVisible();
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
  await open(page, { ...ORDER_A, address_unconfirmed: true });
  await expect(page.getByRole("list", { name: "Avancement de la commande" })).toBeVisible();
  await expect(page.getByText(/n'a pas de repère sur la carte/)).toHaveCount(0);
  await page.unroute("**/v1/**");
  await open(page, ORDER_RECEIVED, "logistics");
  await expect(orange(page)).toHaveCount(0);
});

test("BO-05: an address without a pin is said once, whether the order is held for it or not", async ({
  page,
}) => {
  const banner = page.getByText(/repère sur la carte/);
  const staff = { ...WAITING.staff, hold_reasons: ["addressUnpinned" as const] };
  await open(page, { ...ORDER_RECEIVED, address_unconfirmed: true, staff });
  await expect(banner).toHaveCount(1);
  await expect(banner).toContainText("vérifiez avant de confirmer");
  await page.unroute("**/v1/**");
  await open(page, {
    ...ORDER_RECEIVED,
    address_unconfirmed: true,
    staff: { ...staff, hold_reasons: [] },
  });
  await expect(banner).toHaveCount(1);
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
    /^En livraison, en retard10 décembre 2026 à 12\sh\s40Délai dépassé de 8\smin$/,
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

for (const [path, name] of [
  ["/ar/commandes", "list"],
  [`/ar/commandes/${ID_A}`, "order page"],
] as const) {
  test(`BO10 ar ${name}: the minus of a late time is drawn before its digits, left to right`, async ({
    page,
  }) => {
    await page.clock.setFixedTime(new Date("2026-12-29T03:26:00Z"));
    await fakeApi(page, {
      me: me("operations"),
      orders: { status: 200, body: { items: ITEMS, next_cursor: null } },
      order: { status: 200, body: ORDER_A },
    });
    await page.goto(path);
    const hours = page.locator("main bdi[dir=ltr]").filter({ hasText: "446" }).first();
    await expect(hours).toHaveText("−446");
    const [minus, digit] = await hours.evaluate((el) =>
      [0, 1].map((i) => {
        const range = document.createRange();
        range.setStart(el.firstChild!, i);
        range.setEnd(el.firstChild!, i + 1);
        return range.getBoundingClientRect().x;
      }),
    );
    expect(minus).toBeLessThan(digit!);
  });
}
