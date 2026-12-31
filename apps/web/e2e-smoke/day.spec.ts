import { randomUUID } from "node:crypto";
import { devices, expect, test, type Browser } from "@playwright/test";
import fr from "@fastgo/i18n/fr";
import {
  answered,
  call,
  DRIVER_URL,
  fillOrder,
  fillZones,
  money,
  placeMerchantOrder,
  signInThroughPage,
  staffSignIn,
  type Order,
} from "./helpers";
import { BACKOFFICE_URL, seedAccount, seedMerchant, seedStaff, stopWorker } from "./stack";
import {
  amountText,
  daySteps,
  fill,
  lead,
  person,
  read,
  recipientCode,
  type Invoice,
  type Person,
} from "./steps";

/**
 * GH-183: one whole delivery day on the real stack, nothing faked. A customer orders on an Android phone, the back
 * office confirms and dispatches, a driver delivers and hands the cash in, the cashier and the accountant close it
 * (recette T01, T14, T15, T22, T27). Each step is done by the role that has the right, in that person's own browser
 * context (the three localhost ports would share cookies in one). One serial group: a step needs the ones before it.
 *
 * The worker runs, unlike in the other files: it publishes the live events. It empties the SMS codes, so it is
 * started once the driver's first launch has read its own, and stopped at the end. The seed customer's and merchant's
 * sign-ins are made here: the file needs no other test.
 */

const office = fr.backoffice;
const app = fr.driverApp;

/** The provisional B2B cash ceiling (R304), which SMK-27 meets exactly. */
const B2B_CEILING = 1_000_000;
/** What the cashier finds missing. */
const GAP = 10_000;
/** Tunis. */
const POSITION = { latitude: 36.8, longitude: 10.18 };

type CashSession = {
  id: string;
  status: string;
  driver: { id: string; name: string };
  expected: { total_millimes?: number; freight_millimes: number; cod_millimes: number };
  counted_millimes: number | null;
  gap_millimes: number | null;
  receipts: { party: string; number: string }[];
};

test.describe("the delivery day", () => {
  test.describe.configure({ mode: "serial" });

  let customer: Person;
  let merchant: Person;
  let agent: Person;
  let logistics: Person;
  let cashier: Person;
  let accountant: Person;
  let driver: Person;

  // What one step hands to the next.
  const who = { id: "", name: "", first: "Nader", phone: "", pin: "7314", vehicle: "" };
  let customerOrder: Order;
  let merchantOrder: Order;
  let blockedOrder: Order;
  let firstInvoice: Invoice;
  let cashSession = "";

  const {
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
  } = daySteps(() => ({ agent, logistics, accountant, driver, who }));

  test.beforeAll(async ({ browser, baseURL }) => {
    customer = await person(browser, { ...devices["Pixel 7"], baseURL, locale: "fr-FR" });
    merchant = await person(browser, { baseURL });
    agent = await person(browser, { baseURL: BACKOFFICE_URL });
    logistics = await person(browser, { baseURL: BACKOFFICE_URL });
    cashier = await person(browser, { baseURL: BACKOFFICE_URL });
    accountant = await person(browser, { baseURL: BACKOFFICE_URL });
    // A desktop browser at a phone's width: no permissions screen (Android app and iPhone only).
    driver = await person(browser, {
      baseURL: DRIVER_URL,
      viewport: { width: 390, height: 844 },
      permissions: ["geolocation"],
      geolocation: POSITION,
    });
  });

  test.afterAll(async () => {
    try {
      stopWorker();
    } finally {
      for (const each of [customer, merchant, agent, logistics, cashier, accountant, driver])
        await each?.context.close();
    }
  });

  // ── Reads of the day alone ──────────────────────────────────────────────────────────────────────

  /** A refusal of the assignment route: its status and its reason, and no mission written for the driver. */
  async function refused(order: Order, status: number, reason: string) {
    for (const via of ["app", "phone"] as const) {
      const answer = await assign(order, via);
      expect(answer.status, `${reason} (${via}): ${JSON.stringify(answer.json)}`).toBe(status);
      expect(JSON.stringify(answer.json), `the reason, ${via}`).toContain(`"${reason}"`);
    }
    expect(
      (await missions()).filter((m) => m.tracking_number === order.tracking_number),
      "nothing was written",
    ).toEqual([]);
  }

  /** A06: the driver's card says why, and has neither the app's offer nor the yes by phone. */
  async function notOffered(order: Order, reason: string) {
    const card = await driverCard(order);
    const drivers = office.dispatch.drivers;
    await expect(card).toContainText(reason);
    await expect(card).toContainText(drivers.notEligible);
    for (const label of [drivers.offerAria, drivers.phoneAria])
      await expect(
        card.getByRole("button", { name: fill(label, { name: who.name }), exact: true }),
      ).toHaveCount(0);
    return card;
  }

  const session = () => read<CashSession>(cashier.page, `/v1/cash-sessions/${cashSession}`);

  /** R104: COD needs an approved contract, which an admin drafts and the operations approve. A second run finds it. */
  async function approveContract(browser: Browser, of: Person) {
    const { contract } = await read<{ contract: string | null }>(of.page, "/v1/me");
    if (contract === "validated") return;
    const { id } = await read<{ id: string }>(of.page, "/v1/me/company");
    const staff = await seedStaff();
    let url = "/v1/contracts";
    let body: object | undefined = {
      company_id: id,
      credit_limit_millimes: 0,
      payment_terms_days: 30,
      cod_cycle: "weekly",
    };
    for (const [account, status] of [
      [staff.admin, 201],
      [staff.operations, 200],
    ] as const) {
      const each = await person(browser, { baseURL: BACKOFFICE_URL });
      try {
        await staffSignIn(each.page, account);
        const answer = await call(each.page, "POST", url, body, {
          "Idempotency-Key": randomUUID(),
        });
        expect(answer.status, `POST ${url}: ${JSON.stringify(answer.json)}`).toBe(status);
        url = `/v1/contracts/${(answer.json as { id: string }).id}/approve`;
        body = undefined;
      } finally {
        await each.context.close();
      }
    }
  }

  // ── The day ─────────────────────────────────────────────────────────────────────────────────────────────────────

  test("SMK-20 BO-11 LIV-01 R302: the day opens: a new driver, their phone, zones, a vehicle with an expired insurance, on duty", async () => {
    test.setTimeout(180_000);
    const staff = await seedStaff();
    for (const [each, account] of [
      [agent, staff.agent],
      [logistics, staff.logistics],
      [cashier, staff.cashier],
      [accountant, staff.accountant],
    ] as const)
      await staffSignIn(each.page, account);

    await newDriver("Jour", "2020-01-01");
    await goOnDuty();
  });

  test("SMK-21 T01 R209: the customer orders on an Android phone; the agent sees it arrive by itself", async () => {
    test.setTimeout(120_000);
    const seed = await seedAccount();
    await signInThroughPage(customer.page, seed);

    // The agent's screen is open before the order exists, and its live channel has answered.
    const desk = agent.page;
    const ready = new Promise<void>((done) =>
      desk.on("websocket", (socket) =>
        socket.on("framereceived", ({ payload }) => {
          if (String(payload).includes('"ready"')) done();
        }),
      ),
    );
    await desk.goto(`${BACKOFFICE_URL}/fr/a-confirmer`);
    await ready;
    await desk.evaluate(() => Object.assign(window, { notReloaded: true }));

    const page = customer.page;
    await fillZones(page);
    await fillOrder(page, seed.phone);
    await page.getByRole("button", { name: fr.cmd.continue }).click();
    await expect(page).toHaveURL(/\/commander\/service$/);
    await page.getByRole("radio", { name: /Standard/ }).click();
    await page.getByRole("button", { name: fr.order.service.submit }).click();
    await expect(page).toHaveURL(/\/commander\/verification$/);
    const delivery = page.getByRole("radio", {
      name: new RegExp(fr.order.review.payments.cashDelivery.title),
    });
    await delivery.click();
    await expect(delivery).toBeChecked();
    await page.getByRole("checkbox", { name: /CGV/ }).check();
    // The sender also accepts to bear the carriage and the return if the recipient refuses the parcel.
    await page.getByRole("checkbox", { name: /refuse le colis/ }).check();
    const created = page.waitForResponse(answered("POST", "/v1/orders"));
    await page.getByRole("button", { name: fr.order.review.submit }).click();
    const response = await created;
    expect(response.status(), "the API creates the order").toBe(201);
    customerOrder = (await response.json()) as Order;
    await expect(page).toHaveURL(/\/fr\/commander\/confirmation\?n=FG-/);

    // No reload, no navigation: the row comes with the live event.
    await expect(
      desk.getByRole("row").filter({ hasText: customerOrder.tracking_number }),
    ).toContainText(money(customerOrder.total_millimes));
    expect(await desk.evaluate(() => "notReloaded" in window), "the same page").toBe(true);
  });

  test("SMK-22 T14 R301: an order not yet confirmed cannot be assigned; the agent confirms it", async () => {
    await refused(customerOrder, 409, "notAssignable");
    expect((await orderDetail(customerOrder)).status).toBe("received");
    await confirm(customerOrder);
  });

  test("SMK-23 T14 R302: an expired insurance, then an expired inspection, block the driver", async () => {
    await refused(customerOrder, 422, "insuranceExpired");
    await notOffered(customerOrder, office.dispatch.reasons.insuranceExpired);

    const change = async (insurance: string, inspection: string) => {
      const saved = await call(logistics.page, "PATCH", `/v1/vehicles/${who.vehicle}`, {
        insurance_until: insurance,
        inspection_until: inspection,
      });
      expect(saved.status, `updateVehicle: ${JSON.stringify(saved.json)}`).toBe(200);
    };
    await change("2099-12-31", "2020-01-01");
    await refused(customerOrder, 422, "inspectionExpired");
    await notOffered(customerOrder, office.dispatch.reasons.inspectionExpired);
    await change("2099-12-31", "2099-12-31");
  });

  test("SMK-24 LIV-05: offered from A06, accepted, picked up; the delivery accepted", async () => {
    test.setTimeout(150_000);
    await dispatch(customerOrder, "app");
    await acceptOffer("pickup");
    await pickUp(customerOrder);
    await acceptOffer("delivery");
  });

  test("SMK-25 T15 R401 R406: no hand-over without the code; the recipient's code delivers and the cash is entered", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(150_000);
    const page = driver.page;
    const mission = await arriveAndHand(customerOrder);
    const submit = page.getByRole("button", { name: app.code.submit });
    await expect(submit).toBeDisabled();

    const code = await recipientCode(browser, baseURL!, customerOrder);
    const wrong = code === "0000" ? "1111" : "0000";
    await typeCode(code.slice(0, -1));
    await expect(submit, "three digits are not a code").toBeDisabled();
    for (let digit = 1; digit < code.length; digit++)
      await page.getByRole("button", { name: app.code.erase }).click();

    // The API: a proof that proves nothing is refused too.
    const bare = await call(
      page,
      "POST",
      `/v1/parcels/${mission.parcels.items[0]!.parcel_id}/proofs`,
      {
        event_id: randomUUID(),
        occurred_at: new Date().toISOString(),
        client_sent_at: new Date().toISOString(),
      },
      { "Idempotency-Key": randomUUID() },
    );
    expect(bare.status, `a hand-over with no proof: ${JSON.stringify(bare.json)}`).toBe(400);

    await typeCode(wrong);
    const guess = page.waitForResponse(
      (r) => r.request().method() === "POST" && /\/v1\/parcels\/[^/]+\/proofs$/.test(r.url()),
    );
    await submit.click();
    const judged = await guess;
    expect(judged.status(), "the server refuses a wrong code").toBe(422);
    expect(await judged.text()).toContain('"codeInvalid"');
    await expect(page.getByRole("alert")).toContainText(lead(app.code.wrong));
    const waiting = await orderDetail(customerOrder);
    expect(waiting.status, "still not delivered").toBe("in_transit");
    expect(waiting.parcels.map((p) => p.status)).toEqual(["in_transit"]);

    await handOver(customerOrder, code, customerOrder.total_millimes);
  });

  test("SMK-26 T22 R601 R603: the invoice is made with the delivery, at the order's total", async () => {
    const delivered = (await orderDetail(customerOrder)).events.find(
      (e) => e.status === "delivered",
    );
    expect(delivered, "the delivered event").toBeDefined();
    firstInvoice = await invoiceOf(customerOrder);
    const year = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Tunis",
      year: "numeric",
    }).format(new Date(firstInvoice.issued_at));
    expect(firstInvoice.number).toMatch(new RegExp(`^FAC-${year}-\\d{7}$`));
    expect(firstInvoice.total_millimes).toBe(customerOrder.total_millimes);
    const gap = Math.abs(Date.parse(firstInvoice.issued_at) - Date.parse(delivered!.at));
    expect(gap, "issued within a minute of the delivery, both server times").toBeLessThan(60_000);

    await customer.page.goto("/fr/compte/factures");
    await expect(
      customer.page.getByRole("row").filter({ hasText: firstInvoice.number }),
    ).toContainText(money(customerOrder.total_millimes));
    await accountant.page.goto(`${BACKOFFICE_URL}/fr/factures`);
    await expect(
      accountant.page.getByRole("row").filter({ hasText: firstInvoice.number }),
    ).toContainText(money(customerOrder.total_millimes));
  });

  test("SMK-27 T22 R603 T14 R304: a merchant's COD order up to the ceiling; no gap in the numbers; the next cash order is refused", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    const seed = await seedMerchant();
    await signInThroughPage(merchant.page, seed);
    await expect(merchant.page).toHaveURL(/\/fr\/pro$/);
    const origin = new URL(baseURL!).origin;
    await approveContract(browser, merchant);
    merchantOrder = await placeMerchantOrder(merchant.page, origin, seed, {
      paymentMode: "cashDelivery",
      cod: (price) => B2B_CEILING - price,
    });
    blockedOrder = await placeMerchantOrder(merchant.page, origin, seed);

    await agent.page.goto(`${BACKOFFICE_URL}/fr/a-confirmer`);
    await confirm(merchantOrder);
    await confirm(blockedOrder);

    await dispatch(merchantOrder, "phone");
    await pickUp(merchantOrder);
    await acceptOffer("delivery");
    await arriveAndHand(merchantOrder);
    const code = await recipientCode(browser, baseURL!, merchantOrder);
    await handOver(merchantOrder, code, B2B_CEILING);

    const second = await invoiceOf(merchantOrder);
    // The count starts again each year (R603): only a run across 31 December, midnight in Tunis, would fail here.
    const sequence = (invoice: Invoice) => Number(invoice.number.slice(-7));
    expect(sequence(second), `after ${firstInvoice.number}: ${second.number}`).toBe(
      sequence(firstInvoice) + 1,
    );
    expect(second.total_millimes).toBe(merchantOrder.total_millimes);

    await refused(blockedOrder, 422, "cashCeiling");
    const card = await notOffered(blockedOrder, office.dispatch.reasons.cashCeiling);
    // R304 D8: the logistics manager is offered the approval over the ceiling instead.
    await expect(
      card.getByRole("button", {
        name: fill(office.dispatch.drivers.approveOfferAria, { name: who.name }),
      }),
    ).toBeVisible();
  });

  test("SMK-28 T27 R702 R703 R705: the caisse is handed in with a gap, two receipts, the accountant settles it", async () => {
    test.setTimeout(150_000);
    const expected = customerOrder.total_millimes + B2B_CEILING;
    const counted = expected - GAP;
    const phone = driver.page;
    const tabs = phone.getByRole("navigation", { name: app.tabs.label });
    await tabs.getByRole("link", { name: app.tabs.cash }).click();
    await expect(phone.getByTestId("cash-total")).toContainText(money(expected));
    await phone.getByRole("link", { name: app.cash.handover }).click();
    const declared = phone.waitForResponse(
      (r) =>
        r.request().method() === "POST" && /\/v1\/cash-sessions\/[^/]+\/handover$/.test(r.url()),
    );
    await phone.getByRole("button", { name: app.handover.declare }).click();
    const declaration = (await (await declared).json()) as CashSession;
    cashSession = declaration.id;
    await expect(phone.getByTestId("declared")).toContainText(money(expected));
    expect((await session()).status).toBe("declared");

    const desk = cashier.page;
    await desk.goto(`${BACKOFFICE_URL}/fr/caisses`);
    await desk.getByRole("button", { name: fill(office.cash.open, { name: who.name }) }).click();
    const panel = desk.locator("main aside");
    await expect(panel).toContainText(money(expected));
    await panel.getByRole("textbox", { name: office.cash.count.amount }).fill(amountText(counted));
    await panel.getByRole("button", { name: office.cash.count.submit }).click();
    await expect(panel).toContainText(office.cash.count.reasonMissing);
    const count = (body: Record<string, unknown>) =>
      call(desk, "POST", `/v1/cash-sessions/${cashSession}/count`, body, {
        "Idempotency-Key": randomUUID(),
      });
    const bare = await count({ counted_millimes: counted });
    expect(bare.status, `a gap without a reason: ${JSON.stringify(bare.json)}`).toBe(422);
    expect(JSON.stringify(bare.json)).toContain('"reasonRequired"');
    // R705: the cashier cannot send an expected amount of their own.
    const bent = await count({
      counted_millimes: counted,
      expected_millimes: counted,
      reason: "Billet manquant",
    });
    expect(bent.status, `an expected amount sent: ${JSON.stringify(bent.json)}`).toBe(400);
    expect((await session()).status, "nothing was counted").toBe("declared");
    await panel.getByRole("textbox", { name: office.cash.count.reason }).fill("Billet manquant");
    await panel.getByRole("button", { name: office.cash.count.submit }).click();
    await expect(desk.getByText(office.cash.count.done)).toBeVisible();

    await expect(phone.getByTestId("counted")).toContainText(money(counted), { timeout: 30_000 });
    await expect(phone.getByTestId("gap")).toContainText(money(GAP));
    await phone.getByRole("button", { name: app.handover.agree }).click();
    const receipts = phone.getByRole("listitem").filter({ hasText: "RC-" });
    await expect(receipts).toHaveCount(2);
    await expect(receipts.filter({ hasText: app.handover.receipt.driver })).toHaveCount(1);
    await expect(receipts.filter({ hasText: app.handover.receipt.cashier })).toHaveCount(1);
    const after = await session();
    expect(after).toMatchObject({ counted_millimes: counted, gap_millimes: -GAP });
    expect(after.receipts).toHaveLength(2);

    await desk.goto(`${BACKOFFICE_URL}/fr/caisses?caisse=${cashSession}`);
    for (const receipt of after.receipts) await expect(panel).toContainText(receipt.number);
    // R705: the one who counted does not settle the gap: no form, and the API refuses.
    await expect(panel.getByRole("button", { name: office.cash.resolve.submit })).toHaveCount(0);
    const own = await call(
      desk,
      "POST",
      `/v1/cash-sessions/${cashSession}/resolve`,
      { decision: "justified", reason: "Ma propre caisse" },
      { "Idempotency-Key": randomUUID() },
    );
    expect(own.status, `the cashier resolves: ${JSON.stringify(own.json)}`).toBe(403);
    // The API's own refusal, not a block of the WAF.
    expect(JSON.stringify(own.json)).toContain('"ACCESS_DENIED"');

    // R703: the gap raised an alert for the accountant.
    const books = accountant.page;
    const alerts = await read<{ items: unknown[] }>(books, "/v1/alerts?kind=cashGap&state=open");
    expect(JSON.stringify(alerts.items), "the cashGap alert").toContain(who.id);
    await books.goto(`${BACKOFFICE_URL}/fr/caisses?caisse=${cashSession}`);
    const file = books.locator("main aside");
    await file
      .getByRole("textbox", { name: office.cash.resolve.reason })
      .fill("Billet abîmé, constaté");
    await file.getByRole("button", { name: office.cash.resolve.submit }).click();
    await expect(books.getByText(office.cash.resolve.done)).toBeVisible();
    expect((await session()).status).toBe("closed");
  });

  test("SMK-29 R304: once the caisse is in, the blocked order goes to the driver; then the day is put away", async () => {
    await dispatch(blockedOrder, "app");
    const offered = await missionOf(blockedOrder, "pickup");
    expect(offered.status).toBe("proposed");

    const back = await call(
      logistics.page,
      "DELETE",
      `/v1/dispatch/assignments?mission_id=${offered.id}&from=proposed`,
      undefined,
      { "Idempotency-Key": randomUUID() },
    );
    expect(back.status, `taken back: ${JSON.stringify(back.json)}`).toBe(200);
    const canceled = await call(
      logistics.page,
      "POST",
      `/v1/orders/${blockedOrder.id}/cancel`,
      { accepted_fee: "none" },
      { "Idempotency-Key": randomUUID() },
    );
    expect(canceled.status, `canceled: ${JSON.stringify(canceled.json)}`).toBeLessThan(300);

    const phone = driver.page;
    await phone.goto(`${DRIVER_URL}/fr/missions`);
    await phone.getByRole("button", { name: app.home.goOff }).click();
    await expect(phone.getByRole("heading", { name: app.home.offTitle })).toBeVisible();

    // Every refusal of the day was asked for: the cashier's own try above, and no other.
    expect({
      customer: customer.forbidden,
      merchant: merchant.forbidden,
      agent: agent.forbidden,
      logistics: logistics.forbidden,
      cashier: cashier.forbidden,
      accountant: accountant.forbidden,
      driver: driver.forbidden,
    }).toEqual({
      customer: [],
      merchant: [],
      agent: [],
      logistics: [],
      cashier: [`POST /v1/cash-sessions/${cashSession}/resolve`],
      accountant: [],
      driver: [],
    });
  });
});
