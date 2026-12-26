import { randomUUID } from "node:crypto";
import { devices, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import fr from "@fastgo/i18n/messages/fr.json";
import {
  answered,
  call,
  DRIVER_URL,
  driverFirstLaunch,
  FROM_ZONE,
  money,
  refusals,
  TO_ZONE,
  type Order,
} from "./helpers";
import { BACKOFFICE_URL, driverPhone, recipientToken, startWorker } from "./stack";

/**
 * The steps of a delivery that the real-stack rehearsals share (day.spec.ts, money.spec.ts): each one is done on the open
 * page of the person who has the right. Nothing here fakes an answer.
 */

const office = fr.backoffice;
const app = fr.driverApp;

export type Person = { context: BrowserContext; page: Page; forbidden: string[] };
export type Mission = {
  id: string;
  order_id?: string;
  tracking_number?: string;
  kind: "pickup" | "delivery";
  status: string;
  parcels: { items: { parcel_id: string; barcode: string }[] };
};
export type Invoice = { id: string; number: string; issued_at: string; total_millimes: number };
export type OrderDetail = Order & {
  events: { status: string; at: string }[];
  parcels: { status: string }[];
};
/** The driver a rehearsal creates: `newDriver` fills in the rest. */
export type Who = {
  id: string;
  name: string;
  first: string;
  phone: string;
  pin: string;
  vehicle: string;
};
/** The open pages of the people who take part, and the driver. */
export type Team = {
  agent: Person;
  logistics: Person;
  accountant: Person;
  driver: Person;
  who: Who;
};

/** `1000000` as the form field takes it: `1000,000`. Integers only. */
export const amountText = (millimes: number) =>
  `${Math.floor(millimes / 1000)},${String(millimes % 1000).padStart(3, "0")}`;

export const fill = (text: string, values: Record<string, string>) =>
  Object.entries(values).reduce((out, [key, value]) => out.replace(`{${key}}`, value), text);

/** The text of a catalog message before its first tag or argument. */
export const lead = (text: string) => text.split(/<|\{/)[0]!.trim();

/** A person of the day: their own browser context, and every 403 it got. */
export async function person(
  browser: Browser,
  options: Parameters<Browser["newContext"]>[0] = {},
): Promise<Person> {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    locale: "fr-FR",
    ...options,
  });
  return { context, page: await context.newPage(), forbidden: refusals(context) };
}

export async function read<T>(page: Page, url: string): Promise<T> {
  const answer = await call(page, "GET", url);
  expect(answer.status, `GET ${url}: ${JSON.stringify(answer.json)}`).toBe(200);
  return answer.json as T;
}

/** The recipient's own phone: the personal link, which shows the code. */
export async function recipientCode(browser: Browser, baseURL: string, order: Order) {
  const recipient = await person(browser, { ...devices["Pixel 7"], baseURL, locale: "fr-FR" });
  try {
    await recipient.page.goto(`/fr/d/${recipientToken(order.id)}`);
    const shown = recipient.page.getByTestId("delivery-code");
    // Four digits (R401), not the six of the SMS codes.
    await expect(shown).toHaveText(/^\d{4}$/);
    await expect(recipient.page.getByText(order.tracking_number)).toBeVisible();
    expect(recipient.forbidden, "403 answers of the recipient").toEqual([]);
    return (await shown.innerText()).trim();
  } finally {
    await recipient.context.close();
  }
}

/** The steps done on the team's open pages. The team is asked at each step: its pages open in `beforeAll`. */
export function daySteps(team: () => Team) {
  const orderDetail = (order: Order) =>
    read<OrderDetail>(team().logistics.page, `/v1/orders/${order.id}`);

  const missions = async () =>
    (await read<{ items: Mission[] }>(team().driver.page, "/v1/missions")).items;

  const assign = (order: Order, via: "app" | "phone" = "app") =>
    call(
      team().logistics.page,
      "POST",
      "/v1/dispatch/assignments",
      { order_id: order.id, driver_id: team().who.id, via },
      { "Idempotency-Key": randomUUID() },
    );

  /** A05: the agent confirms through the screen. */
  async function confirm(order: Order) {
    const page = team().agent.page;
    const code = order.tracking_number;
    await page
      .getByRole("button", { name: fill(office.orders.toConfirm.confirmLabel, { code }) })
      .click();
    const confirmed = page.waitForResponse(answered("POST", `/v1/orders/${order.id}/confirm`));
    await page
      .getByRole("dialog")
      .getByRole("button", { name: office.orders.actions.confirmDialog.submit })
      .click();
    expect((await confirmed).status(), "the agent confirms").toBe(200);
    await expect(page.getByRole("row").filter({ hasText: code })).toHaveCount(0);
    expect((await orderDetail(order)).status).toBe("confirmed");
  }

  /** A06: the order picked in the queue; the driver's card in the ranked list. */
  async function driverCard(order: Order) {
    const page = team().logistics.page;
    await page.goto(`${BACKOFFICE_URL}/fr/dispatch`);
    await page
      .getByRole("button", {
        name: fill(office.dispatch.queue.selectAria, { code: order.tracking_number }),
      })
      .click();
    return page
      .getByRole("list", { name: office.dispatch.drivers.list })
      .getByRole("listitem")
      .filter({ hasText: team().who.name });
  }

  /** A06: offer in the app, or record a yes given by phone, through the screen. */
  async function dispatch(order: Order, via: "app" | "phone") {
    const card = await driverCard(order);
    const drivers = office.dispatch.drivers;
    const label = via === "app" ? drivers.offerAria : drivers.phoneAria;
    await card
      .getByRole("button", { name: fill(label, { name: team().who.name }), exact: true })
      .click();
    const sent = team().logistics.page.waitForResponse(
      answered("POST", "/v1/dispatch/assignments"),
    );
    await team()
      .logistics.page.getByRole("button", { name: office.dispatch.confirm.confirm, exact: true })
      .click();
    expect((await sent).status(), `assigned (${via})`).toBe(201);
  }

  /** The offer rings on the driver's phone by itself; accepted there. */
  async function acceptOffer(kind: Mission["kind"]) {
    const alert = team().driver.page.getByRole("alertdialog");
    await expect(alert).toBeVisible({ timeout: 30_000 });
    const accepted = team().driver.page.waitForResponse(
      (r) => r.request().method() === "POST" && /\/v1\/missions\/[^/]+\/accept$/.test(r.url()),
    );
    await alert.getByRole("button", { name: app.alert.accept }).click();
    expect((await accepted).status(), `the ${kind} offer is accepted`).toBe(200);
  }

  /** The driver's mission of this order and leg, from the API. */
  async function missionOf(order: Order, kind: Mission["kind"]) {
    let found: Mission | undefined;
    await expect
      .poll(
        async () => {
          found = (await missions()).find(
            (m) => m.tracking_number === order.tracking_number && m.kind === kind,
          );
          return found?.status;
        },
        { message: `the ${kind} mission` },
      )
      .toBeDefined();
    return found!;
  }

  /**
   * LIV-05: arrived, the barcode typed by hand, picked up. `cash` is the freight a cash order pays at the pickup
   * (R303): the driver app asks for it before it says the pickup is done. The delivery offer that follows the pickup
   * rings over that screen (a modal dialog), so it is accepted first: whether it beats a tap on the amount is a race.
   */
  async function pickUp(order: Order, cash?: number) {
    const page = team().driver.page;
    const mission = await missionOf(order, "pickup");
    await page.goto(`${DRIVER_URL}/fr/missions/${mission.id}`);
    await page.getByRole("button", { name: app.pickup.arrive }).click();
    await page.getByRole("link", { name: app.pickup.scan }).click();
    for (const parcel of mission.parcels.items) {
      await page.getByLabel(app.scan.manualLabel).fill(parcel.barcode);
      await page.getByRole("button", { name: app.scan.add }).click();
    }
    await page.getByRole("button", { name: app.scan.confirm }).click();
    if (cash === undefined) await expect(page.getByText(app.pickup.doneNotice)).toBeVisible();
    else {
      await expect(page).toHaveURL(/\/especes$/);
      await acceptOffer("delivery");
      await expect(page.getByTestId("expected")).toContainText(money(cash));
      const entered = page.waitForResponse(
        (r) => r.request().method() === "POST" && /\/v1\/missions\/[^/]+\/cash$/.test(r.url()),
      );
      await page.getByRole("button", { name: app.cashEntry.asExpected }).click();
      expect((await entered).status(), "the freight taken at the pickup").toBeLessThan(300);
    }
    // With the delivery accepted already, the order is on its way.
    await expect
      .poll(async () => (await orderDetail(order)).status, { message: "picked up on the API" })
      .toBe(cash === undefined ? "picked_up" : "in_transit");
  }

  /** The delivery leg open and arrived, on the screen of the first parcel's code. */
  async function arriveAndHand(order: Order) {
    const page = team().driver.page;
    const mission = await missionOf(order, "delivery");
    await page.goto(`${DRIVER_URL}/fr/missions/${mission.id}`);
    await page.getByRole("button", { name: app.pickup.arrive }).click();
    const barcode = mission.parcels.items[0]!.barcode;
    await page.getByRole("link", { name: fill(app.delivery.handFor, { barcode }) }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(app.code.title);
    return mission;
  }

  async function typeCode(code: string) {
    for (const digit of code)
      await team().driver.page.getByRole("button", { name: digit, exact: true }).click();
  }

  /** The right code, then AL12: the cash received is the expected amount. */
  async function handOver(order: Order, code: string, cash: number) {
    const page = team().driver.page;
    await typeCode(code);
    await page.getByRole("button", { name: app.code.submit }).click();
    await expect(page).toHaveURL(/\/especes$/);
    await expect(page.locator("main")).toContainText(money(cash));
    const entered = page.waitForResponse(
      (r) => r.request().method() === "POST" && /\/v1\/missions\/[^/]+\/cash$/.test(r.url()),
    );
    await page.getByRole("button", { name: app.cashEntry.asExpected }).click();
    expect((await entered).status(), "the cash entry").toBeLessThan(300);
    await expect(page).toHaveURL(/\/termine$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(app.deliveryDone.title);
    await expect
      .poll(async () => (await orderDetail(order)).status, { message: "delivered on the API" })
      .toBe("delivered");
    await page.getByRole("link", { name: app.deliveryDone.next }).click();
  }

  /** The invoice of an order, as the accountant reads it. */
  async function invoiceOf(order: Order) {
    const list = await read<{ items: Invoice[] }>(team().accountant.page, "/v1/invoices");
    for (const item of list.items) {
      const detail = await read<{ lines: { tracking_number: string }[] }>(
        team().accountant.page,
        `/v1/invoices/${item.id}`,
      );
      if (detail.lines.some((l) => l.tracking_number === order.tracking_number)) return item;
    }
    throw new Error(`no invoice holds ${order.tracking_number}`);
  }

  /**
   * The day's opening: logistics creates a driver and opens their phone registration, the driver's first launch, then
   * the zones and a vehicle. `label` tells the rehearsals apart. The worker must not run: the SMS code is read.
   */
  async function newDriver(label: string, insuranceUntil: string) {
    const { who, logistics, driver } = team();
    who.phone = driverPhone();
    const digits = who.phone.slice(-6);
    who.name = `${who.first} ${label}${digits}`;
    const back = logistics.page;
    const made = await call(back, "POST", "/v1/drivers", { name: who.name, phone: who.phone });
    expect(made.status, `createDriver by logistics: ${JSON.stringify(made.json)}`).toBe(201);
    who.id = (made.json as { driver_id: string }).driver_id;
    const open = await call(back, "POST", `/v1/drivers/${who.id}/phone-registration`, {
      phone: who.phone,
    });
    expect(open.status, `phone registration: ${JSON.stringify(open.json)}`).toBe(200);

    await driverFirstLaunch(driver.page, who.phone, who.pin);
    await expect(driver.page.getByRole("heading", { name: app.home.offTitle })).toBeVisible();

    const { zones } = await read<{ zones: { id: string; name: string }[] }>(back, "/v1/services");
    const covered = [FROM_ZONE, TO_ZONE].map((name) => zones.find((z) => z.name === name)!.id);
    const profile = await call(back, "PATCH", `/v1/drivers/${who.id}/profile`, { zones: covered });
    expect(profile.status, `zones: ${JSON.stringify(profile.json)}`).toBe(200);
    const vehicle = await call(back, "POST", "/v1/vehicles", {
      name: `Moto ${label}${digits}`,
      kind: "moto",
      plate: `${digits.slice(0, 3)} TU ${digits.slice(-4)}`,
      driver_id: who.id,
      insurance_until: insuranceUntil,
      inspection_until: "2099-12-31",
    });
    expect(vehicle.status, `vehicle: ${JSON.stringify(vehicle.json)}`).toBe(201);
    who.vehicle = (vehicle.json as { id: string }).id;
  }

  /** The worker starts (it offers missions and publishes the live events), and the driver goes on duty. */
  async function goOnDuty() {
    const phone = team().driver.page;
    startWorker();
    await phone.getByRole("button", { name: app.home.goOn }).click();
    await expect(phone.getByRole("heading", { level: 1 })).toHaveText(app.missions.header);
  }

  return {
    orderDetail,
    missions,
    assign,
    newDriver,
    goOnDuty,
    confirm,
    driverCard,
    dispatch,
    acceptOffer,
    missionOf,
    pickUp,
    arriveAndHand,
    typeCode,
    handOver,
    invoiceOf,
  };
}
