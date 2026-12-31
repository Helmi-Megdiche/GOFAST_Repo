import { type Page, type Route } from "@playwright/test";
import { expect, offContract, test } from "./contract";
import { apiError } from "./contract-fixtures";
import type { ErrorCode, components } from "@fastgo/contract";
import { axe, MORNING, noOverflow, shot, watchCspViolations } from "./helpers";
import {
  chooseStandard,
  fillParcel,
  fillRecipient,
  fillSender,
  openContact,
  payAndAccept,
  start,
  textbox,
  toReview,
  typeAddress,
  addressBox,
} from "./flow";
import {
  ACCOUNTS,
  catalog,
  funnelReply,
  meFor,
  orderFor,
  quoteFor,
  ZONES,
  type QuoteOptions,
} from "./funnel-api";

/**
 * GH-158: W11 to W15 on the api adapter (playwright.api.config.ts). Every /v1 call is answered here
 * (the funnel calls by funnel-api.ts). The amounts are unlike the mock's. Fake data only.
 */

type Row = Record<string, unknown>;
type Reply = { status: number; body?: unknown } | "abort";
type QuoteRequest = components["schemas"]["QuoteRequest"];

type OrderCreate = components["schemas"]["OrderCreate"];

const refused = (
  status: number,
  code?: ErrorCode,
  fields: { name: string; reason: string }[] = [],
) => ({ status, body: apiError(status, fields, code) });

async function fakeApi(page: Page) {
  const state = {
    calls: [] as { key: string; body: Row | null; idempotencyKey: string | null }[],
    unexpected: [] as string[],
    /** The next answers of a route, in order; then the default. */
    next: new Map<string, Reply[]>(),
    catalog: catalog(),
    quote: {} as QuoteOptions,
    /** GET /v1/me, until a planned reply takes its place. */
    me: meFor(),
    /** GET /v1/me/balance, until a planned reply takes its place. */
    balance: { return_balance_millimes: 0, amount_due_millimes: 0 },
  };
  await page.addInitScript((id) => {
    localStorage.setItem(
      "fg.mock.session",
      JSON.stringify({
        accountId: id,
        userId: id,
        role: null,
        kind: "customer",
        contract: null,
        phoneVerified: true,
        maskedPhone: "+216 ** *** 000",
      }),
    );
  }, ACCOUNTS.customer);
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const key = `${request.method()} ${path}`;
    const raw = request.postData();
    const body = raw ? (JSON.parse(raw) as Row) : null;
    state.calls.push({ key, body, idempotencyKey: request.headers()["idempotency-key"] ?? null });
    let reply: Reply | undefined = state.next.get(key)?.shift();
    if (!reply) {
      if (key === "GET /v1/services") reply = { status: 200, body: state.catalog };
      else if (key === "POST /v1/quotes")
        reply = { status: 201, body: quoteFor(body as unknown as QuoteRequest, state.quote) };
      else if (key === "GET /v1/me") reply = { status: 200, body: state.me };
      else if (key === "GET /v1/me/balance") reply = { status: 200, body: state.balance };
      else if (key === "GET /v1/me/addresses" || key === "GET /v1/me/recipients")
        reply = { status: 200, body: [] };
      else if (key === "POST /v1/orders")
        reply = { status: 201, body: orderFor(body as unknown as OrderCreate) };
      else if (key === "GET /v1/orders")
        reply = { status: 200, body: { items: [], next_cursor: null } };
      else reply = funnelReply(key, body) ?? undefined;
    }
    if (!reply) {
      state.unexpected.push(key);
      reply = { status: 501 };
    }
    if (reply === "abort") return route.abort("failed");
    await route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
      headers: state.unexpected.includes(key)
        ? offContract("501 fallback: a call this spec does not fake, caught by state.unexpected")
        : undefined,
    });
  });
  const calls = (key: string) => state.calls.filter((call) => call.key === key);
  const plan = (key: string, ...replies: Reply[]) => state.next.set(key, replies);
  return { state, calls, plan };
}

type Api = Awaited<ReturnType<typeof fakeApi>>;

const main = (page: Page) => page.locator("main");
const validate = (page: Page) => page.getByRole("button", { name: "Valider la commande" });
const radio = (page: Page, name: RegExp) => page.getByRole("radio", { name });
const detail = (page: Page) => main(page).getByRole("complementary", { name: "Détail du prix" });
const quotes = (api: Api) => api.calls("POST /v1/quotes");
const orders = (api: Api) => api.calls("POST /v1/orders");

test("GH-164 R201 W11: a 429 on the zone check shows the limit text, and a retry checks", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.plan("POST /v1/zone-checks", refused(429, "TOO_MANY_ATTEMPTS"));
  await start(page);
  await typeAddress(page, "Adresse de collecte", "Avenue Habib Bourguiba");
  await expect(main(page).getByText("Trop de tentatives, réessayez plus tard.")).toBeVisible();
  await expect(main(page).getByText("Fake error.")).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: /desservie/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Adresse desservie." })).toBeVisible();
});

test("CMD-02 W11: Continuer pressed during the zone check waits for the answer, then goes on", async ({
  page,
}) => {
  await fakeApi(page);
  let answer = () => {};
  const held = new Promise<void>((done) => (answer = done));
  await page.route("**/v1/zone-checks", async (route) => {
    await held;
    await route.fallback();
  });
  await start(page);
  await typeAddress(page, "Adresse de collecte", "Avenue Habib Bourguiba");
  await openContact(page);
  await textbox(page, "Votre nom").fill("Yasmine K.");
  await textbox(page, "Téléphone").fill("20 000 001");
  await page.getByLabel("Créneau de collecte").selectOption({ index: 1 });
  await page.getByRole("button", { name: "Continuer" }).click();
  const busy = page.getByRole("button", { name: /Vérification/ });
  await expect(busy).toHaveAttribute("aria-disabled", "true");
  await expect(page).toHaveURL(/\/commander\/expediteur$/);
  answer();
  await expect(page).toHaveURL(/\/commander\/destinataire$/);
});

async function toService(page: Page) {
  await start(page);
  await fillSender(page);
  await fillRecipient(page);
  await fillParcel(page);
  await expect(page).toHaveURL(/\/commander\/service$/);
}

async function review(page: Page) {
  await start(page);
  await toReview(page);
  await payAndAccept(page);
}

const owedWarning = (page: Page) =>
  main(page).getByRole("status").filter({ hasText: "Frais de retour à régler" });
const balanceReads = (api: Api) => api.calls("GET /v1/me/balance");
/** Runs `open`, then waits until the balance answer has reached the page and been drawn (RV-12). */
async function untilBalanceDrawn(page: Page, open: () => Promise<unknown>) {
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === "/v1/me/balance");
  await open();
  await (await answered).finished();
  await page.evaluate(
    () => new Promise((done) => setTimeout(() => requestAnimationFrame(() => done(null)), 100)),
  );
}

test("R605 W15: unpaid return fees are shown with their exact amount, without taking the focus", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.balance = { return_balance_millimes: 4_000, amount_due_millimes: 24_000 };
  await start(page);
  await toReview(page);
  await expect(owedWarning(page)).toContainText("4,000 TND");
  await expect(owedWarning(page)).not.toContainText("24,000");
  // It comes after the page: the live region around it is what a screen reader hears.
  await expect(
    main(page)
      .locator('[aria-live="polite"]')
      .filter({ has: page.getByRole("status").filter({ hasText: "Frais de retour à régler" }) }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => document.activeElement?.closest('[aria-live="polite"]') ?? null),
  ).toBeNull();
  expect(api.state.unexpected).toEqual([]);
});

test("R605 W15: an amount due with no return fee shows no warning", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.balance = { return_balance_millimes: 0, amount_due_millimes: 24_000 };
  await start(page);
  await untilBalanceDrawn(page, () => toReview(page));
  await expect(owedWarning(page)).toHaveCount(0);
});

test("R605 W15: a balance that cannot be read shows no warning and the order still goes", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.plan("GET /v1/me/balance", refused(500));
  await untilBalanceDrawn(page, () => review(page));
  await expect(owedWarning(page)).toHaveCount(0);
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
});

test("R605 W15: a returnFeeDue refusal asks the balance again and shows the warning", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await review(page);
  await expect.poll(() => balanceReads(api).length).toBe(1);
  await expect(owedWarning(page)).toHaveCount(0);
  // The fee appeared after the page was opened.
  api.state.balance = { return_balance_millimes: 4_000, amount_due_millimes: 4_000 };
  api.plan(
    "POST /v1/orders",
    refused(422, "RULE_REFUSED", [{ name: "payment_mode", reason: "returnFeeDue" }]),
  );
  await validate(page).click();
  await expect(owedWarning(page)).toContainText("4,000 TND");
});

test("DR13 W15: a suspended customer is told so, and the order is not left waiting", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await review(page);
  api.plan(
    "POST /v1/orders",
    refused(422, "RULE_REFUSED", [{ name: "account", reason: "accountSuspended" }]),
  );
  await validate(page).click();
  await expect(main(page).getByRole("alert")).toContainText(
    "Votre compte est suspendu : vous ne pouvez pas passer de nouvelle commande. Contactez Apex Delivery.",
  );
  await expect(page).not.toHaveURL(/confirmation/);
  // Refused, not lost: no retry is offered, the draft can be changed, and once reopened it goes through.
  await expect(page.getByRole("button", { name: "Réessayer" })).toHaveCount(0);
  await expect(
    main(page)
      .getByRole("link", { name: /^Modifier/ })
      .first(),
  ).toBeVisible();
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
});

// BO-10, BOR8: a suspended customer is told before the form, not only at "Valider".
const SUSPENDED = {
  fr: {
    title: "Votre compte est suspendu",
    company: "Le compte de votre entreprise est suspendu",
    text: "Vous ne pouvez pas passer de nouvelle commande pour le moment. Vos commandes déjà passées continuent et vous pouvez toujours les suivre. Pour rétablir votre compte, contactez Apex Delivery.",
    contact: "Contacter Apex Delivery",
    orders: "Voir mes commandes",
  },
  ar: {
    title: "حسابك موقوف",
    company: "حساب شركتك موقوف",
    text: "لا يمكنك تسجيل طلب جديد في الوقت الحالي. طلباتك المسجلة سابقاً مستمرة ويمكنك دائماً متابعتها. لاستعادة حسابك، اتصل بـ Apex Delivery.",
    contact: "اتصل بـ Apex Delivery",
    orders: "عرض طلباتي",
  },
  en: {
    title: "Your account is suspended",
    company: "Your company's account is suspended",
    text: "You cannot place a new order for now. The orders you have already placed continue and you can still follow them. To have your account restored, contact Apex Delivery.",
    contact: "Contact Apex Delivery",
    orders: "See my orders",
  },
} as const;

const h1 = (page: Page) => main(page).getByRole("heading", { level: 1 });
const formFields = (page: Page) => main(page).locator("input, select, textarea");
const posts = (api: Api) => api.state.calls.filter((call) => call.key.startsWith("POST"));
const savedDraft = (page: Page) => page.evaluate(() => localStorage.getItem("fg.order.draft.v1"));
/** Runs `open`, then waits until the page has had its GET /v1/me answer and drawn it. */
async function untilMeDrawn(page: Page, open: () => Promise<unknown>) {
  const answered = page.waitForEvent("requestfinished", (r) => r.url().endsWith("/v1/me"));
  await open();
  await answered;
  await page.evaluate(
    () => new Promise((done) => setTimeout(() => requestAnimationFrame(() => done(null)), 100)),
  );
}

for (const locale of ["fr", "ar", "en"] as const) {
  test(`BO-10 ${locale} at 360 px: a suspended customer sees the notice instead of the form`, async ({
    page,
  }) => {
    const api = await fakeApi(page);
    api.state.me = meFor({ suspended: true });
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/${locale}/commander/expediteur`);
    const words = SUSPENDED[locale];
    await expect(h1(page)).toHaveText(words.title);
    // A screen reader reads it: the notice replaces what was there.
    await expect(h1(page)).toBeFocused();
    await expect(main(page).getByRole("status")).toContainText(words.text);
    await expect(formFields(page)).toHaveCount(0);
    await expect(main(page).getByRole("list")).toHaveCount(0);
    await expect(main(page).getByRole("link", { name: words.contact })).toHaveAttribute(
      "href",
      `/${locale}/contact`,
    );
    await expect(main(page).getByRole("link", { name: words.orders })).toHaveAttribute(
      "href",
      `/${locale}/compte/commandes`,
    );
    expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
    await shot(page, `api-suspended-${locale}-360`);
    expect(await axe(page), "axe violations").toEqual([]);
    expect(posts(api)).toEqual([]);
    expect(api.state.unexpected).toEqual([]);
  });
}

test("BO-10: a direct open of a later step shows the notice and leaves the draft as it was", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await review(page);
  const draft = await savedDraft(page);
  api.state.me = meFor({ suspended: true });
  for (const step of ["destinataire", "colis", "service", "verification"]) {
    await page.goto(`/fr/commander/${step}`);
    await expect(h1(page), step).toHaveText(SUSPENDED.fr.title);
    await expect(formFields(page), step).toHaveCount(0);
  }
  expect(JSON.parse((await savedDraft(page))!)).toMatchObject({
    sender: JSON.parse(draft!).sender,
    recipient: JSON.parse(draft!).recipient,
    parcel: JSON.parse(draft!).parcel,
  });
  expect(orders(api)).toHaveLength(0);
});

test("BO-10: a suspended merchant reads that the company is suspended, with the merchant's orders", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await page.addInitScript((id) => {
    localStorage.setItem(
      "fg.mock.session",
      JSON.stringify({
        accountId: id,
        userId: id,
        role: "admin",
        kind: "merchant",
        contract: "validated",
        phoneVerified: true,
        maskedPhone: "+216 ** *** 000",
      }),
    );
  }, ACCOUNTS.customer);
  api.state.me = meFor({ kind: "merchant", role: "admin", contract: "validated", suspended: true });
  await page.goto("/fr/commander/expediteur");
  await expect(h1(page)).toHaveText(SUSPENDED.fr.company);
  await expect(main(page).getByRole("link", { name: SUSPENDED.fr.orders })).toHaveAttribute(
    "href",
    "/fr/pro/commandes",
  );
});

for (const [name, reply] of [
  ["a customer who is not suspended", null],
  ["a GET /v1/me that fails", refused(500)],
] as const) {
  test(`BO-10: ${name} sees the form`, async ({ page }) => {
    const api = await fakeApi(page);
    if (reply) api.plan("GET /v1/me", ...Array.from({ length: 5 }, () => reply));
    await untilMeDrawn(page, () => page.goto("/fr/commander/expediteur"));
    await expect(addressBox(page, "Adresse de collecte")).toBeVisible();
    await expect(h1(page)).not.toHaveText(SUSPENDED.fr.title);
  });
}

test("BO-10: a guest is asked nothing about a suspension", async ({ page }) => {
  const api = await fakeApi(page);
  await page.addInitScript(() => localStorage.removeItem("fg.mock.session"));
  await start(page);
  await expect(addressBox(page, "Adresse de collecte")).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(api.calls("GET /v1/me")).toHaveLength(0);
});

test("BO-10 R202: an order that may exist keeps its review screen and its retry", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await review(page);
  api.plan("POST /v1/orders", refused(500));
  await validate(page).click();
  const retry = page.getByRole("button", { name: "Réessayer" });
  await expect(retry).toBeVisible();
  api.state.me = meFor({ suspended: true });
  await untilMeDrawn(page, () => page.reload());
  await expect(retry).toBeVisible();
  await expect(h1(page)).not.toHaveText(SUSPENDED.fr.title);
});

test("R605 W15: a guest sends no balance request", async ({ page }) => {
  const api = await fakeApi(page);
  await page.addInitScript(() => localStorage.removeItem("fg.mock.session"));
  const guest = refused(401, "AUTH_REQUIRED");
  api.plan("GET /v1/me", ...Array.from({ length: 10 }, () => guest));
  await start(page);
  await toReview(page);
  await expect(validate(page)).toBeVisible();
  expect(balanceReads(api)).toHaveLength(0);
});

test("R204_T01: a whole order, every amount from the API, no pin, one catalog read", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await start(page);
  // No mock suggestion and no map: the address is text and a délégation.
  await addressBox(page, "Adresse de collecte").fill("Avenu");
  await expect(main(page).getByText("Suggestions")).toHaveCount(0);
  await expect(main(page).getByRole("application")).toHaveCount(0);
  await toReview(page);

  // The API's total and lines. The mock would show 11,305 for this parcel.
  await expect(detail(page).getByText("12,750").first()).toBeVisible();
  await expect(main(page).getByText("11,305")).toHaveCount(0);
  await expect(detail(page).getByText("Total", { exact: true })).toBeVisible();
  await expect(detail(page).getByText("Total TTC")).toHaveCount(0);
  await expect(detail(page).getByText("[PRIX]")).toHaveCount(2);
  await expect(detail(page).getByText("Majoration", { exact: true })).toBeVisible();
  await expect(detail(page).getByText("zone La Marsa")).toBeVisible();
  await expect(main(page).getByText("Montants d'exemple")).toHaveCount(0);
  // The retry and return fees of the quote.
  await expect(main(page).getByText("5,300")).toBeVisible();
  await expect(main(page).getByText("Gratuit")).toBeVisible();
  // T43 R505: the travel fee of a pickup the customer makes impossible, from the quote.
  const attempts = main(page).getByRole("region", {
    name: "Si la collecte ou la livraison échoue",
  });
  await expect(attempts).toContainText("Collecte impossible à cause du client");
  await expect(attempts).toContainText("5,200");

  await payAndAccept(page);
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation\?n=FG-/);

  expect(api.calls("GET /v1/services")).toHaveLength(1);
  expect(quotes(api).map((call) => call.body?.service)).toEqual(["express", "standard"]);
  const sent = JSON.stringify(api.state.calls.map((call) => call.body));
  expect(sent).not.toContain('"pin"');
  expect(orders(api)).toHaveLength(1);
  expect(orders(api)[0]!.body).toMatchObject({
    accepted_total_millimes: 12_750,
    sender: { address: { text: "Avenue Habib Bourguiba", zone_id: ZONES.tunis } },
    recipient: { address: { text: "Rue Ibn Khaldoun", zone_id: ZONES.marsa } },
  });
  // R207: every quote is asked for the pickup slot of the order.
  const { sender } = orders(api)[0]!.body as { sender: { slot: { start_at: string } } };
  expect(quotes(api).map((call) => call.body?.pickup_start_at)).toEqual([
    sender.slot.start_at,
    sender.slot.start_at,
  ]);
  expect(api.state.unexpected).toEqual([]);
});

test("FE-02 W14 W15: the delays announced are those of the catalog's settings", async ({
  page,
}) => {
  await fakeApi(page);
  await toService(page);
  const card = (name: RegExp) => main(page).getByRole("radio", { name });
  await expect(card(/^Express/)).toHaveAccessibleName(/Livré en moins de 6\sh après l'enlèvement/);
  await expect(card(/^Standard/)).toHaveAccessibleName(
    /Livré au plus tard 2\sjours après le jour de l'enlèvement/,
  );
  await chooseStandard(page);
  await page.getByRole("button", { name: "Vérifier ma commande" }).click();
  await expect(page).toHaveURL(/\/commander\/verification$/);
  await expect(main(page)).toContainText(
    "Standard, au plus tard 2 jours après le jour de l'enlèvement",
  );
});

const OTHER_FEES = {
  retry_fee_millimes: 1_500,
  return_fee_millimes: 6_400,
  travel_fee_millimes: 7_200,
};
const attemptsOf = (page: Page) =>
  main(page).getByRole("region", { name: "Si la collecte ou la livraison échoue" });
const freightBox = (page: Page) => main(page).locator("#order-freight");

test("R504 R505 T43 W15: the fees shown are the quote's, even when the catalog says others", async ({
  page,
}) => {
  const api = await fakeApi(page);
  // The catalog keeps 0, 5,300 and 5,200; the quote announces others.
  api.state.quote = { fees: OTHER_FEES };
  await start(page);
  await toReview(page);
  const attempts = attemptsOf(page);
  await expect(attempts).toContainText("1,500");
  await expect(attempts).toContainText("6,400");
  await expect(attempts).toContainText("7,200");
  await expect(attempts).not.toContainText("5,300");
  await expect(attempts).not.toContainText("5,200");
  await expect(attempts).not.toContainText("Gratuit");
  // R607: the freight box names the quote's return fee.
  await radio(page, /à la livraison/).click();
  await expect(freightBox(page)).toHaveAccessibleName(/6,400/);
});

test("D8 R401 ZA3 W15: a declared value above the quote's threshold shows the agent-by-phone proof", async ({
  page,
}) => {
  const api = await fakeApi(page);
  // fillParcel declares 48,500 TND.
  api.state.quote = { codeThreshold: 40_000 };
  await start(page);
  await toReview(page);
  await expect(main(page)).toContainText(
    "Code envoyé au destinataire ; à défaut, validation par un agent au téléphone, avec signature et photo",
  );
});

test("R504 R505 W15: a new quote with the same total and other fees needs a new acceptance", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.plan("POST /v1/orders", refused(410, "QUOTE_EXPIRED"));
  await review(page);
  await radio(page, /à la livraison/).click();
  await freightBox(page).check();
  api.state.quote = { id: "99999999-9999-4999-8999-999999999999", fees: OTHER_FEES };
  await validate(page).click();
  await expect(attemptsOf(page)).toContainText("6,400");
  await expect(freightBox(page)).not.toBeChecked();
  await expect(validate(page)).toHaveAttribute("aria-disabled", "true");
  await freightBox(page).check();
  await validate(page).click({ force: true });
  expect(orders(api)).toHaveLength(1);
  await page.getByRole("button", { name: "Accepter le nouveau prix" }).click();
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
  expect(orders(api)[1]!.body).toMatchObject({
    quote_id: "99999999-9999-4999-8999-999999999999",
    accepted_total_millimes: 12_750,
  });
});

test("R504 R505: a saved draft whose quote has no announced fees asks a new quote", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await review(page);
  const asked = quotes(api).length;
  await page.evaluate(() => {
    const draft = JSON.parse(localStorage.getItem("fg.order.draft.v1")!);
    delete draft.quote.api.announcedFees;
    localStorage.setItem("fg.order.draft.v1", JSON.stringify(draft));
  });
  api.state.quote = { fees: OTHER_FEES };
  await page.reload();
  // The stored quote is no price any more: W14 asks again.
  await expect(page).toHaveURL(/\/commander\/service/);
  await expect.poll(() => quotes(api).length).toBeGreaterThan(asked);
});

test("W14: going back and forth asks no new quote", async ({ page }) => {
  const api = await fakeApi(page);
  await toService(page);
  await chooseStandard(page);
  await page.getByRole("button", { name: "Retour" }).click();
  await expect(page).toHaveURL(/\/commander\/colis$/);
  await page.getByRole("button", { name: "Continuer" }).click();
  await expect(radio(page, /Express/)).toBeEnabled();
  await expect(radio(page, /Standard/)).toBeEnabled();
  expect(quotes(api)).toHaveLength(2);
});

test("another delivery délégation after a quote is priced again and sent", async ({ page }) => {
  const api = await fakeApi(page);
  await review(page);
  await page.goto("/fr/commander/destinataire");
  await page.getByLabel("Délégation").selectOption(ZONES.tunis);
  await expect(page.getByRole("status").filter({ hasText: "Adresse desservie." })).toBeVisible();
  await page.goto("/fr/commander/verification");
  // The old price does not stand for the new address.
  await expect(page).toHaveURL(/\/commander\/service$/);
  await expect(radio(page, /Standard/)).toBeEnabled();
  await page.getByRole("button", { name: "Vérifier ma commande" }).click();
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
  expect(quotes(api).at(-1)!.body).toMatchObject({ arrival: { zone_id: ZONES.tunis } });
  expect(orders(api)[0]!.body).toMatchObject({
    recipient: { address: { zone_id: ZONES.tunis } },
  });
});

test("W14: Programmée is not in the catalog, packaging comes from the catalog", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await start(page);
  await fillSender(page);
  await fillRecipient(page);
  await expect(page).toHaveURL(/\/commander\/colis$/);
  // W13: the lowest "from" price of the catalog.
  await expect(main(page).getByRole("complementary").getByText("11,800")).toBeVisible();
  await page.getByRole("checkbox", { name: "Emballage Apex Delivery (par colis)" }).check();
  await fillParcel(page);
  await expect(radio(page, /Programmée/)).toBeDisabled();
  await expect(radio(page, /Programmée/)).toHaveAccessibleName(/Pas encore disponible\./);
  await expect(radio(page, /Express/)).toBeDisabled();
  await expect(radio(page, /Express/)).toHaveAccessibleName(/avec l'emballage Apex Delivery/);
  // 12,750 and 2,300 of packaging.
  await expect(radio(page, /Standard/)).toHaveAccessibleName(/15,050/);
  expect(quotes(api).map((call) => call.body?.service)).toEqual(["standard"]);
});

test("W13: fragile with no fee cannot be ticked, and a ticked draft cannot continue", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.catalog = catalog({
    extras: [{ code: "fragile", fee_millimes: null }],
    offers: catalog().offers.map((offer) => ({ ...offer, from_price_millimes: null })),
  });
  await start(page);
  await fillSender(page);
  await fillRecipient(page);
  await expect(page).toHaveURL(/\/commander\/colis$/);
  const fragile = page.getByRole("checkbox", { name: /Colis fragile/ });
  await expect(fragile).toBeDisabled();
  await expect(fragile).toHaveAccessibleName(/Pas encore disponible\./);
  // No "from" price in the catalog: no amount at all.
  await expect(main(page).getByText(/Dès/)).toHaveCount(0);

  // A draft that already has it ticked: never removed silently.
  await page.evaluate(() => {
    const draft = JSON.parse(localStorage.getItem("fg.order.draft.v1")!) as {
      parcel: Record<string, unknown>;
    };
    draft.parcel.fragile = true;
    localStorage.setItem("fg.order.draft.v1", JSON.stringify(draft));
  });
  await page.reload();
  await expect(fragile).toBeChecked();
  await expect(fragile).toBeEnabled();
  await page.getByRole("radio", { name: /Petit colis/ }).check();
  await textbox(page, "Poids estimé (kg)").fill("2");
  await textbox(page, "Contenu").fill("Vêtements");
  await page.getByRole("button", { name: "Continuer" }).click();
  await expect(fragile).toBeFocused();
  await expect(page).toHaveURL(/\/commander\/colis$/);
  await fragile.click();
  await page.getByRole("button", { name: "Continuer" }).click();
  await expect(page).toHaveURL(/\/commander\/service$/);
});

test("R201_T04: an out-of-zone délégation goes to W17 before any quote", async ({ page }) => {
  const api = await fakeApi(page);
  await start(page);
  await fillSender(page, undefined, "Route de Sousse, km 40");
  await expect(page).toHaveURL(/\/commander\/hors-zone$/);
  expect(quotes(api)).toHaveLength(0);
});

test("a quote that calls an address unconfirmed asks for its délégation again", async ({
  page,
}) => {
  const api = await fakeApi(page);
  const unconfirmed = refused(422, "RULE_REFUSED", [
    { name: "arrival", reason: "addressUnconfirmed" },
  ]);
  api.plan("POST /v1/quotes", unconfirmed, unconfirmed);
  await start(page);
  await fillSender(page);
  await fillRecipient(page);
  await fillParcel(page);
  await expect(page).toHaveURL(/\/commander\/destinataire$/);
  await expect(main(page).getByText("Choisissez la délégation de cette adresse.")).toBeVisible();
  await expect(page.getByLabel("Délégation")).toHaveValue("");
  await expect(addressBox(page, "Adresse de livraison")).toHaveValue("Rue Ibn Khaldoun");
});

test("a quote that fails shows no amount and can be asked again", async ({ page }) => {
  const api = await fakeApi(page);
  api.plan("POST /v1/quotes", refused(500), "abort");
  await toService(page);
  const alert = main(page)
    .getByRole("alert")
    .filter({ hasText: "Le prix ne peut pas être calculé" });
  await expect(alert).toBeVisible();
  await expect(radio(page, /Standard/)).toBeDisabled();
  await expect(main(page).getByText(/\d,\d{3}/)).toHaveCount(0);
  await alert.getByRole("button", { name: "Réessayer" }).click();
  // O1: before an offer is chosen, the lowest price of the cards.
  await expect(main(page).getByRole("complementary", { name: "Votre prix" })).toContainText(/Dès/);
  await chooseStandard(page);
  await expect(radio(page, /Standard/)).toHaveAccessibleName(/12,750/);
});

test("O1: no lowest price while an offer is still being priced", async ({ page }) => {
  await fakeApi(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/v1/quotes", async (route) => {
    if (route.request().postData()?.includes('"standard"')) await held;
    await route.fallback();
  });
  await toService(page);
  await expect(radio(page, /Express/)).toBeEnabled();
  await expect(main(page).getByText(/^Dès/)).toHaveCount(0);
  release();
  const price = main(page).getByRole("complementary", { name: "Votre prix" });
  await expect(price).toContainText(/Dès 12,750/);
});

test("the délégations cannot be read: a message, then a retry", async ({ page }) => {
  const api = await fakeApi(page);
  api.plan("GET /v1/services", refused(500));
  await start(page);
  const alert = main(page).getByRole("alert").filter({ hasText: "La liste des délégations" });
  await expect(alert).toBeVisible();
  await alert.getByRole("button", { name: "Réessayer" }).click();
  await typeAddress(page, "Adresse de collecte", "12 rue de la Liberté");
  await expect(page.getByRole("status").filter({ hasText: "Adresse desservie." })).toBeVisible();
});

for (const [name, answer] of [
  ["404", refused(404, "NOT_FOUND")],
  ["410", refused(410, "QUOTE_EXPIRED")],
  [
    "422 quoteChanged on sender.slot",
    refused(422, "RULE_REFUSED", [{ name: "sender.slot", reason: "quoteChanged" }]),
  ],
] as const) {
  test(`${name} on the order: old and new price, a new click, a new key`, async ({ page }) => {
    const api = await fakeApi(page);
    api.plan("POST /v1/orders", answer);
    await review(page);
    api.state.quote = { total: 13_400, id: "99999999-9999-4999-8999-999999999999" };
    await validate(page).click();
    await expect(detail(page).getByText("Le prix a changé : 12,750")).toContainText("13,400");
    expect(orders(api)).toHaveLength(1);
    // Never sent without a new acceptance (the button is aria-disabled but still answers).
    await expect(validate(page)).toHaveAttribute("aria-disabled", "true");
    await validate(page).click({ force: true });
    await expect(
      main(page).getByRole("alert").filter({ hasText: "Acceptez le nouveau prix pour continuer." }),
    ).toBeVisible();
    expect(orders(api)).toHaveLength(1);

    await page.getByRole("button", { name: "Accepter le nouveau prix" }).click();
    await validate(page).click();
    await expect(page).toHaveURL(/\/commander\/confirmation/);
    const [first, second] = orders(api);
    expect(second!.body).toMatchObject({
      quote_id: "99999999-9999-4999-8999-999999999999",
      accepted_total_millimes: 13_400,
    });
    expect(second!.idempotencyKey).not.toBe(first!.idempotencyKey);
  });
}

test("R202: a 500 keeps the key and bytes and says the service did not answer", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.plan("POST /v1/orders", refused(500));
  await review(page);
  await validate(page).click();
  await expect(main(page).getByText("Le service n'a pas répondu.")).toBeVisible();
  await expect(main(page).getByText("La connexion a été coupée.")).toHaveCount(0);
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
  const [first, second] = orders(api);
  expect(second!.body).toEqual(first!.body);
  expect(second!.idempotencyKey).toBe(first!.idempotencyKey);
});

test("R202 #733: a 429 on the order says too many attempts, and a retry sends the same key and bytes", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.plan("POST /v1/orders", refused(429, "TOO_MANY_ATTEMPTS"));
  await review(page);
  await validate(page).click();
  await expect(main(page).getByText("Trop de tentatives, réessayez plus tard.")).toBeVisible();
  await expect(main(page).getByText("Le service n'a pas répondu.")).toHaveCount(0);
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
  const [first, second] = orders(api);
  expect(second!.body).toEqual(first!.body);
  expect(second!.idempotencyKey).toBe(first!.idempotencyKey);
});

test("RV-39: KEY_REUSED on a retry keeps the key, never a new order", async ({ page }) => {
  const api = await fakeApi(page);
  const reused = refused(409, "KEY_REUSED");
  api.plan("POST /v1/orders", "abort", reused, reused);
  await review(page);
  await validate(page).click();
  await expect(main(page).getByText("La connexion a été coupée.")).toBeVisible();
  const retry = page.getByRole("button", { name: "Réessayer" });
  await retry.click();
  await expect(main(page).getByText("Le service n'a pas répondu.")).toBeVisible();
  await retry.click();
  await expect.poll(() => orders(api).length).toBe(3);
  await expect(retry).toBeVisible();
  await expect(validate(page)).toHaveCount(0);
  expect(new Set(orders(api).map((call) => call.idempotencyKey)).size).toBe(1);
  expect(new Set(orders(api).map((call) => JSON.stringify(call.body))).size).toBe(1);
});

test("R205: a quote good for 20 minutes is announced with 20, not today's 15", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.quote = { validityMinutes: 20 };
  await chosen(page);
  await expect(aside(page)).toContainText("Prix garanti 20 minutes.");
});

test("R205_T05: after 15 minutes on W15 the new price shows and is accepted again", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await review(page);
  api.state.quote = { total: 13_100 };
  await page.clock.fastForward("15:05");
  await expect(detail(page).getByText("Le prix a changé : 12,750")).toContainText("13,100");
  expect(quotes(api)).toHaveLength(3);
  expect(orders(api)).toHaveLength(0);
  await page.getByRole("button", { name: "Accepter le nouveau prix" }).click();
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
  expect(orders(api)[0]!.body).toMatchObject({ accepted_total_millimes: 13_100 });
});

test("W14 left open past 15 minutes asks again: no expired price stays on a card", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await toService(page);
  await chooseStandard(page);
  api.state.quote = { total: 13_100 };
  await page.clock.fastForward("15:05");
  await expect(radio(page, /Standard/)).toHaveAccessibleName(/13,100/);
  await expect(radio(page, /Express/)).toHaveAccessibleName(/13,100/);
  await expect(main(page).getByText("12,750")).toHaveCount(0);
  await expect(radio(page, /Standard/)).toBeChecked();
  expect(quotes(api)).toHaveLength(4);
});

test("T38 two surcharges are each named with their amount and ceiling (R207)", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.quote = {
    surcharges: [
      { code: "rain", millimes: 900, ceiling_millimes: 3_000 },
      { code: "demand", millimes: 1_200, ceiling_millimes: 1_500 },
    ],
  };
  await toService(page);
  await chooseStandard(page);
  await expect(main(page).getByText(/Majoration pluie de 0,900/)).toContainText("3,000");
  await expect(main(page).getByText(/Majoration forte demande de 1,200/)).toContainText("1,500");

  // W15, before the customer validates: one row per surcharge, each with its own amount.
  await main(page).getByRole("button", { name: "Vérifier ma commande" }).click();
  await expect(page).toHaveURL(/\/commander\/verification$/);
  const row = (name: string) =>
    main(page)
      .locator("dt", { hasText: `Majoration ${name}` })
      .locator("xpath=..");
  await expect(row("pluie")).toContainText("3,000");
  await expect(row("pluie")).toContainText("0,900");
  await expect(row("forte demande")).toContainText("1,500");
  await expect(row("forte demande")).toContainText("1,200");
});

for (const locale of ["fr", "ar"] as const) {
  test(`${locale} at 360 px: the délégation select, W14 and W15 (axe, no scroll)`, async ({
    page,
  }) => {
    await fakeApi(page);
    await page.setViewportSize({ width: 360, height: 800 });
    await page.clock.install({ time: MORNING });
    await page.goto(`/${locale}/commander/expediteur`);
    const select = main(page)
      .locator("select")
      .filter({ has: page.locator("optgroup") });
    await expect(select.locator("option")).toHaveCount(4);
    await expect(select.locator("optgroup").first()).toHaveAttribute(
      "label",
      locale === "ar" ? "أريانة" : "Ariana",
    );
    const check = async (name: string) => {
      expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
      await shot(page, `api-${name}-${locale}-360`);
      expect(await axe(page), "axe violations").toEqual([]);
    };
    await main(page).locator("input").first().fill("12 rue de la Liberté");
    await select.selectOption(ZONES.tunis);
    await expect(main(page).getByRole("status").filter({ hasText: /\S/ })).not.toHaveCount(0);
    await check("w11");

    // A priced draft of this page, for W14 and W15.
    await page.evaluate(
      ([tunis, marsa]) => {
        const draft = JSON.parse(localStorage.getItem("fg.order.draft.v1")!);
        const zoned = (id: string, text: string) => ({
          text,
          landmark: "",
          confirmed: true,
          pin: null,
          zoneId: id,
          zone: { status: "in-zone", services: ["express", "standard"], zone: id },
        });
        const start = "2026-11-04T10:00:00.000Z";
        draft.sender = {
          address: zoned(tunis!, "12 rue de la Liberté"),
          name: "Yasmine K.",
          phone: "+216 20 000 000",
          slot: { id: "s", startUtc: start, endUtc: "2026-11-04T12:00:00.000Z" },
        };
        draft.recipient.address = zoned(marsa!, "Rue Ibn Khaldoun");
        draft.recipient.name = "Amel B.";
        draft.recipient.phone = "+216 50 000 000";
        draft.parcel = { ...draft.parcel, type: "small", weights: ["2"], content: "Vêtements" };
        localStorage.setItem("fg.order.draft.v1", JSON.stringify(draft));
      },
      [ZONES.tunis, ZONES.marsa],
    );
    await page.goto(`/${locale}/commander/service`);
    await expect(main(page).locator("#service-standard")).toBeEnabled();
    await main(page).locator("#service-standard").click();
    await expect(main(page).locator("#service-standard")).toBeChecked();
    await check("w14");
    await page.goto(`/${locale}/commander/verification`);
    await expect(
      main(page)
        .getByText(/12[,.]750/)
        .first(),
    ).toBeVisible();
    await check("w15");
  });
}

test("GH-162: the api-mode order funnel logs no CSP violation", async ({ page }) => {
  const violations = watchCspViolations(page);
  const api = await fakeApi(page);
  await start(page);
  await toReview(page);
  await payAndAccept(page);
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation\?n=FG-/);
  await page.waitForLoadState("networkidle");
  expect(orders(api)).toHaveLength(1);
  expect(violations).toEqual([]);
});

// CMD-10 (XA2): the promo code of W14. The fake takes 1,250 off any code; a refusal is planned.
const CODE = "BIENVENUE";
const INVALID = "Ce code promo n'est pas valable pour cette commande.";
const promoRefusal = () =>
  refused(422, "RULE_REFUSED", [{ name: "promo_code", reason: "promoInvalid" }]);
const promoInput = (page: Page) => textbox(page, "Code promo (facultatif)");
/** One line until it is asked for (O2). */
const openPromo = (page: Page, label = "Code promo (facultatif)") =>
  page.getByRole("button", { name: label }).click();
const applyButton = (page: Page) => page.getByRole("button", { name: "Appliquer" });
const removeButton = (page: Page) => page.getByRole("button", { name: `Retirer le code ${CODE}` });
const toReviewButton = (page: Page) =>
  main(page).getByRole("button", { name: "Vérifier ma commande" });
const codeSent = (call: { body: Row | null }) => call.body?.promo_code ?? null;
const aside = (page: Page) => main(page).getByRole("complementary", { name: "Votre prix" });
const savedCode = async (page: Page) =>
  (JSON.parse((await savedDraft(page))!) as { promoCode?: string | null }).promoCode ?? null;

/** W14 with Standard chosen, its price on screen. */
async function chosen(page: Page) {
  await toService(page);
  await chooseStandard(page);
  await expect(aside(page)).toContainText("12,750");
}

test("CMD-10 W14: applying a code prices every offer with it, and Retirer takes it off", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await chosen(page);
  const before = quotes(api).length;
  await openPromo(page);
  await expect(promoInput(page)).toBeFocused();
  await promoInput(page).fill("bien venue");
  await promoInput(page).press("Enter");
  await expect(removeButton(page)).toBeVisible();
  await expect(removeButton(page)).toBeFocused();
  await expect(page).toHaveURL(/\/commander\/service$/);
  await expect(radio(page, /Standard/)).toHaveAccessibleName(/11,500/);
  await expect(radio(page, /Express/)).toHaveAccessibleName(/16,000/);
  await expect(radio(page, /Standard/)).toBeChecked();
  await expect(aside(page)).toContainText("11,500");
  await expect(aside(page)).toContainText(`Remise (${CODE})`);
  // The chosen offer is asked first, then the others: all with the code as the domain writes it.
  const sent = quotes(api).slice(before);
  expect(sent.map((call) => [call.body?.service, codeSent(call)])).toEqual([
    ["standard", CODE],
    ["express", CODE],
  ]);

  await removeButton(page).click();
  await expect(promoInput(page)).toBeFocused();
  await expect(radio(page, /Standard/)).toHaveAccessibleName(/12,750/);
  await expect(aside(page)).toContainText("12,750");
  await expect(aside(page)).not.toContainText("Remise");
  expect(await savedCode(page)).toBeNull();
});

test("CMD-10 W14: a refused code says so on the field and the price without it stays", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await chosen(page);
  const before = quotes(api).length;
  api.plan("POST /v1/quotes", promoRefusal());
  await openPromo(page);
  await promoInput(page).fill("FAUX-CODE");
  await applyButton(page).click();
  await expect(promoInput(page)).toHaveAccessibleDescription(INVALID);
  await expect(promoInput(page)).toHaveAttribute("aria-invalid", "true");
  await expect(promoInput(page)).toBeFocused();
  // One wrong try, not one per offer.
  expect(quotes(api)).toHaveLength(before + 1);
  await expect(aside(page)).toContainText("12,750");
  await expect(radio(page, /Express/)).toHaveAccessibleName(/17,250/);

  // Continue never drops the typed code silently.
  api.plan("POST /v1/quotes", promoRefusal());
  await toReviewButton(page).click();
  await expect(promoInput(page)).toHaveAccessibleDescription(
    `${INVALID} Effacez le champ pour continuer sans code.`,
  );
  await expect(page).toHaveURL(/\/commander\/service$/);
  await promoInput(page).fill("");
  await toReviewButton(page).click();
  await expect(page).toHaveURL(/\/commander\/verification$/);
  await expect(main(page).locator("dt", { hasText: "Remise" })).not.toContainText("FAUX");
});

test("CMD-10 W14: after too many tries, the order still goes without a code", async ({ page }) => {
  const api = await fakeApi(page);
  await chosen(page);
  api.plan("POST /v1/quotes", refused(429, "TOO_MANY_ATTEMPTS"));
  await openPromo(page);
  await promoInput(page).fill(CODE);
  await applyButton(page).click();
  await expect(promoInput(page)).toHaveAccessibleDescription(
    "Trop de tentatives, réessayez plus tard.",
  );
  await expect(aside(page)).toContainText("12,750");
  await promoInput(page).fill("");
  await toReviewButton(page).click();
  await payAndAccept(page);
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
  expect(orders(api)[0]!.body).toMatchObject({ accepted_total_millimes: 12_750 });
});

test("CMD-10 W14 to W15: Continue applies a typed code first, and every re-quote sends it", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await chosen(page);
  await openPromo(page);
  await promoInput(page).fill(CODE);
  await toReviewButton(page).click();
  await expect(page).toHaveURL(/\/commander\/verification$/);
  const row = main(page)
    .locator("dt", { hasText: `Remise (${CODE})` })
    .locator("xpath=..");
  await expect(row).toContainText("-1,250");
  await payAndAccept(page);

  // The price expires on W15: asked again with the code.
  const before = quotes(api).length;
  await page.clock.fastForward("16:00");
  await expect.poll(() => quotes(api).length).toBeGreaterThan(before);
  expect(codeSent(quotes(api).at(-1)!)).toBe(CODE);

  // A changed parcel: the step is reopened and every offer is asked with the code.
  await page.goto("/fr/commander/colis");
  await textbox(page, "Poids estimé (kg)").fill("3");
  const sofar = quotes(api).length;
  await page.getByRole("button", { name: "Continuer" }).click();
  await expect(removeButton(page)).toBeVisible();
  await expect(radio(page, /Express/)).toHaveAccessibleName(/16,000/);
  expect(quotes(api).slice(sofar).map(codeSent)).toEqual([CODE, CODE]);
});

/** Holds the next quote request with a code until `release`, then lets the fake answer it. */
async function holdCodeQuote(page: Page) {
  let release = () => {};
  let arrived = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  const held = new Promise<void>((resolve) => (arrived = resolve));
  let first = true;
  await page.route("**/v1/quotes", async (route) => {
    if (first && (route.request().postDataJSON() as Row).promo_code) {
      first = false;
      arrived();
      await released;
    }
    await route.fallback();
  });
  return { held, release };
}

test("CMD-10 W14: Retour while Continue applies a code: the late price moves nothing", async ({
  page,
}) => {
  await fakeApi(page);
  await chosen(page);
  const slow = await holdCodeQuote(page);
  await openPromo(page);
  await promoInput(page).fill(CODE);
  await toReviewButton(page).click();
  await slow.held;
  await main(page).getByRole("button", { name: "Retour" }).click();
  await expect(page).toHaveURL(/\/commander\/colis$/);
  await page.evaluate(() => {
    const pushed: string[] = [];
    Object.assign(window, { pushed });
    const push = history.pushState.bind(history);
    history.pushState = (data, unused, url) => {
      pushed.push(String(url));
      push(data, unused, url);
    };
  });
  slow.release();
  // The answer is in once the code is saved; a navigation of the user's own then runs after any late one.
  await expect.poll(() => savedCode(page)).toBe(CODE);
  await page.getByRole("button", { name: "Continuer" }).click();
  await expect(page).toHaveURL(/\/commander\/service$/);
  const pushed = await page.evaluate(() => (window as unknown as { pushed: string[] }).pushed);
  expect(pushed.filter((url) => url.includes("verification"))).toEqual([]);
});

test("CMD-10 W14: an answer dropped for another account does not make Appliquer dead", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await chosen(page);
  const slow = await holdCodeQuote(page);
  const before = quotes(api).length;
  await openPromo(page);
  await promoInput(page).fill(CODE);
  await applyButton(page).click();
  await slow.held;
  // Another account signs in meanwhile: the quote desk drops the answer on its way.
  await page.evaluate((id) => {
    const session = JSON.parse(localStorage.getItem("fg.mock.session")!) as object;
    localStorage.setItem(
      "fg.mock.session",
      JSON.stringify({ ...session, accountId: id, userId: id }),
    );
  }, ACCOUNTS.other);
  slow.release();
  await expect(removeButton(page)).toBeVisible();
  await expect(aside(page)).toContainText("11,500");
  expect(
    quotes(api)
      .slice(before, before + 2)
      .map(codeSent),
  ).toEqual([CODE, CODE]);
});

test("CMD-10 R205: a code refused at a re-quote comes off, is said, and the price waits", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await chosen(page);
  await openPromo(page);
  await promoInput(page).fill(CODE);
  await applyButton(page).click();
  await toReviewButton(page).click();
  await payAndAccept(page);
  api.plan("POST /v1/quotes", promoRefusal());
  const before = quotes(api).length;
  await page.clock.fastForward("16:00");
  await expect(main(page).getByText(/Ce code promo ne peut plus être utilisé/)).toBeVisible();
  const accept = page.getByRole("button", { name: "Accepter le nouveau prix" });
  await expect(accept).toBeVisible();
  expect(quotes(api).slice(before).map(codeSent)).toEqual([CODE, null]);
  await validate(page).click({ force: true });
  expect(orders(api)).toHaveLength(0);
  await accept.click();
  await expect(main(page).getByText(/Ce code promo ne peut plus/)).toHaveCount(0);
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
  expect(orders(api)[0]!.body).toMatchObject({ accepted_total_millimes: 12_750 });
});

test("CMD-10 R202: an order refused for its code creates nothing and asks the new price", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await chosen(page);
  await openPromo(page);
  await promoInput(page).fill(CODE);
  await applyButton(page).click();
  await toReviewButton(page).click();
  await payAndAccept(page);
  api.plan("POST /v1/orders", promoRefusal());
  const before = quotes(api).length;
  await validate(page).click();
  await expect(main(page).getByText(/Ce code promo ne peut plus être utilisé/)).toBeVisible();
  await expect(page).not.toHaveURL(/confirmation/);
  await expect(page.getByRole("button", { name: "Réessayer" })).toHaveCount(0);
  const accept = page.getByRole("button", { name: "Accepter le nouveau prix" });
  await expect(accept).toBeVisible();
  expect(quotes(api).slice(before).map(codeSent)).toEqual([null]);
  expect(await savedCode(page)).toBeNull();
  await accept.click();
  await validate(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
  const [first, second] = orders(api);
  expect(second!.body).toMatchObject({ accepted_total_millimes: 12_750 });
  expect(second!.body?.quote_id).not.toBe(first!.body?.quote_id);
  expect(second!.idempotencyKey).not.toBe(first!.idempotencyKey);
});

const PROMO_WORDS = {
  fr: { input: "Code promo (facultatif)", apply: "Appliquer", remove: /^Retirer/ },
  ar: { input: "الرمز الترويجي (اختياري)", apply: "تطبيق", remove: /^إزالة/ },
} as const;

for (const locale of ["fr", "ar"] as const) {
  for (const width of [360, 1440] as const) {
    test(`CMD-10 ${locale} at ${width} px: the code on W14 and W15 (axe, no scroll)`, async ({
      page,
    }) => {
      const api = await fakeApi(page);
      const words = PROMO_WORDS[locale];
      await chosen(page);
      await page.setViewportSize({ width, height: 900 });
      if (locale === "ar") await page.goto("/ar/commander/service");
      const check = async (name: string) => {
        await page.evaluate(() => document.fonts.ready);
        expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
        await shot(page, `promo-${name}-${locale}-${width}`);
        expect(await axe(page), "axe violations").toEqual([]);
      };
      const input = textbox(page, words.input);
      // Both offers priced first, so the planned refusal answers the ask with the code.
      await expect(main(page).getByRole("radio", { name: /TND/ })).toHaveCount(2);
      api.plan("POST /v1/quotes", promoRefusal());
      await openPromo(page, words.input);
      await input.fill("FAUX-CODE");
      await page.getByRole("button", { name: words.apply }).click();
      await expect(input).toHaveAttribute("aria-invalid", "true");
      await check("refused");
      await input.fill(CODE);
      await input.press("Enter");
      await expect(page.getByRole("button", { name: words.remove })).toBeVisible();
      // The card of the desktop, the bar of the phone (O2).
      const price = width < 900 ? page.locator(".step-bar") : main(page).getByRole("complementary");
      await expect(price).toContainText(/11[.,]500/);
      await check("applied");
      await page.goto(`/${locale}/commander/verification`);
      await expect(main(page).locator("dt", { hasText: CODE })).toBeVisible();
      await expect(main(page).locator("dt bdi", { hasText: CODE })).toHaveAttribute("dir", "ltr");
      await check("review");
      expect(api.state.unexpected).toEqual([]);
    });
  }
}

test("FE-10 W14: a 429 on the quotes says too many attempts, and a retry prices", async ({
  page,
}) => {
  const api = await fakeApi(page);
  const limited = refused(429, "TOO_MANY_ATTEMPTS");
  api.plan("POST /v1/quotes", limited, limited, limited);
  await toService(page);
  await expect(main(page).getByText("Trop de tentatives, réessayez plus tard.")).toBeVisible();
  await expect(main(page).getByText("Le prix ne peut pas être calculé")).toHaveCount(0);
  api.plan("POST /v1/quotes");
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(radio(page, /Standard/)).toBeEnabled();
});

// FE-03: Petit colis carries 5 kg here, and the list of forbidden objects is set.
const LIMITED = () =>
  catalog({
    parcel_types: [{ code: "small", max_weight_g: 5_000, max_side_cm: null }],
    forbidden_objects: { fr: "Armes et munitions.", ar: "الأسلحة.", en: "Weapons." },
  });
const weightField = (page: Page) => textbox(page, "Poids estimé (kg)");
const tooHeavy = (page: Page) =>
  main(page).getByText("Ce type d'envoi est limité à 5 kg par colis.");
const onward = (page: Page) => page.getByRole("button", { name: "Continuer" }).click();

test("FE-03 W13: a parcel over the type's limit is refused at the weight field; W15 shows the list", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.catalog = LIMITED();
  await start(page);
  await fillSender(page);
  await fillRecipient(page);
  await expect(radio(page, /Petit colis/)).toHaveAccessibleName(/Jusqu'à 5\skg/);
  await expect(radio(page, /Moyen/)).toHaveAccessibleName(/\[LIMITE\]/);
  await radio(page, /Petit colis/).check();
  await weightField(page).fill("6");
  await textbox(page, "Contenu").fill("Vêtements");
  await expect(tooHeavy(page)).toHaveCount(0);
  await onward(page);
  await expect(page).toHaveURL(/\/commander\/colis$/);
  await expect(weightField(page)).toBeFocused();
  await expect(weightField(page)).toHaveAttribute("aria-invalid", "true");
  await expect(weightField(page)).toHaveAccessibleDescription(/limité à 5 kg/);
  expect(await axe(page)).toEqual([]);

  // Changing the type checks the weight again.
  await radio(page, /Moyen/).check();
  await expect(tooHeavy(page)).toHaveCount(0);
  await radio(page, /Petit colis/).check();
  await expect(tooHeavy(page)).toBeVisible();

  await weightField(page).fill("5");
  await expect(tooHeavy(page)).toHaveCount(0);
  await onward(page);
  await chooseStandard(page);
  await page.getByRole("button", { name: "Vérifier ma commande" }).click();
  await expect(page).toHaveURL(/\/commander\/verification$/);
  const terms = page.getByRole("checkbox", { name: /CGV/ });
  await expect(terms).toHaveAccessibleDescription(/Objets interdits :\s*Armes et munitions\./);
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
  expect(await axe(page)).toEqual([]);
  expect(api.state.unexpected).toEqual([]);
});

test("FE-03 W14: a draft the API finds too heavy is told, and goes back to the weight", async ({
  page,
}) => {
  const api = await fakeApi(page);
  // The limit is set after the customer passed the parcel step.
  const over = refused(422, "RULE_REFUSED", [{ name: "parcels.0.weight_g", reason: "tooHeavy" }]);
  api.plan("POST /v1/quotes", over, over);
  await toService(page);
  await expect(main(page).getByText("Ces colis dépassent la limite")).toBeVisible();
  api.state.catalog = catalog({
    parcel_types: [{ code: "small", max_weight_g: 1_000, max_side_cm: null }],
  });
  await page.getByRole("button", { name: "Modifier les colis" }).click();
  await expect(page).toHaveURL(/\/commander\/colis$/);
  await expect(main(page).getByText("Ce type d'envoi est limité à 1 kg par colis.")).toBeVisible();
  await weightField(page).fill("1");
  await onward(page);
  await expect(page).toHaveURL(/\/commander\/service$/);
});
