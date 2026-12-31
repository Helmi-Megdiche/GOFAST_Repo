import { type Page, type Route } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { expect, offContract, test } from "./contract";
import { apiError, CLOSED_CHAT, NOTIFICATIONS, uuid } from "./contract-fixtures";
import { axe, noOverflow } from "./helpers";
import { routeTiles } from "@fastgo/config/e2e/tiles";

/**
 * SUI-06 on the API adapter: the driver's first name and map on C03 (client and merchant spaces)
 * and D1. Every /v1 call is answered here, the tiles are the small cut of Tunis. The clock is
 * Playwright's, so the 30 s between two reads are jumped over. Fake names and phones only.
 */

type S = components["schemas"];

const NOW = new Date("2026-12-24T13:12:20Z");
const ID = uuid(601);
const CODE = "FG-5A1D-0601";
const TOKEN = "Fx7kM2qPzR9tLw3NvB8cYa";
const ACCOUNT_ID = uuid(1);
const NO_POSITION = "La position du livreur n'est pas disponible pour le moment.";

const driver = (over: Partial<NonNullable<S["DeliveryDriver"]["position"]>> = {}) =>
  ({
    state: "onTheWay",
    can_call: false,
    first_name: "Sami",
    position: { lat: 36.7992, lng: 10.1797, at: "2026-12-24T13:12:00Z", ...over },
    destination: { lat: 36.8012, lng: 10.1772 },
  }) satisfies S["DeliveryDriver"];
const NONE: S["DeliveryDriver"] = {
  state: "none",
  can_call: false,
  first_name: null,
  position: null,
  destination: null,
};

const orderIn = (status: S["Order"]["status"]): S["Order"] => ({
  id: ID,
  tracking_number: CODE,
  address_unconfirmed: false,
  departure: { zone_id: uuid(11), zone_name: "Tunis" },
  arrival: { zone_id: uuid(12), zone_name: "Ariana" },
  pickup_slot: { start_at: "2026-12-24T08:00:00Z", end_at: "2026-12-24T10:00:00Z" },
  status,
  service: "express",
  payment_mode: "cashPickup",
  freight_payer: "sender",
  total_millimes: 12500,
  cod_total_millimes: 0,
  lines: [{ kind: "base", unit_millimes: 12500, count: 1, millimes: 12500 }],
  created_at: "2026-12-24T08:00:00Z",
  eta_at: "2026-12-24T13:20:00Z",
  sender: { name: "Amel Test", phone: "+21698000001", address: "1 rue A", city: "Tunis" },
  recipient: { name: "Nour Test", phone: "+21698000002", address: "2 rue B", city: "Ariana" },
  parcels: [
    {
      id: uuid(21),
      index: 1,
      barcode: "BC-1",
      type: "medium",
      weight_declared_g: 1500,
      weight_measured_g: null,
      weight_tolerance_g: 500,
      proof_level: "codeOrPhotoWithPosition",
      proof_at: null,
      status: status === "picked_up" ? "taken" : "in_transit",
      attempts: 0,
      cod_millimes: 0,
    },
  ],
  loss_reported: false,
  cancel: null,
  cancel_option: { option: "none", fee_millimes: null },
  fragile: false,
});

const historyIn = (status: S["Order"]["status"]) => [
  { status: "picked_up" as const, at: "2026-12-24T11:40:00Z" },
  ...(status === "picked_up" ? [] : [{ status, at: "2026-12-24T12:52:00Z" }]),
];

const linkIn = (status: S["Order"]["status"]): S["RecipientLink"] => ({
  tracking_number: CODE,
  status,
  eta_at: "2026-12-24T13:20:00Z",
  history: historyIn(status),
  locale: "fr",
  sender_name: "Boutique Test",
  amount_due_millimes: 48_500,
  address: "2 rue B",
  landmark: null,
  instructions: "",
  parcels: [{ position: 1, status: "in_transit", delivery_code: "4827" }],
});

type Options = {
  status?: S["Order"]["status"];
  tiles?: boolean;
  kind?: "customer" | "merchant";
};

async function setup(page: Page, { status = "in_transit", tiles = true, kind }: Options = {}) {
  const merchant = kind === "merchant";
  const state = {
    status,
    driver: driver() as S["DeliveryDriver"] | 404 | 500,
    /** What reading the order or the link answers. */
    pageRead: 200 as 200 | 404 | 500,
    driverReads: 0,
    reads: 0,
    tileRequests: 0,
    unexpected: [] as string[],
  };
  page.on("request", (request) => {
    if (request.url().includes("/tiles/")) state.tileRequests += 1;
  });
  await page.clock.install({ time: NOW });
  await routeTiles(page, tiles);
  await page.addInitScript(
    (session) => localStorage.setItem("fg.mock.session", JSON.stringify(session)),
    {
      accountId: ACCOUNT_ID,
      userId: ACCOUNT_ID,
      role: merchant ? "admin" : null,
      kind: kind ?? "customer",
      contract: merchant ? "validated" : null,
      phoneVerified: true,
      maskedPhone: "+216 55 ••• 456",
    },
  );
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const key = `${request.method()} ${new URL(request.url()).pathname}`;
    let body: unknown;
    if (
      key === `GET /v1/orders/${ID}/driver` ||
      key === `GET /v1/recipient-links/${TOKEN}/driver`
    ) {
      state.driverReads += 1;
      if (typeof state.driver === "number")
        return route.fulfill({ status: state.driver, json: apiError(state.driver) });
      body = state.driver;
    } else if (key === "GET /v1/me")
      body = {
        account_id: ACCOUNT_ID,
        user_id: ACCOUNT_ID,
        kind: kind ?? "customer",
        role: merchant ? "admin" : null,
        contract: merchant ? "validated" : null,
        phone_verified: true,
        email_verified: false,
        password_set: true,
        name: "Nour H.",
        phone: "+21655123456",
        email: null,
        google: false,
        locale: "fr",
        notifications: NOTIFICATIONS,
        suspended: false,
      };
    else if (key === "GET /v1/orders") body = { items: [orderIn(state.status)], next_cursor: null };
    else if (key === `GET /v1/orders/${ID}`) {
      state.reads += 1;
      if (state.pageRead !== 200)
        return route.fulfill({ status: state.pageRead, json: apiError(state.pageRead) });
      body = { ...orderIn(state.status), events: [] };
    } else if (key === `GET /v1/orders/${ID}/proofs`) body = { items: [] };
    else if (key === `GET /v1/orders/${ID}/cash-receipts`) body = { items: [] };
    else if (key === `GET /v1/orders/${ID}/chat`) body = CLOSED_CHAT;
    else if (key === `GET /v1/orders/${ID}/rating`)
      body = {
        state: "closed",
        open_until: null,
        driver_first_name: null,
        rated_by: null,
        rating: null,
      };
    else if (key === `GET /v1/tracking/${CODE}`)
      body = {
        status: state.status,
        eta_at: null,
        history: historyIn(state.status),
        from_city: "Tunis",
        to_city: "Ariana",
        parcel_count: 1,
        parcel_outcomes: ["in_transit"],
      };
    else if (key === `GET /v1/recipient-links/${TOKEN}`) {
      state.reads += 1;
      if (state.pageRead !== 200)
        return route.fulfill({ status: state.pageRead, json: apiError(state.pageRead) });
      body = linkIn(state.status);
    } else {
      state.unexpected.push(key);
      return route.fulfill({
        status: 501,
        headers: offContract("not faked by this spec: the test fails on state.unexpected"),
      });
    }
    return route.fulfill({ status: 200, json: body });
  });
  return state;
}

const PAGES = {
  C03: (locale: string) => `/${locale}/compte/commandes/${CODE}`,
  D1: (locale: string) => `/${locale}/d/${TOKEN}`,
} as const;

const map = (page: Page) => page.getByTestId("driver-map");
const drawn = (page: Page) => expect(map(page)).toHaveAttribute("data-ready", "");
const dot = (page: Page) => page.getByTestId("driver-marker");
const boxOf = async (page: Page, id: string) => (await page.getByTestId(id).boundingBox())!;
/** The next read, 30 s later, without waiting them. */
async function nextRead(page: Page, state: { driverReads: number }) {
  const before = state.driverReads;
  // The page starts its 30 s when the answer before has been dealt with: moved too early, the clock passes no timer. Then it moves again.
  await expect(async () => {
    if (state.driverReads === before) await page.clock.fastForward(30_000);
    await expect.poll(() => state.driverReads, { timeout: 1_000 }).toBeGreaterThan(before);
  }).toPass({ timeout: 10_000 });
}

const NAMED = {
  C03: {
    fr: "Livreur : Sami",
    ar: "عامل التوصيل: Sami",
    en: "Driver: Sami",
  },
  D1: {
    fr: "Sami, votre livreur, est en route. Envoi de Boutique Test.",
    ar: "Sami، عامل التوصيل، في الطريق إليك.",
    en: "Sami, your driver, is on the way.",
  },
} as const;
const RECEIVED = { fr: "Position reçue à", ar: "تم استلام الموقع في", en: "Position received at" };

for (const screen of ["C03", "D1"] as const) {
  for (const locale of (["fr", "ar", "en"] as const).map((code) => ({ code }))) {
    for (const width of [1440, 360]) {
      test(`SUI-06 ${screen} shows the driver's name and map, ${locale.code} at ${width}px`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 800 });
        const state = await setup(page);
        await page.goto(PAGES[screen](locale.code));
        await drawn(page);
        const main = page.locator("main");
        await expect(main).toContainText(NAMED[screen][locale.code]);
        await expect(main.locator("bdi", { hasText: /^Sami$/ })).toHaveCount(1);
        await expect(main).toContainText(RECEIVED[locale.code]);
        await expect(dot(page)).toHaveRole("img");
        await expect(dot(page)).not.toHaveAttribute("tabindex");
        await expect(page.getByTestId("destination-marker")).toHaveRole("img");
        await expect(main.locator("[aria-live] [data-testid=driver-map]")).toHaveCount(0);
        expect(await noOverflow(page)).toBeLessThanOrEqual(0);
        expect(await axe(page), "axe violations").toEqual([]);
        expect(state.unexpected).toEqual([]);
      });
    }
  }

  test(`SUI-06 ${screen} moves the dot with the next answer, and follows it out of the view`, async ({
    page,
  }) => {
    const state = await setup(page);
    await page.goto(PAGES[screen]("fr"));
    await drawn(page);
    const before = await boxOf(page, "driver-marker");
    const pin = await boxOf(page, "destination-marker");
    state.driver = driver({ lng: 10.1787 });
    await nextRead(page, state);
    await expect
      .poll(async () => (await boxOf(page, "driver-marker")).x)
      .toBeLessThan(before.x - 5);
    // Still in the view: it did not move.
    expect((await boxOf(page, "destination-marker")).x).toBeCloseTo(pin.x, 0);

    state.driver = driver({ lng: 10.2097 });
    await nextRead(page, state);
    await expect
      .poll(async () => {
        const [frame, at] = [await boxOf(page, "driver-map"), await boxOf(page, "driver-marker")];
        return Math.abs(at.x + at.width / 2 - (frame.x + frame.width / 2));
      })
      .toBeLessThan(5);
  });

  test(`SUI-06 ${screen} without a tile file keeps the name, with no map and no error`, async ({
    page,
  }) => {
    const state = await setup(page, { tiles: false });
    await page.goto(PAGES[screen]("fr"));
    await expect(page.locator("main")).toContainText(NAMED[screen].fr);
    await expect.poll(() => state.tileRequests).toBeGreaterThan(0);
    await expect(map(page)).toHaveCount(0);
    await expect(page.locator("main")).not.toContainText("Position reçue");
    await expect(page.locator("main")).not.toContainText(NO_POSITION);
  });

  test(`SUI-06 ${screen} without a position says so, and loads no map`, async ({ page }) => {
    const state = await setup(page);
    state.driver = { ...driver(), position: null };
    await page.goto(PAGES[screen]("fr"));
    await expect(page.locator("main")).toContainText(NO_POSITION);
    await expect(page.locator("main")).toContainText(NAMED[screen].fr);
    await expect(map(page)).toHaveCount(0);
    // Only the look at whether the file is there (M4: no line about a position where no map can be drawn).
    expect(state.tileRequests).toBe(1);
    expect(await axe(page), "axe violations").toEqual([]);
  });

  test(`SUI-06 ${screen} drops a position that gets too old while the reads fail`, async ({
    page,
  }) => {
    const state = await setup(page);
    await page.goto(PAGES[screen]("fr"));
    await drawn(page);
    state.driver = 500;
    await nextRead(page, state);
    await expect(map(page)).toBeVisible();
    await page.clock.fastForward(300_000);
    await expect(page.locator("main")).toContainText(NO_POSITION);
    await expect(page.locator("main")).toContainText(NAMED[screen].fr);
    await expect(map(page)).toHaveCount(0);
  });

  test(`SUI-06 ${screen} shows nothing before the delivery, and asks nothing`, async ({ page }) => {
    const state = await setup(page, { status: "picked_up" });
    await page.goto(PAGES[screen]("fr"));
    await expect(page.getByRole("list", { name: /Historique/ })).toBeVisible();
    await page.clock.fastForward(60_000);
    await expect(map(page)).toHaveCount(0);
    await expect(page.locator("main")).not.toContainText("Sami");
    expect(state.driverReads).toBe(0);
    expect(state.tileRequests).toBe(0);
  });

  test(`SUI-06 ${screen} reads itself again once when the delivery is over`, async ({ page }) => {
    const state = await setup(page);
    await page.goto(PAGES[screen]("fr"));
    await drawn(page);
    const reads = state.reads;
    state.driver = NONE;
    state.status = "delivered";
    await nextRead(page, state);
    await expect.poll(() => state.reads).toBe(reads + 1);
    await expect(map(page)).toHaveCount(0);
    await expect(page.locator("main")).not.toContainText(NAMED[screen].fr);
    await expect(page.locator("main")).toContainText("Livré");
    const asked = state.driverReads;
    await page.clock.fastForward(120_000);
    expect(state.driverReads).toBe(asked);
    expect(state.reads).toBe(reads + 1);
    expect(state.unexpected).toEqual([]);
  });
}

test("SUI-06 D1 keeps what was typed when it reads the link again, and does not loop", async ({
  page,
}) => {
  const state = await setup(page);
  await page.goto(PAGES.D1("fr"));
  await drawn(page);
  const note = page.getByRole("textbox", { name: "Indication (facultatif)" });
  await note.fill("Porte bleue");
  state.driver = NONE;
  await nextRead(page, state);
  await expect.poll(() => state.reads).toBe(2);
  await nextRead(page, state);
  await nextRead(page, state);
  expect(state.reads).toBe(2);
  await expect(note).toHaveValue("Porte bleue");
});

for (const screen of ["C03", "D1"] as const)
  test(`SUI-06 ${screen} reads itself again after a failed try at the end of the delivery`, async ({
    page,
  }) => {
    const state = await setup(page);
    await page.goto(PAGES[screen]("fr"));
    await drawn(page);
    const reads = state.reads;
    state.driver = NONE;
    state.status = "delivered";
    state.pageRead = 500;
    await nextRead(page, state);
    await expect.poll(() => state.reads).toBeGreaterThan(reads);
    await expect(page.locator("main")).toContainText("En route");
    state.pageRead = 200;
    await nextRead(page, state);
    await expect(page.locator("main")).toContainText("Livré");
  });

test("SUI-06 D1 a link that dies stops the reads and shows the dead link page", async ({
  page,
}) => {
  const state = await setup(page);
  await page.goto(PAGES.D1("fr"));
  await drawn(page);
  state.driver = 404;
  state.pageRead = 404;
  await nextRead(page, state);
  await expect(page.locator("main")).toContainText("Lien introuvable");
  await expect(page.locator("main")).not.toContainText("4827");
  const asked = state.driverReads;
  await page.clock.fastForward(120_000);
  expect(state.driverReads).toBe(asked);
});

test("SUI-06 C03 an order that is not there any more shows as not found", async ({ page }) => {
  const state = await setup(page);
  await page.goto(PAGES.C03("fr"));
  await drawn(page);
  state.driver = 404;
  state.pageRead = 404;
  await nextRead(page, state);
  await expect(map(page)).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("2 rue B");
});

test("SUI-06 the merchant space shows the same driver", async ({ page }) => {
  const state = await setup(page, { kind: "merchant" });
  await page.goto(`/fr/pro/commandes/${CODE}`);
  await drawn(page);
  await expect(page.locator("main")).toContainText(NAMED.C03.fr);
  expect(state.unexpected).toEqual([]);
});

test("SUI-06 the public tracking never asks for a driver and shows no map", async ({ page }) => {
  const state = await setup(page);
  await page.goto(`/fr/suivi?n=${CODE}`);
  await expect(page.locator("main")).toContainText("Votre livraison est en cours");
  await page.clock.fastForward(60_000);
  await expect(map(page)).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("Sami");
  expect(state.driverReads).toBe(0);
  expect(state.tileRequests).toBe(0);
});

for (const screen of ["C03", "D1"] as const) {
  for (const locale of ["fr", "ar"]) {
    test(`SUI-06 ${screen} passes axe in dark mode, ${locale} at 360px`, async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 800 });
      await page.emulateMedia({ colorScheme: "dark" });
      await setup(page);
      await page.goto(PAGES[screen](locale));
      await drawn(page);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe violations").toEqual([]);
    });
  }
}
