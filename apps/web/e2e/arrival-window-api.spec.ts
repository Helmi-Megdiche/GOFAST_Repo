import { type Page } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { expect, offContract, test } from "./contract";
import { NOTIFICATIONS } from "./contract-fixtures";
import { axe, noOverflow } from "./helpers";

/**
 * R501, R503 (web test of 31 Dec, faults 53 and 54): the recipient's link and the public tracking after a
 * failed delivery. A picked window is said whole, and the last try does not speak of a delay. Fake names only.
 */

type S = components["schemas"];

const NOW = new Date("2026-12-31T10:00:00Z");
const CODE = "FG-5A1D-0601";
const TOKEN = "a".repeat(22);
const HISTORY: S["RecipientLink"]["history"] = [
  { status: "confirmed", at: "2026-12-31T07:00:00Z" },
  { status: "picked_up", at: "2026-12-31T08:00:00Z" },
  { status: "in_transit", at: "2026-12-31T09:00:00Z" },
];
const WINDOW = { eta_from: "2027-01-01T15:00:00Z", eta_at: "2027-01-01T19:00:00Z" };
const WORDS = {
  fr: {
    window: "Demain, de 16 h 00 à 20 h 00",
    around: "vers",
    lastTry: "C'était le dernier essai de livraison",
    delay: "Le délai pour choisir",
  },
  ar: {
    window: "غدًا، من 16:00 إلى 20:00",
    around: "حوالي",
    lastTry: "كانت هذه آخر محاولة تسليم",
    delay: "انتهت مهلة",
  },
} as const;

const link = (over: Partial<S["RecipientLink"]>): S["RecipientLink"] => ({
  tracking_number: CODE,
  status: "in_transit",
  eta_at: null,
  history: HISTORY,
  locale: "fr",
  sender_name: null,
  amount_due_millimes: 0,
  address: "2 rue B, Ariana",
  landmark: null,
  instructions: "",
  parcels: [{ position: 1, status: "at_depot", delivery_code: null }],
  last_failure: null,
  slot_offer: null,
  chosen_slot: null,
  position_shared_at: null,
  rating: null,
  cash_receipts: [],
  ...over,
});

async function answer(page: Page, view: S["RecipientLink"]) {
  await page.clock.setFixedTime(NOW);
  await page.setViewportSize({ width: 360, height: 800 });
  const none: S["DeliveryDriver"] = {
    state: "none",
    can_call: false,
    first_name: null,
    position: null,
    destination: null,
  };
  const tracking: S["PublicTracking"] = {
    status: "in_transit",
    ...WINDOW,
    history: HISTORY,
    from_city: "Tunis",
    to_city: "Ariana",
    parcel_count: 1,
    parcel_outcomes: ["at_depot"],
  };
  const bodies: Record<string, unknown> = {
    [`/v1/recipient-links/${TOKEN}`]: view,
    [`/v1/recipient-links/${TOKEN}/driver`]: none,
    [`/v1/tracking/${CODE}`]: tracking,
    "/v1/notifications": NOTIFICATIONS,
  };
  await page.route("**/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const body = bodies[path];
    if (path === "/v1/me")
      return route.fulfill({ status: 401, json: {}, headers: offContract("signed out") });
    return body
      ? route.fulfill({ status: 200, json: body })
      : route.fulfill({ status: 501, headers: offContract("not faked by this spec") });
  });
}

for (const locale of ["fr", "ar"] as const) {
  const words = WORDS[locale];

  test(`R503 the link says the whole window picked, ${locale} at 360px`, async ({ page }) => {
    await answer(page, link(WINDOW));
    await page.goto(`/${locale}/d/${TOKEN}`);
    await expect(page.locator("h1")).toHaveText(words.window);
    await expect(page.locator("main [data-tone]")).not.toContainText(words.around);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page), "axe violations").toEqual([]);
  });

  test(`R503 the public tracking says the whole window picked, ${locale} at 360px`, async ({
    page,
  }) => {
    await answer(page, link(WINDOW));
    await page.goto(`/${locale}/suivi?n=${CODE}`);
    await expect(page.locator("main")).toContainText(words.window);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
  });

  test(`R501 after the last try the link says so, with no code and nothing to choose, ${locale} at 360px`, async ({
    page,
  }) => {
    await answer(
      page,
      link({
        parcels: [
          { position: 1, status: "delivery_failed", delivery_code: null, no_try_left: true },
        ],
        last_failure: { reason_code: "recipientAbsent", at: "2026-12-31T09:55:00Z" },
      }),
    );
    await page.goto(`/${locale}/d/${TOKEN}`);
    await expect(page.getByTestId("last-try")).toContainText(words.lastTry);
    await expect(page.locator("main")).not.toContainText(words.delay);
    await expect(page.getByTestId("slot-offer")).toHaveCount(0);
    await expect(page.getByTestId("delivery-code")).toHaveCount(0);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page), "axe violations").toEqual([]);
  });

  test(`R501 R503 one parcel with no try left does not hide the arrival of the other, ${locale} at 360px`, async ({
    page,
  }) => {
    await answer(
      page,
      link({
        ...WINDOW,
        parcels: [
          { position: 1, status: "delivery_failed", delivery_code: null, no_try_left: true },
          { position: 2, status: "at_depot", delivery_code: null, no_try_left: false },
        ],
        last_failure: { reason_code: "recipientAbsent", at: "2026-12-31T09:55:00Z" },
      }),
    );
    await page.goto(`/${locale}/d/${TOKEN}`);
    await expect(page.locator("h1")).toHaveText(words.window);
    await expect(page.getByTestId("last-try")).toContainText("1");
    await expect(page.locator("main")).not.toContainText(words.delay);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page), "axe violations").toEqual([]);
  });
}
