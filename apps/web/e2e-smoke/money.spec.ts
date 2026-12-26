import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import fr from "@fastgo/i18n/messages/fr.json";
import {
  answered,
  call,
  DRIVER_URL,
  FROM_ZONE,
  money,
  placeMerchantOrder,
  sendMerchantOrder,
  signInThroughPage,
  staffSignIn,
  TO_ZONE,
  type Order,
} from "./helpers";
import {
  BACKOFFICE_URL,
  daysAgo,
  merchantPhone,
  seedAccount,
  seedMerchant,
  seedStaff,
  smsCode,
  stopWorker,
  type SeedAccount,
} from "./stack";
import { amountText, daySteps, fill, person, read, recipientCode, type Person } from "./steps";

/**
 * The money rehearsal on the real stack, nothing faked: a merchant imports a file, two parcels are delivered with their
 * COD, one fails and comes back, the cash is counted, the COD is paid back, the month is invoiced, a claim ends in a
 * credit note and is archived (recette T08, T18, T24, T25, T28, T30). Each step is done by the role that has the right
 * in the cahier, in that person's own browser context. One serial group: a step needs the ones before it.
 *
 * The merchant is new at each run: a payout and a monthly draft are unique per company and period. Three rules need days
 * to pass (a counted caisse before a Tuesday, a finished month, a claim closed 30 days): the test first proves each
 * rule on the real date, then moves the stored dates back (smoke/days-ago.sh).
 */

const app = fr.driverApp;
const office = fr.backoffice;
const claims = fr.claims;

/** Tunis. */
const POSITION = { latitude: 36.8, longitude: 10.18 };
/** The COD of the three good lines of the file, in millimes: odd amounts, so a wrong sum shows. */
const COD = { a: 31_517, b: 47_209, c: 18_663 };
const CREDIT = 2_345;
const NOTE = "Note interne de test : ne jamais montrer au client";
const ANSWER = "Nous regardons votre demande.";

type ImportReport = {
  valid_count: number;
  refused_count: number;
  total_millimes: number;
  lines: {
    line: number;
    status: string;
    recipient_name: string;
    price_millimes: number | null;
    order_id: string | null;
    tracking_number: string | null;
    errors: { name: string; reason: string }[];
  }[];
};
type Parcel = {
  parcel_id: string;
  barcode: string;
  status: string;
  attempts: number;
  return_fee_millimes: number;
};
type InvoiceLine = { tracking_number: string; kind: string; net_millimes: number };
type Invoice = {
  id: string;
  number: string;
  issued_at: string;
  net_millimes: number;
  vat_millimes: number | null;
  total_millimes: number;
  due_millimes: number;
  status: string;
  credit_notes?: unknown[];
  lines: InvoiceLine[];
};
type Payout = {
  id: string;
  status: string;
  parcel_count: number;
  collected_millimes: number;
  fees_millimes: number;
  deducted_millimes: number;
  net_millimes: number;
  lines: { barcode: string; cod_millimes: number; collected_millimes: number }[];
};
type CreditNote = { id: string; number: string | null; status: string };

/** `31517` as the merchant's file writes it: `31.517`. */
const csvAmount = (millimes: number) => amountText(millimes).replace(",", ".");

const today = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tunis" }).format(new Date());

/** The latest Tuesday that is not after today, in Tunis (FIN-08). */
function latestTuesday(): string {
  const day = new Date(`${today()}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 5) % 7));
  return day.toISOString().slice(0, 10);
}

/** A refusal of the API: its status, and the reason or code it gives. */
function expectRefusal(answer: { status: number; json: unknown }, status: number, reason: string) {
  expect(answer.status, `${reason}: ${JSON.stringify(answer.json)}`).toBe(status);
  expect(JSON.stringify(answer.json)).toContain(`"${reason}"`);
}

const keyed = (page: Page, method: string, url: string, body?: unknown) =>
  call(page, method, url, body, { "Idempotency-Key": randomUUID() });

async function send<T>(page: Page, url: string, body: unknown, status = 201): Promise<T> {
  const answer = await keyed(page, "POST", url, body);
  expect(answer.status, `POST ${url}: ${JSON.stringify(answer.json)}`).toBe(status);
  return answer.json as T;
}

/** A file the server keeps: the answer is a real PDF. */
async function expectPdf(page: Page, url: string) {
  const file = await page.request.get(url);
  expect(file.status(), `GET ${url}`).toBe(200);
  expect(file.headers()["content-type"]).toContain("application/pdf");
  expect((await file.body()).subarray(0, 5).toString()).toBe("%PDF-");
}

test.describe("the money rehearsal", () => {
  test.describe.configure({ mode: "serial" });

  let merchant: Person;
  let otherMerchant: Person;
  let individual: Person;
  let agent: Person;
  let logistics: Person;
  let cashier: Person;
  let accountant: Person;
  let operations: Person;
  let support: Person;
  let admin: Person;
  let driver: Person;

  // What one step hands to the next.
  const who = { id: "", name: "", first: "Sami", phone: "", pin: "5208", vehicle: "" };
  let account: SeedAccount;
  let companyId = "";
  let orderA: Order;
  let orderB: Order;
  let orderC: Order;
  let orderD: Order;
  let returnFee = 0;
  let cashSession = "";
  let monthly: Invoice;
  let claim = "";
  let credit: CreditNote;

  const {
    orderDetail,
    newDriver,
    goOnDuty,
    confirm,
    dispatch,
    acceptOffer,
    missionOf,
    pickUp,
    arriveAndHand,
    handOver,
  } = daySteps(() => ({ agent, logistics, accountant, driver, who }));

  test.beforeAll(async ({ browser, baseURL }) => {
    merchant = await person(browser, { baseURL });
    otherMerchant = await person(browser, { baseURL });
    individual = await person(browser, { baseURL });
    const back = () => person(browser, { baseURL: BACKOFFICE_URL });
    agent = await back();
    logistics = await back();
    cashier = await back();
    accountant = await back();
    operations = await back();
    support = await back();
    admin = await back();
    driver = await person(browser, {
      baseURL: DRIVER_URL,
      viewport: { width: 390, height: 844 },
      permissions: ["geolocation"],
      geolocation: POSITION,
    });
  });

  const everyone = () => ({
    merchant,
    otherMerchant,
    individual,
    agent,
    logistics,
    cashier,
    accountant,
    operations,
    support,
    admin,
    driver,
  });

  test.afterAll(async () => {
    try {
      stopWorker();
    } finally {
      for (const each of Object.values(everyone())) await each?.context.close();
    }
  });

  const parcelOf = async (order: Order) => {
    const detail = await read<{ parcels: { id: string }[] }>(
      logistics.page,
      `/v1/orders/${order.id}`,
    );
    return read<Parcel>(logistics.page, `/v1/parcels/${detail.parcels[0]!.id}`);
  };

  /** R201: the orders the file made, as `confirm` and the dispatch need them. */
  const orderOf = (orderId: string) => read<Order>(logistics.page, `/v1/orders/${orderId}`);

  /** Picked up (a yes by phone, so no offer for the pickup), and the delivery offer accepted. */
  async function takeOut(order: Order, cashAtPickup?: number) {
    await dispatch(order, "phone");
    await pickUp(order, cashAtPickup);
    // With cash at the pickup, `pickUp` has accepted it already.
    if (cashAtPickup === undefined) await acceptOffer("delivery");
  }

  /** A real JPEG, as the phone's camera would give. */
  const photo = async () => ({
    name: "porte.jpg",
    mimeType: "image/jpeg",
    buffer: await driver.page.screenshot({ type: "jpeg", quality: 60 }),
  });

  /** The arrived delivery, on the driver's "Livraison impossible" screen. */
  async function failureScreen(order: Order) {
    const page = driver.page;
    const mission = await missionOf(order, "delivery");
    await page.goto(`${DRIVER_URL}/fr/missions/${mission.id}`);
    await page.getByRole("button", { name: app.pickup.arrive }).click();
    await page.getByRole("link", { name: app.delivery.fail }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(app.deliveryFail.title);
    return mission;
  }

  /** LIV-06: the reason, the photo, sent. */
  async function declareFailure(order: Order) {
    const page = driver.page;
    await page.getByRole("radio", { name: app.deliveryFail.reason.recipientAbsent }).check();
    await page.locator("#delivery-fail-photo").setInputFiles(await photo());
    await expect(page.getByRole("img", { name: app.deliveryFail.photoPreview })).toBeVisible();
    await page.getByRole("button", { name: app.deliveryFail.send }).click();
    await expect(page.getByText(app.deliveryFail.doneNotice)).toBeVisible();
    await expect
      .poll(async () => (await parcelOf(order)).status, { message: "failed on the API" })
      .toBe("delivery_failed");
  }

  /** A button of the parcel's page on the back office, then the yes of its dialog when it has one. */
  async function parcelAction(parcelId: string, button: string, submit?: string) {
    const page = logistics.page;
    await page.goto(`${BACKOFFICE_URL}/fr/colis/${parcelId}`);
    await page.getByRole("button", { name: button, exact: true }).click();
    if (submit)
      await page.getByRole("dialog").getByRole("button", { name: submit, exact: true }).click();
  }

  const status = (parcelId: string) => async () =>
    (await read<Parcel>(logistics.page, `/v1/parcels/${parcelId}`)).status;

  /** R501: at the depot again, the second try fails too, a third is refused, the return is decided and handed back. */
  async function secondTryThenReturn(order: Order) {
    const { parcel_id } = await parcelOf(order);
    const moves = office.parcels.action;

    await parcelAction(parcel_id, moves.retry, office.incidents.deliveries.retryDialog.submit);
    await expect.poll(status(parcel_id)).toBe("at_depot");
    await dispatch(order, "phone");
    await failureScreen(order);
    await declareFailure(order);
    expect((await parcelOf(order)).attempts).toBe(2);

    const third = await keyed(logistics.page, "POST", `/v1/parcels/${parcel_id}/retry`, {
      from: "delivery_failed",
    });
    expectRefusal(third, 422, "attemptsExhausted");
    expect((await parcelOf(order)).status, "still failed").toBe("delivery_failed");

    // The parcel's page proposes the return, and the list of returns waits for the decision.
    const desk = logistics.page;
    await desk.goto(`${BACKOFFICE_URL}/fr/colis/${parcel_id}`);
    await expect(desk.getByText(moves.proposed, { exact: true })).toBeVisible();
    await desk.goto(`${BACKOFFICE_URL}/fr/colis`);
    const barcode = (await parcelOf(order)).barcode;
    await desk
      .getByRole("button", { name: fill(office.parcels.list.decideLabel, { code: barcode }) })
      .click();
    const dialog = desk.getByRole("dialog");
    await dialog
      .getByRole("textbox", { name: office.incidents.deliveries.returnDialog.reason })
      .fill("Deux essais sans destinataire");
    await dialog
      .getByRole("button", { name: office.incidents.deliveries.returnDialog.submit })
      .click();
    await expect.poll(status(parcel_id)).toBe("returning");

    await parcelAction(parcel_id, moves.handBack, office.parcels.handBack.submit);
    await expect.poll(status(parcel_id)).toBe("returned");
  }

  test("SMK-30 R104: the staff sign in, a new driver goes on duty, a new merchant signs up and gets a contract", async () => {
    test.setTimeout(180_000);
    const staff = await seedStaff();
    for (const [each, member] of [
      [agent, staff.agent],
      [logistics, staff.logistics],
      [cashier, staff.cashier],
      [accountant, staff.accountant],
      [operations, staff.operations],
      [support, staff.customerService],
      [admin, staff.admin],
    ] as const)
      await staffSignIn(each.page, member);

    await newDriver("Argent", "2099-12-31");

    account = {
      phone: merchantPhone(),
      password: "smoke-fake-merchant-password-2",
      name: "Atelier Argent",
    };
    const page = merchant.page;
    await page.goto("/fr");
    const { phone, password, name } = account;
    const sent = await call(page, "POST", "/v1/phone-checks", { phone, purpose: "signUp" });
    expect(sent.status, `phone check: ${JSON.stringify(sent.json)}`).toBe(202);
    const code = await smsCode(phone, "signUp");
    const verified = await call(page, "POST", "/v1/phone-checks/verify", {
      phone,
      purpose: "signUp",
      code,
    });
    expect(verified.status, `verify: ${JSON.stringify(verified.json)}`).toBe(200);
    const made = await call(page, "POST", "/v1/accounts", {
      kind: "merchant",
      name,
      phone,
      phone_check_id: (verified.json as { phone_check_id: string }).phone_check_id,
      password,
      locale: "fr",
      terms_accepted: true,
    });
    expect(made.status, `sign-up: ${JSON.stringify(made.json)}`).toBe(201);
    await merchant.context.clearCookies();
    await signInThroughPage(page, account);
    companyId = (await read<{ id: string }>(page, "/v1/me/company")).id;

    const draft = await send<{ id: string; status: string }>(admin.page, "/v1/contracts", {
      company_id: companyId,
      credit_limit_millimes: 2_000_000,
      payment_terms_days: 30,
      cod_cycle: "weekly",
    });
    expect(draft.status).toBe("draft");
    await send(operations.page, `/v1/contracts/${draft.id}/approve`, undefined, 200);

    await goOnDuty();
  });

  test("SMK-31 T08 R206: a file with two wrong lines: each is explained, the three good ones become orders", async () => {
    test.setTimeout(90_000);
    const t = fr.merchantImport;
    const line = (name: string, phone: string, city: string, cod: number) =>
      `${name};${phone};5 avenue de la Liberté;${city};Documents de test;2;${csvAmount(cod)}`;
    const file = [
      "Nom;Téléphone;Adresse;Ville;Contenu;Poids_kg;Cod_tnd",
      line("Alia Un", "+21621000091", TO_ZONE, COD.a),
      line("Bilel Faux", "12", TO_ZONE, 1_000),
      line("Chiraz Deux", "+21621000091", TO_ZONE, COD.b),
      line("Dali Faux", "+21621000091", "Atlantide", 1_000),
      line("Emna Trois", "+21621000091", TO_ZONE, COD.c),
    ].join("\r\n");

    const page = merchant.page;
    await page.goto("/fr/pro/import");
    await page.locator('input[type="file"]').setInputFiles({
      name: "commandes.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(file, "utf8"),
    });
    await page.getByLabel(t.address).fill("12 rue des Orangers");
    await page.getByLabel(t.delegation).selectOption({ label: FROM_ZONE });
    const slot = page.getByLabel(t.slot);
    await slot.selectOption({ index: (await slot.locator("option").count()) - 1 });
    await expect(page.getByLabel(t.payment)).toHaveValue("account");

    const checked = page.waitForResponse(answered("POST", "/v1/order-imports"));
    await page.getByRole("button", { name: t.verify }).click();
    const dry = (await (await checked).json()) as ImportReport;
    expect([dry.valid_count, dry.refused_count]).toEqual([3, 2]);
    expect(dry.lines.filter((l) => l.status === "refused").map((l) => [l.line, l.errors])).toEqual([
      [3, [{ name: "phone", reason: "invalid" }]],
      [5, [{ name: "city", reason: "outOfZone" }]],
    ]);
    // What the merchant sees: the line, the column and the reason of each wrong one.
    for (const [number, name, column, reason] of [
      ["3", "Bilel Faux", t.field.phone, t.reason.invalid],
      ["5", "Dali Faux", t.field.city, t.reason.outOfZone],
    ] as const) {
      const row = page.getByRole("row").filter({ hasText: name });
      await expect(row).toContainText(number);
      await expect(row).toContainText(fill(t.lineError, { column, reason }));
    }

    const sent = page.waitForResponse(answered("POST", "/v1/order-imports"));
    await page.getByRole("button", { name: /Créer les 3 commandes/ }).click();
    const response = await sent;
    expect(response.status(), `the import: ${await response.text()}`).toBeLessThan(300);
    const done = (await response.json()) as ImportReport;
    const created = done.lines.filter((l) => l.status === "created");
    expect(created.map((l) => l.recipient_name)).toEqual(["Alia Un", "Chiraz Deux", "Emna Trois"]);
    for (const each of created)
      await expect(page.getByRole("row").filter({ hasText: each.tracking_number! })).toContainText(
        money(each.price_millimes!),
      );

    const mine = await read<{ items: Order[] }>(page, "/v1/orders");
    expect(mine.items.map((o) => o.tracking_number).sort(), "only the good lines").toEqual(
      created.map((l) => l.tracking_number!).sort(),
    );
    expect(mine.items.reduce((sum, o) => sum + o.total_millimes, 0)).toBe(dry.total_millimes);
    expect(done.total_millimes).toBe(dry.total_millimes);
    [orderA, orderB, orderC] = (await Promise.all(created.map((l) => orderOf(l.order_id!)))) as [
      Order,
      Order,
      Order,
    ];
  });

  test("SMK-32 T28 R707: two parcels are delivered with the recipient's code, their COD taken in cash", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(150_000);
    await agent.page.goto(`${BACKOFFICE_URL}/fr/a-confirmer`);
    for (const order of [orderA, orderB, orderC]) await confirm(order);
    for (const [order, cod] of [
      [orderA, COD.a],
      [orderB, COD.b],
    ] as const) {
      await takeOut(order);
      await arriveAndHand(order);
      await handOver(order, await recipientCode(browser, baseURL!, order), cod);
    }
  });

  test("SMK-33 T18 R501 R502: a failure needs its reason and photo; after two tries the parcel goes back", async () => {
    test.setTimeout(150_000);
    await takeOut(orderC);
    const mission = await failureScreen(orderC);
    const page = driver.page;
    const submit = page.getByRole("button", { name: app.deliveryFail.send });

    // On the screen: no reason, then no photo.
    await submit.click();
    await expect(page.getByRole("alert")).toContainText(app.deliveryFail.reasonMissing);
    await page.getByRole("radio", { name: app.deliveryFail.reason.recipientAbsent }).check();
    await submit.click();
    await expect(page.getByRole("alert")).toContainText(app.deliveryFail.photoMissing);

    // And straight on the API.
    const parcel = mission.parcels.items[0]!.parcel_id;
    for (const [missing, item] of [
      ["reason_code", { photo_id: randomUUID() }],
      ["photo_id", { reason_code: "recipientAbsent" }],
    ] as const) {
      const bare = await call(page, "POST", `/v1/missions/${mission.id}/events`, {
        event_id: randomUUID(),
        occurred_at: new Date().toISOString(),
        type: "deliveryFailed",
        parcels: [{ parcel_id: parcel, offline_failed_attempts: 0, ...item }],
      });
      expect(bare.status, `no ${missing}: ${JSON.stringify(bare.json)}`).toBe(400);
      expect(JSON.stringify(bare.json)).toContain(missing);
    }
    const untouched = await parcelOf(orderC);
    expect([untouched.status, untouched.attempts], "nothing was written").toEqual([
      "in_transit",
      0,
    ]);
    returnFee = untouched.return_fee_millimes;
    expect(returnFee, "a return fee is announced (R504)").toBeGreaterThan(0);

    await declareFailure(orderC);
    expect((await parcelOf(orderC)).attempts).toBe(1);

    // The staff read the reason and the photo.
    const desk = logistics.page;
    await desk.goto(`${BACKOFFICE_URL}/fr/incidents`);
    await desk.getByRole("link", { name: office.incidents.tabs.deliveries }).click();
    const barcode = untouched.barcode;
    const row = desk.getByRole("row").filter({ hasText: barcode });
    await expect(row).toContainText(fr.parcels.failure.recipientAbsent);
    await row
      .getByRole("button", {
        name: fill(office.incidents.deliveries.photoLabel, { code: barcode }),
      })
      .click();
    const picture = desk.getByRole("img", {
      name: fill(office.incidents.deliveries.photoAlt, { code: barcode }),
    });
    await expect(picture).toBeVisible();
    await expect
      .poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0);

    await secondTryThenReturn(orderC);
  });

  test("SMK-34 T25 R605 R606: an individual's return fee is invoiced, blocks the next cash order until paid", async ({
    baseURL,
  }) => {
    test.setTimeout(150_000);
    const seed = await seedAccount();
    const origin = new URL(baseURL!).origin;
    await signInThroughPage(individual.page, seed);
    orderD = await placeMerchantOrder(individual.page, origin, seed);
    await agent.page.goto(`${BACKOFFICE_URL}/fr/a-confirmer`);
    await confirm(orderD);
    await takeOut(orderD, orderD.total_millimes);
    const fee = (await parcelOf(orderD)).return_fee_millimes;
    await failureScreen(orderD);
    await declareFailure(orderD);
    await secondTryThenReturn(orderD);
    expect((await orderDetail(orderD)).status).toBe("returned");

    const list = await read<{ items: Invoice[] }>(accountant.page, "/v1/invoices");
    let invoice: Invoice | undefined;
    for (const item of list.items) {
      const detail = await read<Invoice>(accountant.page, `/v1/invoices/${item.id}`);
      if (detail.lines.some((l) => l.tracking_number === orderD.tracking_number)) invoice = detail;
    }
    expect(invoice, "an invoice at the end of the order").toBeDefined();
    expect(invoice!.lines.map((l) => [l.kind, l.net_millimes]).sort()).toEqual([
      ["freight", orderD.total_millimes],
      ["returnFee", fee],
    ]);
    // The freight was paid in cash at the pickup: the return fee is what is left.
    expect(invoice!.due_millimes).toBe(fee);

    const again = async () => {
      const { answer } = await sendMerchantOrder(individual.page, origin, seed);
      return { status: answer.status(), json: (await answer.json()) as unknown };
    };
    expectRefusal(await again(), 422, "returnFeeDue");

    await send(accountant.page, "/v1/payments", {
      invoice_id: invoice!.id,
      amount_millimes: invoice!.due_millimes,
      method: "cash",
      reference: `Recu test ${orderD.tracking_number}`,
      paid_on: today(),
    });
    const paid = await again();
    expect(paid.status, `once paid: ${JSON.stringify(paid.json)}`).toBe(201);
    // Put away, so the seed account owes nothing and holds nothing for the next run.
    await send(
      individual.page,
      `/v1/orders/${(paid.json as Order).id}/cancel`,
      { accepted_fee: "none" },
      200,
    );
  });

  test("SMK-35 T27: the driver hands the cash in and the cashier counts exactly what was expected", async () => {
    test.setTimeout(90_000);
    const expected = COD.a + COD.b + orderD.total_millimes;
    const phone = driver.page;
    await phone.goto(`${DRIVER_URL}/fr/caisse`);
    await expect(phone.getByTestId("cash-total")).toContainText(money(expected));
    await phone.getByRole("link", { name: app.cash.handover }).click();
    const declared = phone.waitForResponse(
      (r) =>
        r.request().method() === "POST" && /\/v1\/cash-sessions\/[^/]+\/handover$/.test(r.url()),
    );
    await phone.getByRole("button", { name: app.handover.declare }).click();
    cashSession = ((await (await declared).json()) as { id: string }).id;

    const desk = cashier.page;
    await desk.goto(`${BACKOFFICE_URL}/fr/caisses`);
    await desk.getByRole("button", { name: fill(office.cash.open, { name: who.name }) }).click();
    const panel = desk.locator("main aside");
    await expect(panel).toContainText(money(expected));
    await panel.getByRole("textbox", { name: office.cash.count.amount }).fill(amountText(expected));
    await panel.getByRole("button", { name: office.cash.count.submit }).click();
    await expect(desk.getByText(office.cash.count.done)).toBeVisible();

    await expect(phone.getByTestId("counted")).toContainText(money(expected), { timeout: 30_000 });
    await phone.getByRole("button", { name: app.handover.agree }).click();
    await expect
      .poll(
        async () =>
          await read<{ status: string; gap_millimes: number }>(
            cashier.page,
            `/v1/cash-sessions/${cashSession}`,
          ),
      )
      .toMatchObject({ status: "closed", gap_millimes: 0 });
  });

  test("SMK-36 T28 R707 R708: the COD of the delivered parcels is paid back to the millime, on a Tuesday after the count", async ({
    baseURL,
  }) => {
    test.setTimeout(90_000);
    const tuesday = latestTuesday();
    const prepare = () =>
      keyed(accountant.page, "POST", "/v1/cod-payouts", {
        company_id: companyId,
        payout_on: tuesday,
      });
    // Counted today: not before the Tuesday.
    expectRefusal(await prepare(), 409, "nothingToPay");
    daysAgo("cash-session", cashSession);

    const prepared = await prepare();
    expect(prepared.status, `payout: ${JSON.stringify(prepared.json)}`).toBe(201);
    const payout = prepared.json as Payout;
    const barcodes = await Promise.all(
      [orderA, orderB].map(async (o) => (await parcelOf(o)).barcode),
    );
    expect(payout).toMatchObject({
      status: "prepared",
      parcel_count: 2,
      collected_millimes: COD.a + COD.b,
      fees_millimes: 0,
      deducted_millimes: 0,
      net_millimes: COD.a + COD.b,
    });
    expect(
      payout.lines.map((l) => [l.barcode, l.cod_millimes, l.collected_millimes]).sort(),
    ).toEqual(
      [
        [barcodes[0], COD.a, COD.a],
        [barcodes[1], COD.b, COD.b],
      ].sort(),
    );

    const desk = accountant.page;
    const t = office.payouts.statement.transfer;
    await desk.goto(`${BACKOFFICE_URL}/fr/reversements/${payout.id}`);
    // What the accountant reads before paying: the same figures.
    await expect(desk.getByLabel(office.payouts.statement.figures)).toContainText(
      money(COD.a + COD.b),
    );
    for (const [barcode, amount] of [
      [barcodes[0]!, COD.a],
      [barcodes[1]!, COD.b],
    ] as const)
      await expect(desk.getByRole("row").filter({ hasText: barcode })).toContainText(money(amount));
    await desk.getByRole("textbox", { name: t.reference }).fill("VIR-TEST-001");
    await desk.getByLabel(t.date).fill(today());
    await desk.getByRole("button", { name: t.submit }).click();
    await expect(desk.getByText(t.done)).toBeVisible();

    const page = merchant.page;
    await page.goto("/fr/pro/cod");
    const row = page.getByRole("row").filter({ hasText: money(COD.a + COD.b) });
    await expect(row.getByRole("cell", { name: "2", exact: true })).toHaveCount(1);
    await page.goto(`/fr/pro/cod/${payout.id}`);
    for (const [order, amount] of [
      [orderA, COD.a],
      [orderB, COD.b],
    ] as const)
      await expect(page.getByRole("row").filter({ hasText: order.tracking_number })).toContainText(
        money(amount),
      );
    await expect(page.getByRole("row").filter({ hasText: orderC.tracking_number })).toHaveCount(0);
    await expect(page.locator("main")).toContainText(money(COD.a + COD.b));
    const theirs = await read<Payout>(page, `/v1/cod-payouts/${payout.id}`);
    expect(theirs).toMatchObject({ status: "transferred", net_millimes: COD.a + COD.b });
    await expectPdf(page, `/v1/cod-payouts/${payout.id}/pdf`);

    const other = await seedMerchant();
    await signInThroughPage(otherMerchant.page, other);
    for (const url of [`/v1/cod-payouts/${payout.id}`, `/v1/cod-payouts/${payout.id}/pdf`])
      expect((await otherMerchant.page.request.get(`${baseURL}${url}`)).status(), url).toBe(404);
  });

  test("SMK-37 T25 R601 R603: the month's invoice holds the freight and the return fee, no COD, once the month is over", async () => {
    test.setTimeout(90_000);
    const books = accountant.page;
    const drafts = await read<{ items: { id: string }[] }>(
      books,
      `/v1/invoice-drafts?company_id=${companyId}`,
    );
    expect(drafts.items, "one draft for the month").toHaveLength(1);
    const id = drafts.items[0]!.id;
    const draft = await read<Invoice & { order_count: number }>(books, `/v1/invoice-drafts/${id}`);
    const expected = [
      [orderA.tracking_number, "freight", orderA.total_millimes],
      [orderB.tracking_number, "freight", orderB.total_millimes],
      [orderC.tracking_number, "freight", orderC.total_millimes],
      [orderC.tracking_number, "returnFee", returnFee],
    ].sort();
    const lines = (of: { lines: InvoiceLine[] }) =>
      of.lines.map((l) => [l.tracking_number, l.kind, l.net_millimes]).sort();
    expect(lines(draft), "freight and return fee, no COD").toEqual(expected);
    const total = orderA.total_millimes + orderB.total_millimes + orderC.total_millimes + returnFee;
    expect(draft.total_millimes).toBe(total);

    await books.goto(`${BACKOFFICE_URL}/fr/factures/brouillons/${id}`);
    await expect(books.getByText(office.invoices.drafts.notOver)).toBeVisible();
    expectRefusal(await keyed(books, "POST", `/v1/invoice-drafts/${id}/issue`), 409, "periodOpen");
    daysAgo("invoice-draft", id);

    await books.reload();
    await books.getByRole("button", { name: office.invoices.drafts.issue, exact: true }).click();
    const issued = books.waitForResponse(answered("POST", `/v1/invoice-drafts/${id}/issue`));
    await books
      .getByRole("dialog")
      .getByRole("button", { name: office.invoices.drafts.confirm, exact: true })
      .click();
    monthly = (await (await issued).json()) as Invoice;
    expect(monthly.number).toMatch(/^FAC-\d{4}-\d{7}$/);
    expect(monthly.total_millimes).toBe(total);
    expect(lines(monthly)).toEqual(expected);

    const page = merchant.page;
    await page.goto("/fr/pro/releves");
    await expect(page.getByRole("row").filter({ hasText: monthly.number })).toContainText(
      money(total),
    );
    const theirs = await read<Invoice>(page, `/v1/invoices/${monthly.id}`);
    expect([theirs.number, theirs.total_millimes]).toEqual([monthly.number, total]);
    await expectPdf(page, `/v1/invoices/${monthly.id}/pdf`);
  });

  /** The merchant's claim page holds neither the note nor a staff member's name; the raw answers neither. */
  async function noteHidden() {
    const staff = await seedStaff();
    const page = merchant.page;
    await page.goto(`/fr/pro/reclamations/${claim}`);
    await expect(page.getByText(ANSWER)).toBeVisible();
    const raw = JSON.stringify([
      await read(page, `/v1/tickets/${claim}`),
      await read(page, "/v1/tickets"),
    ]);
    const shown = await page.locator("body").innerText();
    for (const secret of [NOTE, staff.customerService.name, staff.operations.name]) {
      expect(shown).not.toContain(secret);
      expect(raw).not.toContain(secret);
    }
  }

  test("SMK-38 T30 R803: the merchant claims on the website; the answer is theirs to see, the internal note never", async () => {
    test.setTimeout(90_000);
    const page = merchant.page;
    await page.goto(`/fr/pro/reclamations/nouvelle?commande=${orderA.tracking_number}`);
    await page.getByLabel(claims.new.category).selectOption("other");
    await page.getByLabel(claims.new.message).fill("Le carton est arrivé ouvert.");
    const opened = page.waitForResponse(answered("POST", "/v1/tickets"));
    await page.getByRole("button", { name: claims.new.submit }).click();
    const response = await opened;
    expect(response.status(), "the claim is opened").toBe(201);
    claim = ((await response.json()) as { ref: string }).ref;

    const desk = support.page;
    const t = office.claims.composer;
    await desk.goto(`${BACKOFFICE_URL}/fr/reclamations/${claim}`);
    const write = async (mode: string, label: string, text: string, button: string) => {
      await desk.getByRole("button", { name: mode, exact: true }).click();
      await desk.getByLabel(label, { exact: true }).fill(text);
      const posted = desk.waitForResponse(answered("POST", `/v1/tickets/${claim}/messages`));
      await desk.getByRole("button", { name: button, exact: true }).click();
      expect((await posted).status(), mode).toBeLessThan(300);
      await expect(desk.getByText(text)).toBeVisible();
    };
    await write(t.note, t.noteLabel, NOTE, t.addNote);
    await write(t.reply, t.replyLabel, ANSWER, t.send);

    await noteHidden();
    const staffView = await call(page, "GET", `/v1/tickets/${claim}/staff-view`);
    // The API's own refusal, not a block of the WAF.
    expectRefusal(staffView, 403, "ACCESS_DENIED");
  });

  const invoiceNow = () => read<Invoice>(accountant.page, `/v1/invoices/${monthly.id}`);

  test("SMK-39 T24 R602 R803: a credit note takes three people; the invoice does not change", async () => {
    test.setTimeout(90_000);
    const before = await invoiceNow();
    // The linked notes are the customer's field (ESP-05): staff never get it.
    const theirsBefore = await read<Invoice>(merchant.page, `/v1/invoices/${monthly.id}`);
    expect(theirsBefore.credit_notes ?? []).toEqual([]);
    const desk = support.page;
    const t = office.claims.credit;
    await desk.goto(`${BACKOFFICE_URL}/fr/reclamations/${claim}`);
    await desk.getByRole("textbox", { name: t.amount }).fill(amountText(CREDIT));
    await desk.getByRole("textbox", { name: t.reason }).fill("Carton abîmé");
    const proposed = desk.waitForResponse(answered("POST", "/v1/credit-notes"));
    await desk.getByRole("button", { name: t.submit }).click();
    const response = await proposed;
    expect(response.status(), `proposed: ${await response.text()}`).toBe(201);
    credit = (await response.json()) as CreditNote;
    expect([credit.status, credit.number]).toEqual(["proposed", null]);

    const step = (who: Person, name: "approve" | "issue") =>
      keyed(who.page, "POST", `/v1/credit-notes/${credit.id}/${name}`);
    expectRefusal(await step(support, "approve"), 403, "ACCESS_DENIED");

    const amount = money(CREDIT);
    const screen = async (who: Person, label: string) => {
      await who.page.goto(`${BACKOFFICE_URL}/fr/factures/${monthly.id}`);
      const button = who.page.getByRole("button", { name: fill(label, { amount }) });
      const done = who.page.waitForResponse(
        (r) =>
          r.request().method() === "POST" && r.url().includes(`/v1/credit-notes/${credit.id}/`),
      );
      await button.click();
      const answer = await done;
      expect(answer.status(), label).toBe(200);
      return (await answer.json()) as CreditNote;
    };
    const approved = await screen(operations, office.invoices.creditNotes.approveOf);
    expect([approved.status, approved.number]).toEqual(["approved", null]);
    expectRefusal(await step(operations, "issue"), 403, "ACCESS_DENIED");
    const issued = await screen(accountant, office.invoices.creditNotes.issueOf);
    expect(issued.status).toBe("issued");
    expect(issued.number).toMatch(/^AV-\d{4}-\d{7}$/);

    const after = await invoiceNow();
    /** What a credit note may change on an invoice (R602): what is left to pay, the state, the linked note. */
    const fixed = (of: Invoice) => ({ ...of, due_millimes: 0, status: "", credit_notes: [] });
    expect(fixed(after), "number, dates, lines and totals").toEqual(fixed(before));
    expect(after.due_millimes).toBe(before.due_millimes - CREDIT);
    expect(after.status).toBe("partial");
    const theirs = await read<Invoice>(merchant.page, `/v1/invoices/${monthly.id}`);
    expect(fixed(theirs), "the merchant's invoice").toEqual(fixed(theirsBefore));
    expect(theirs.credit_notes).toMatchObject([{ number: issued.number, total_millimes: CREDIT }]);

    const page = merchant.page;
    await page.goto(`/fr/pro/factures/${monthly.number}`);
    await expect(page.locator("main")).toContainText(issued.number!);
    await expect(page.locator("main")).toContainText(amount);
  });

  test("SMK-40 T30 R804: resolved and reopenable, then archived for both; the note never appears", async () => {
    test.setTimeout(90_000);
    const desk = support.page;
    await desk.goto(`${BACKOFFICE_URL}/fr/reclamations/${claim}`);
    const resolved = desk.waitForResponse(
      (r) => r.request().method() === "PATCH" && r.url().includes(`/v1/tickets/${claim}`),
    );
    await desk.getByRole("button", { name: office.claims.actions.resolve, exact: true }).click();
    expect((await resolved).status(), "resolved").toBe(200);

    const page = merchant.page;
    const view = () =>
      read<{ state: string; reopenable_until: string | null }>(page, `/v1/tickets/${claim}`);
    await page.goto(`/fr/pro/reclamations/${claim}`);
    const reopen = page.getByRole("button", { name: claims.detail.reopen.button });
    await expect(reopen).toBeVisible();
    expect((await view()).state, "not archived on the real date").toBe("resolved");

    daysAgo("claim", claim);
    await page.reload();
    await expect(page.getByText(claims.detail.archived)).toBeVisible();
    await expect(reopen).toHaveCount(0);
    expect((await view()).state).toBe("archived");
    const staffSees = await read<{ state: string }>(desk, `/v1/tickets/${claim}/staff-view`);
    expect(staffSees.state).toBe("archived");

    expectRefusal(await keyed(page, "POST", `/v1/tickets/${claim}/reopen`), 409, "archived");
    for (const who of [merchant, support])
      expectRefusal(
        await keyed(who.page, "POST", `/v1/tickets/${claim}/messages`, { message: "Encore" }),
        409,
        "archived",
      );
    await noteHidden();

    // Every refusal of the run was asked for.
    expect(
      Object.fromEntries(Object.entries(everyone()).map(([name, p]) => [name, p.forbidden])),
    ).toEqual({
      merchant: [`GET /v1/tickets/${claim}/staff-view`],
      otherMerchant: [],
      individual: [],
      agent: [],
      logistics: [],
      cashier: [],
      accountant: [],
      operations: [`POST /v1/credit-notes/${credit.id}/issue`],
      support: [`POST /v1/credit-notes/${credit.id}/approve`],
      admin: [],
      driver: [],
    });
  });
});
