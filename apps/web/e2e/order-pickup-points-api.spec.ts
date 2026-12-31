import { readFileSync } from "node:fs";
import { type Page, type Route } from "@playwright/test";
import { brandText } from "@fastgo/i18n/brand";
import type { components } from "@fastgo/contract";
import type frMessages from "../../../packages/i18n/src/messages/fr.json";
import { expect, test } from "./contract";
import { NOTIFICATIONS, apiError, uuid } from "./contract-fixtures";
import { funnelReply, orderFor, ZONES } from "./funnel-api";
import { addressBox, start, textbox } from "./flow";
import { FIRST_CODE, LOCALES, axe, noOverflow } from "./helpers";

/**
 * PRO-03, EX12: a signed-in merchant picks a pickup point on W11, on the API adapter. Every /v1 call
 * is answered here with page.route. Fake companies, names, addresses and phones.
 */

const ALL_LOCALES = [...LOCALES, { code: "en", dir: "ltr" }] as const;

type S = components["schemas"];
type Point = S["PickupPoint"];

const messages = (code: string) =>
  JSON.parse(
    brandText(readFileSync(`../../packages/i18n/src/messages/${code}.json`, "utf8")),
  ) as typeof frMessages;

const COMPANY = uuid(1);
const OTHER_COMPANY = uuid(2);

const SHOP: Point = {
  id: uuid(601),
  label: "Boutique Test",
  text: "5 Rue des Essais",
  landmark: "Portail bleu",
  pin: null,
  is_default: false,
};
const DEPOT: Point = {
  id: uuid(602),
  label: "Dépôt Fictif",
  text: "12 Rue des Exemples",
  landmark: "",
  pin: null,
  is_default: false,
};
const ELSEWHERE: Point = {
  id: uuid(603),
  label: "Magasin Autre",
  text: "8 Rue Inventée",
  landmark: "",
  pin: null,
  is_default: false,
};

const session = (
  accountId: string,
  kind: "merchant" | "customer",
  contract = "validated",
  role = "admin",
) =>
  JSON.stringify({
    accountId,
    userId: accountId,
    role: kind === "merchant" ? role : null,
    kind,
    contract: kind === "merchant" ? contract : null,
    phoneVerified: true,
    maskedPhone: "+216 20 ••• 011",
  });

async function fakeApi(
  page: Page,
  opts: {
    points?: Point[];
    kind?: "merchant" | "customer" | "guest";
    copy?: "pending";
    /** The company role of a merchant. */
    role?: "user";
  } = {},
) {
  const kind = opts.kind ?? "merchant";
  const state = {
    points: opts.points ?? [SHOP, DEPOT],
    calls: [] as string[],
    orders: [] as S["OrderCreate"][],
    quotes: [] as S["QuoteRequest"][],
    failPoints: 0,
    /** Holds the list's answer back until called. */
    hold: null as null | Promise<void>,
    /** Holds the zone checks back until it resolves. */
    holdZone: null as null | Promise<void>,
  };
  if (kind !== "guest") {
    await page.addInitScript(
      (value) => {
        if (sessionStorage.getItem("seeded")) return;
        sessionStorage.setItem("seeded", "1");
        localStorage.setItem("fg.mock.session", value);
      },
      session(COMPANY, kind, opts.copy, opts.role),
    );
  }
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const key = `${request.method()} ${path}`;
    state.calls.push(key);
    const raw = request.postData();
    const body = raw ? (JSON.parse(raw) as unknown) : null;
    let reply = funnelReply(key, body);
    if (key === "POST /v1/quotes") state.quotes.push(body as S["QuoteRequest"]);
    if (key === "POST /v1/zone-checks") await state.holdZone;
    if (key === "GET /v1/me/pickup-points") {
      await state.hold;
      reply =
        state.failPoints-- > 0
          ? { status: 500, body: apiError(500) }
          : { status: 200, body: state.points };
    } else if (key === "GET /v1/me/addresses" || key === "GET /v1/me/recipients") {
      reply = { status: 200, body: [] };
    } else if (key === "GET /v1/orders") {
      reply = { status: 200, body: { items: [], next_cursor: null } };
    } else if (key === "GET /v1/contracts" && opts.role === "user") {
      // H5, as the API: the contracts are the admins'.
      reply = { status: 403, body: apiError(403) };
    } else if (key === "GET /v1/me" && kind === "guest") {
      reply = { status: 401, body: apiError(401) };
    } else if (key === "GET /v1/me") {
      reply = {
        status: 200,
        body: {
          account_id: COMPANY,
          user_id: COMPANY,
          kind: kind === "merchant" ? "merchant" : "customer",
          role: kind === "merchant" ? (opts.role ?? "admin") : null,
          contract: kind === "merchant" ? "validated" : null,
          phone_verified: true,
          email_verified: false,
          password_set: true,
          name: "Nour Test",
          phone: "+21620000011",
          email: null,
          google: false,
          locale: "fr",
          notifications: NOTIFICATIONS,
          suspended: false,
        },
      };
    } else if (key === "POST /v1/orders") {
      state.orders.push(body as S["OrderCreate"]);
      reply = { status: 201, body: orderFor(body as S["OrderCreate"]) };
    }
    reply ??= { status: 501, body: apiError(500) };
    return route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: JSON.stringify(reply.body),
    });
  });
  return {
    state,
    listCalls: () => state.calls.filter((c) => c === "GET /v1/me/pickup-points").length,
  };
}

const card = (page: Page, name: string) => page.getByRole("radio", { name });
const address = (page: Page, code = "fr") => addressBox(page, messages(code).order.sender.address);
const landmark = (page: Page, code = "fr") => textbox(page, messages(code).order.sender.landmark);
const delegation = (page: Page, code = "fr") =>
  page.getByLabel(messages(code).order.address.delegation);
const picker = (page: Page, code = "fr") =>
  page.getByRole("group", { name: messages(code).order.pickupPoints.legend });

/** From a filled W11 to the order sent. */
async function finishOrder(page: Page, code = "fr", payment = "cashPickup") {
  const m = messages(code);
  await page.locator('main input[name="name"]').fill("Yasmine K.");
  await page.locator('main input[name="phone"]').fill("+216 20 000 011");
  await page.locator('main select[name="slotId"]').selectOption({ index: 1 });
  const next = page.getByRole("button", { name: m.cmd.continue });
  await next.click();

  await expect(page).toHaveURL(/\/commander\/destinataire$/);
  await addressBox(page, m.order.recipient.address).fill("Rue Ibn Khaldoun");
  await delegation(page, code).selectOption(ZONES.marsa);
  await page.locator('main input[name="name"]').fill("Amel B.");
  await page.locator('main input[name="phone"]').fill("+216 50 000 000");
  await next.click();
  await expect(page).toHaveURL(/\/commander\/colis$/);
  await page.locator('main input[name="type"][value="small"]').check();
  await page.locator('main input[name="weights.0"]').fill("2");
  await page.locator('main input[name="content"]').fill("Documents de test");
  await next.click();
  await expect(page).toHaveURL(/\/commander\/service$/);
  await page.locator('main input[name="service"][value="standard"]').check();
  await page.getByRole("button", { name: m.order.service.submit }).click();
  await expect(page).toHaveURL(/\/commander\/verification$/);
  await page.locator(`main input[name="payment"][value="${payment}"]`).check();
  await page.locator('main input[type="checkbox"]').check();
  await page.getByRole("button", { name: m.order.review.submit }).click();
  await expect(page).toHaveURL(/\/commander\/(code|confirmation)/);
  if (/\/code$/.test(page.url())) {
    await page.locator("main input").first().fill(FIRST_CODE);
    await page.locator('main form button[type="submit"]').click();
  }
}

for (const { code } of ALL_LOCALES) {
  test(`PRO-03 EX06: a merchant picks a pickup point and orders from it (${code})`, async ({
    page,
  }) => {
    const m = messages(code);
    const api = await fakeApi(page);
    await start(page, code);
    const other = card(page, m.order.pickupPoints.other);
    await expect(card(page, SHOP.label)).toBeVisible();
    for (const radio of [card(page, SHOP.label), card(page, DEPOT.label), other])
      await expect(radio).not.toBeChecked();
    await expect(address(page, code)).toHaveValue("");

    await card(page, DEPOT.label).check();
    await expect(card(page, DEPOT.label)).toBeChecked();
    await expect(address(page, code)).toHaveValue(DEPOT.text);
    await expect(landmark(page, code)).toHaveValue("");
    await card(page, SHOP.label).check();
    await expect(address(page, code)).toHaveValue(SHOP.text);
    await expect(landmark(page, code)).toHaveValue(SHOP.landmark);
    await expect(delegation(page, code)).toHaveValue("");
    await delegation(page, code).selectOption(ZONES.tunis);
    // A click on the chosen point keeps the délégation.
    await card(page, SHOP.label).click();
    await expect(delegation(page, code)).toHaveValue(ZONES.tunis);

    await finishOrder(page, code);
    await expect.poll(() => api.state.orders.length).toBe(1);
    const sent = api.state.orders[0]!;
    expect(sent.sender.address.text).toBe(SHOP.text);
    expect(JSON.stringify(sent)).toContain(SHOP.landmark);
    for (const id of [SHOP.id, DEPOT.id]) expect(JSON.stringify(sent)).not.toContain(id);
  });

  test(`PRO-03: going back to W11 shows the same point checked (${code})`, async ({ page }) => {
    const m = messages(code);
    await fakeApi(page);
    await start(page, code);
    await card(page, DEPOT.label).check();
    await delegation(page, code).selectOption(ZONES.tunis);
    await page.locator('main input[name="name"]').fill("Yasmine K.");
    await page.locator('main input[name="phone"]').fill("+216 20 000 011");
    await page.locator('main select[name="slotId"]').selectOption({ index: 1 });
    await page.getByRole("button", { name: m.cmd.continue }).click();
    await expect(page).toHaveURL(/\/commander\/destinataire$/);
    await page.goBack();
    await expect(card(page, DEPOT.label)).toBeChecked();
    await expect(delegation(page, code)).toHaveValue(ZONES.tunis);
  });
}

test("T36 R104: a contract validated since the sign-in lets a merchant order on account", async ({
  page,
}) => {
  const api = await fakeApi(page, { copy: "pending" });
  await start(page);
  await card(page, SHOP.label).check();
  await delegation(page).selectOption(ZONES.tunis);
  await finishOrder(page, "fr", "account");
  await expect.poll(() => api.state.orders.length).toBe(1);
  expect(api.state.orders[0]!.payment_mode).toBe("account");
});

test("EX12 H5: an ordinary member orders from a pickup point on account, without the contracts", async ({
  page,
}) => {
  const api = await fakeApi(page, { role: "user", copy: "pending" });
  await start(page);
  await card(page, SHOP.label).check();
  await delegation(page).selectOption(ZONES.tunis);
  await finishOrder(page, "fr", "account");
  await expect.poll(() => api.state.orders.length).toBe(1);
  expect(api.state.orders[0]!.payment_mode).toBe("account");
  expect(api.state.orders[0]!.sender.address.text).toBe(SHOP.text);
  expect(api.state.calls).not.toContain("GET /v1/contracts");
});

test("PRO-03: editing by hand shows 'Autre adresse'; choosing it clears a point's address", async ({
  page,
}) => {
  await fakeApi(page);
  await start(page);
  const other = card(page, "Autre adresse");
  await card(page, SHOP.label).check();
  await card(page, DEPOT.label).check();
  await expect(address(page)).toHaveValue(DEPOT.text);
  await address(page).fill(`${DEPOT.text} bis`);
  await expect(other).toBeChecked();
  // Typed by hand: choosing it changes nothing.
  await other.click();
  await expect(address(page)).toHaveValue(`${DEPOT.text} bis`);
  await card(page, SHOP.label).check();
  await delegation(page).selectOption(ZONES.tunis);
  await other.check();
  await expect(other).toBeChecked();
  await expect(address(page)).toHaveValue("");
  await expect(landmark(page)).toHaveValue("");
  await expect(delegation(page)).toHaveValue("");
  await expect(address(page)).toBeFocused();
});

test("PRO-03: the arrow keys walk the choices without losing the keyboard", async ({ page }) => {
  await fakeApi(page);
  await start(page);
  await card(page, SHOP.label).check();
  await card(page, SHOP.label).press("ArrowDown");
  await expect(address(page)).toHaveValue(DEPOT.text);
  await card(page, DEPOT.label).press("ArrowDown");
  await expect(card(page, "Autre adresse")).toBeChecked();
  await expect(card(page, "Autre adresse")).toBeFocused();
  await expect(address(page)).toHaveValue("");
});

test("PRO-03: two points with the same address keep the picked one checked", async ({ page }) => {
  const twin = { ...SHOP, id: uuid(604), label: "Boutique Bis" };
  await fakeApi(page, { points: [SHOP, twin] });
  await start(page);
  await card(page, twin.label).check();
  await expect(card(page, twin.label)).toBeChecked();
  await delegation(page).selectOption(ZONES.tunis);
  await card(page, SHOP.label).check();
  await expect(card(page, SHOP.label)).toBeChecked();
  await expect(delegation(page)).toHaveValue(ZONES.tunis);
});

test("PRO-03: another point picked during a zone check does not leave 'checking' on screen", async ({
  page,
}) => {
  const api = await fakeApi(page);
  let release!: () => void;
  api.state.holdZone = new Promise<void>((resolve) => (release = resolve));
  await start(page);
  await card(page, SHOP.label).check();
  await delegation(page).selectOption(ZONES.tunis);
  const checking = page.getByText(messages("fr").order.address.checking);
  await expect(checking).toBeVisible();
  await card(page, DEPOT.label).check();
  await expect(checking).toHaveCount(0);
  release();
  await expect(delegation(page)).toHaveValue("");
  await expect(checking).toHaveCount(0);
});

test("PRO-03: the only point fills an untouched address once", async ({ page }) => {
  await fakeApi(page, { points: [SHOP] });
  await start(page);
  await expect(card(page, SHOP.label)).toBeChecked();
  await expect(address(page)).toHaveValue(SHOP.text);
  await expect(landmark(page)).toHaveValue(SHOP.landmark);
  await card(page, "Autre adresse").check();
  await expect(address(page)).toHaveValue("");
  await expect(card(page, "Autre adresse")).toBeChecked();
});

test("PRO-03: what was typed while the list loaded is kept", async ({ page }) => {
  const api = await fakeApi(page, { points: [SHOP] });
  let release!: () => void;
  api.state.hold = new Promise<void>((resolve) => (release = resolve));
  await start(page);
  await address(page).fill("1 Rue Tapée");
  release();
  await expect(card(page, "Autre adresse")).toBeChecked();
  await expect(address(page)).toHaveValue("1 Rue Tapée");
});

test("PRO-03 CMD-07: the only point does not overwrite what another tab typed meanwhile", async ({
  page,
}) => {
  const api = await fakeApi(page, { points: [SHOP] });
  let release!: () => void;
  api.state.hold = new Promise<void>((resolve) => (release = resolve));
  await start(page);
  await expect(address(page)).toBeVisible();
  // The other tab's save, as this tab finds it in storage.
  await page.evaluate(() => {
    const key = "fg.order.draft.v1";
    const saved = JSON.parse(localStorage.getItem(key)!);
    saved.sender.name = "Yasmine K.";
    saved.sender.address.text = "1 Rue Tapée";
    localStorage.setItem(key, JSON.stringify(saved));
  });
  release();
  await expect(card(page, SHOP.label)).toBeVisible();
  await expect(card(page, SHOP.label)).not.toBeChecked();
  const stored = await page.evaluate(() => localStorage.getItem("fg.order.draft.v1"));
  expect(stored).toContain("Yasmine K.");
  expect(stored).toContain("1 Rue Tapée");
});

const WEST = { x: 10.1801, y: 36.7988 };
const EAST = { x: 10.1855, y: 36.8001 };

test("PRO-03 CMD-02 R201 R209: a pinned point's pin decides the délégation and goes with the order", async ({
  page,
}) => {
  const api = await fakeApi(page, { points: [{ ...SHOP, pin: EAST }, DEPOT] });
  await start(page);
  await card(page, SHOP.label).check();
  await expect(delegation(page)).toHaveValue(ZONES.marsa);
  await finishOrder(page);
  await expect.poll(() => api.state.orders.length).toBe(1);
  expect(api.state.orders[0]!.sender.address.pin).toEqual(EAST);
  expect(api.state.quotes.length).toBeGreaterThan(0);
  for (const quote of api.state.quotes)
    expect(JSON.stringify(quote)).toContain(JSON.stringify(EAST));
});

test("PRO-03 CMD-02 R201: a point without a pin drops the last pin and its délégation", async ({
  page,
}) => {
  await fakeApi(page, { points: [{ ...SHOP, pin: EAST }, DEPOT] });
  await start(page);
  await card(page, SHOP.label).check();
  await expect(delegation(page)).toHaveValue(ZONES.marsa);
  await card(page, DEPOT.label).check();
  await expect(address(page)).toHaveValue(DEPOT.text);
  await expect(delegation(page)).toHaveValue("");
  await expect
    .poll(() =>
      page.evaluate(
        () => JSON.parse(localStorage.getItem("fg.order.draft.v1")!).sender.address.pin,
      ),
    )
    .toBeNull();
});

test("PRO-03 CMD-02 R201: twins with different pins replace each other, and the pin tells them apart", async ({
  page,
}) => {
  const west = { ...SHOP, pin: WEST };
  const east = { ...SHOP, id: uuid(604), label: "Boutique Bis", pin: EAST };
  await fakeApi(page, { points: [west, east] });
  await start(page);
  await card(page, west.label).check();
  await expect(delegation(page)).toHaveValue(ZONES.tunis);
  await card(page, east.label).check();
  await expect(card(page, east.label)).toBeChecked();
  await expect(delegation(page)).toHaveValue(ZONES.marsa);
  // Nothing was picked after a reload: the draft's pin names the point.
  await page.reload();
  await expect(card(page, east.label)).toBeChecked();
  await expect(card(page, west.label)).not.toBeChecked();
});

for (const kind of ["customer", "guest"] as const) {
  test(`PRO-03: a ${kind} sees no picker and no list is asked`, async ({ page }) => {
    const api = await fakeApi(page, { kind });
    await start(page);
    await expect(address(page)).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(picker(page)).toHaveCount(0);
    expect(api.listCalls()).toBe(0);
  });
}

test("EX12: after another company signs in, only its points show; no point id is stored", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await start(page);
  await card(page, SHOP.label).check();
  await expect(address(page)).toHaveValue(SHOP.text);
  const stored = () =>
    page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
  expect(await stored()).toContain(SHOP.text);
  for (const id of [SHOP.id, DEPOT.id]) expect(await stored()).not.toContain(id);

  api.state.points = [ELSEWHERE];
  await page.evaluate(
    (value) => {
      localStorage.setItem("fg.mock.session", value);
      window.dispatchEvent(new StorageEvent("storage"));
    },
    session(OTHER_COMPANY, "merchant"),
  );
  await expect(card(page, ELSEWHERE.label)).toBeVisible();
  await expect(card(page, SHOP.label)).toHaveCount(0);
  await expect(card(page, DEPOT.label)).toHaveCount(0);
  await expect(picker(page).getByRole("radio")).toHaveCount(2);
  expect(await stored()).not.toContain(ELSEWHERE.id);
});

test("PRO-03: a failed list says so, retries, and the form still works by hand", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.failPoints = 1;
  await start(page);
  const failed = page.getByText("Impossible de charger vos points d'enlèvement.");
  await expect(failed).toBeVisible();
  await address(page).fill("1 Rue Tapée");
  await expect(address(page)).toHaveValue("1 Rue Tapée");
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(card(page, SHOP.label)).toBeVisible();
  await expect(failed).toHaveCount(0);
  await expect(card(page, "Autre adresse")).toBeChecked();
});

test("PRO-03 P06: the default point among several fills the empty address", async ({ page }) => {
  await fakeApi(page, { points: [SHOP, { ...DEPOT, is_default: true }] });
  await start(page);
  await expect(card(page, DEPOT.label)).toBeChecked();
  await expect(address(page)).toHaveValue(DEPOT.text);
});

for (const field of ["address", "landmark"] as const)
  test(`PRO-03 P06: the default point fills nothing once the person is in the ${field} field`, async ({
    page,
  }) => {
    const api = await fakeApi(page, { points: [SHOP, { ...DEPOT, is_default: true }] });
    let release = () => {};
    api.state.hold = new Promise<void>((done) => (release = done));
    await start(page);
    const input = field === "address" ? address(page) : landmark(page);
    await input.focus();
    release();
    await expect(card(page, DEPOT.label)).toBeVisible();
    await expect(card(page, DEPOT.label)).not.toBeChecked();
    await page.keyboard.type("Avenue");
    await expect(input).toHaveValue("Avenue");
    // Chosen by the person, the point still fills the address.
    await card(page, DEPOT.label).check();
    await expect(address(page)).toHaveValue(DEPOT.text);
  });

test("PRO-03 P06: the default point never replaces a typed address", async ({ page }) => {
  const api = await fakeApi(page, { points: [SHOP, { ...DEPOT, is_default: true }] });
  let release = () => {};
  api.state.hold = new Promise<void>((done) => (release = done));
  await start(page);
  await address(page).fill("1 Rue Tapée");
  release();
  await expect(card(page, DEPOT.label)).toBeVisible();
  await expect(card(page, "Autre adresse")).toBeChecked();
  await expect(address(page)).toHaveValue("1 Rue Tapée");
});

const LONG: Point[] = [
  {
    id: uuid(611),
    label: "W".repeat(120),
    text: "A".repeat(300),
    landmark: "B".repeat(300),
    pin: null,
    is_default: false,
  },
  {
    id: uuid(612),
    label: "محل الاختبار ".repeat(9).trim(),
    text: "شارع التجربة",
    landmark: "",
    pin: null,
    is_default: false,
  },
];
const many = (n: number): Point[] =>
  Array.from({ length: n }, (_, i) => ({
    id: uuid(620 + i),
    label: `Point Test ${i + 1}`,
    text: `${i + 1} Rue des Essais`,
    landmark: i === 0 ? "B".repeat(300) : "",
    pin: null,
    is_default: false,
  }));

for (const locale of ALL_LOCALES) {
  test(`PRO-03: long labels at 360 px pass axe with no horizontal scroll (${locale.code})`, async ({
    page,
  }) => {
    await fakeApi(page, { points: LONG });
    await page.setViewportSize({ width: 360, height: 800 });
    await start(page, locale.code);
    await card(page, LONG[0]!.label).check();
    await expect(address(page, locale.code)).toHaveValue(LONG[0]!.text);
    await expect(page.locator("html")).toHaveAttribute("dir", locale.dir);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page)).toEqual([]);
  });

  test(`PRO-03: seven points are a list at 360 px (${locale.code})`, async ({ page }) => {
    const m = messages(locale.code).order.pickupPoints;
    const points = many(7);
    await fakeApi(page, { points });
    await page.setViewportSize({ width: 360, height: 800 });
    await start(page, locale.code);
    const list = page.getByRole("combobox", { name: m.legend });
    await expect(list).toHaveValue("");
    await expect(page.locator('main input[name="pickup-point"]')).toHaveCount(0);
    await list.selectOption(points[0]!.id);
    await expect(address(page, locale.code)).toHaveValue(points[0]!.text);
    await expect(list).toHaveValue(points[0]!.id);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page)).toEqual([]);
    await list.selectOption("other");
    await expect(address(page, locale.code)).toHaveValue("");
    await expect(address(page, locale.code)).toBeFocused();
  });
}
