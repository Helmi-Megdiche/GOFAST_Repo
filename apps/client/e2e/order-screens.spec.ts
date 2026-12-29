import { expect, test, type Page } from "@playwright/test";
import { askCode, fill, h1, me, noOverflow, tab, text, typeCode } from "./helpers";
import {
  addressBox,
  back,
  bar,
  delegation,
  field,
  main,
  MORNING,
  money,
  next,
  onStep,
  open,
  ORDER_NUMBER,
  orderApi,
  parcel,
  payAndAccept,
  PICKUP,
  recipient,
  RECIPIENT,
  sender,
  service,
  toService,
  signedIn,
  submitLabel,
  toReview,
  ZONES,
  openContact,
} from "./order-api";

const t = text("fr");
const BEFORE_SLOT = new Date(new Date(MORNING).setUTCHours(9, 55, 0, 0));

test("APP-02 AC05: signed out, ordering asks for sign-in and comes back", async ({ page }) => {
  await orderApi(page);
  await page.clock.install({ time: MORNING });
  await page.goto("/fr/commander");
  await expect(page).toHaveURL(/\/fr\/connexion\?next=/);
  await askCode(page);
  await typeCode(page, "123456");
  await onStep(page, "expediteur", 1);
});

test("APP-03 CMD-07: the header arrow and Back go one step back and keep what was typed", async ({
  page,
}) => {
  await orderApi(page);
  await signedIn(page);
  await toReview(page);
  await back(page).click();
  await onStep(page, "service", 4);
  await expect(main(page).locator("#service-standard")).toBeChecked();
  await page.goBack();
  await onStep(page, "colis", 3);
  await expect(field(page, "content")).toHaveValue("Livres");
  await expect(field(page, "weights.0")).toHaveValue("2");
  await back(page).click();
  await onStep(page, "destinataire", 2);
  await expect(field(page, "name")).toHaveValue(RECIPIENT);
  await expect(delegation(page)).toHaveValue(ZONES.marsa);
  await page.goBack();
  await onStep(page, "expediteur", 1);
  await expect(addressBox(page, "sender")).toHaveValue(PICKUP);
});

const validated = async (page: Page) => {
  await signedIn(page);
  await toReview(page);
  await payAndAccept(page);
  await next(page).click();
};

test("APP-03 R202: a lost answer, then a retry with the same key makes one order", async ({
  page,
}) => {
  const api = await orderApi(page);
  const accept = api.answers["POST /v1/orders"]!;
  api.answers["POST /v1/orders"] = () => "lost";
  await validated(page);
  await expect(bar(page).getByRole("status")).toContainText(t.order.review.lost.title);
  await expect(next(page)).toHaveText(t.order.review.lost.retry);
  api.answers["POST /v1/orders"] = accept;
  await next(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
  const posts = api.sent("POST /v1/orders");
  expect(posts).toHaveLength(2);
  expect(posts[1]!.idempotencyKey).toBe(posts[0]!.idempotencyKey);
  expect(posts[1]!.body).toEqual(posts[0]!.body);
  expect(api.orders).toHaveLength(1);
});

test("APP-03 R205: a price that changed shows the old and the new one, to be accepted", async ({
  page,
}) => {
  const api = await orderApi(page);
  const quote = api.answers["POST /v1/quotes"]!;
  const accept = api.answers["POST /v1/orders"]!;
  let raised = false;
  api.answers["POST /v1/quotes"] = async (call) => {
    const answer = await quote(call);
    if (answer === "lost" || !raised) return answer;
    const body = answer.body as {
      total_millimes: number;
      lines: { kind: string; millimes: number | null; unit_millimes: number | null }[];
    };
    body.total_millimes += 1_150;
    for (const line of body.lines)
      if (line.kind === "base") line.millimes = line.unit_millimes = line.millimes! + 1_150;
    return answer;
  };
  api.answers["POST /v1/orders"] = () => {
    raised = true;
    return {
      status: 410,
      body: { error: { code: "QUOTE_EXPIRED", message: "expired", trace_id: "e2e", fields: [] } },
    };
  };
  await validated(page);
  const changed = bar(page).getByRole("status").filter({ hasText: t.order.price.expired.title });
  await expect(changed).toContainText(money(12_750));
  await expect(changed).toContainText(money(13_900));
  await expect(next(page)).toHaveAttribute("aria-disabled", "true");
  api.answers["POST /v1/orders"] = accept;
  await bar(page).getByRole("button", { name: t.order.price.expired.accept }).click();
  await expect(next(page)).toHaveText(submitLabel(13_900));
  await next(page).click();
  await expect(page).toHaveURL(/\/commander\/confirmation/);
  expect(api.sent("POST /v1/orders").at(-1)!.body).toMatchObject({
    accepted_total_millimes: 13_900,
  });
});

test("APP-02 DR13: a customer suspended at the review is told in the bar", async ({ page }) => {
  const api = await orderApi(page);
  api.answers["POST /v1/orders"] = () => ({
    status: 422,
    body: {
      error: {
        code: "RULE_REFUSED",
        message: "refused",
        trace_id: "e2e",
        fields: [{ name: "account", reason: "accountSuspended" }],
      },
    },
  });
  await validated(page);
  await expect(bar(page).getByRole("alert")).toContainText(t.order.review.errors.accountSuspended);
  await expect(page).toHaveURL(/\/commander\/verification$/);
});

test("APP-02 BO-10: a suspended customer gets the notice and one button home", async ({ page }) => {
  const api = await orderApi(page);
  api.setAccount({ ...me(), suspended: true });
  await signedIn(page);
  await page.goto("/fr/commander");
  await expect(main(page).getByRole("heading", { name: t.order.suspended.title })).toBeFocused();
  // The step's title and "1 sur 5" leave with the form.
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  await expect(page.getByText(t.order.sender.title)).toHaveCount(0);
  await expect(main(page).getByRole("link")).toHaveCount(1);
  await expect(main(page).locator("form")).toHaveCount(0);
  await main(page).getByRole("link", { name: t.notFound.home }).click();
  await expect(page).toHaveURL(/\/fr$/);
});

test("APP-02 R201: an out-of-zone address says so, with one way back and no price", async ({
  page,
}) => {
  await orderApi(page);
  await signedIn(page);
  await open(page);
  await addressBox(page, "sender").fill("Route de Test");
  await delegation(page).selectOption(ZONES.outside);
  await openContact(page);
  await field(page, "name").fill("Amel B.");
  await next(page).click();
  await expect(page).toHaveURL(/\/fr\/commander\/hors-zone$/);
  await expect(main(page)).toContainText(t.order.outOfZone.title);
  await expect(main(page)).toContainText(t.order.outOfZone.textApp);
  await expect(main(page)).not.toContainText("TND");
  await expect(main(page).getByRole("link")).toHaveCount(1);
  await main(page).getByRole("link", { name: t.order.outOfZone.change }).click();
  await onStep(page, "expediteur", 1);
  await expect(addressBox(page, "sender")).toHaveValue("Route de Test");
});

/** The focused invalid control and its error are wholly on screen, above the bottom bar. */
async function aboveBar(page: Page, errorId?: string) {
  const step = new URL(page.url()).pathname.split("/").pop();
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.tagName), { message: "focus" })
    .toMatch(/INPUT|SELECT|TEXTAREA/);
  const focused = page.locator(":focus");
  const described = await focused.evaluate((node) => {
    const holder = node.closest("[aria-describedby]");
    return [node.getAttribute("aria-describedby"), holder?.getAttribute("aria-describedby")]
      .join(" ")
      .split(" ")
      .filter((id) => id.includes("error"));
  });
  const id = errorId ?? described[0];
  expect(id, "the focused field names its error").toBeTruthy();
  const error = page.locator(`[id="${id}"]`);
  await expect(error).toBeVisible();
  const top = (await bar(page).boundingBox())!.y;
  for (const [name, target] of [
    ["field", focused],
    ["error", error],
  ] as const) {
    const box = (await target.boundingBox())!;
    expect.soft(box.y, `${step} ${name} top`).toBeGreaterThanOrEqual(0);
    expect.soft(box.y + box.height, `${step} ${name} bottom`).toBeLessThanOrEqual(top);
  }
}

/** The step opened at its top; then it is left scrolled, so the next one must reset it. */
async function atTop(page: Page, path: string, n: number) {
  await onStep(page, path, n);
  await expect(next(page)).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
}
const scrollDown = (page: Page) =>
  page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));

test("APP-03: every step opens at its top and shows its errors above the bar", async ({ page }) => {
  await orderApi(page);
  await signedIn(page);
  await open(page);

  await atTop(page, "expediteur", 1);
  await next(page).click();
  await aboveBar(page);
  await scrollDown(page);
  await sender(page);

  await atTop(page, "destinataire", 2);
  await next(page).click();
  await aboveBar(page);
  await scrollDown(page);
  await recipient(page);

  await atTop(page, "colis", 3);
  await next(page).click();
  await aboveBar(page);
  await scrollDown(page);
  await parcel(page);

  await atTop(page, "service", 4);
  await expect(main(page).locator("#service-standard")).toBeEnabled();
  await next(page).click();
  await aboveBar(page, "service-error");
  await scrollDown(page);
  await service(page);

  await atTop(page, "verification", 5);
  await expect(next(page)).toHaveText(submitLabel(12_750));
  await next(page).click();
  await aboveBar(page, "payment-error");
});

test("APP-03 R607: the freight box and its error come above the bar", async ({ page }) => {
  await orderApi(page);
  await signedIn(page);
  await toReview(page);
  await main(page).getByRole("radio", { name: t.order.review.payments.cashDelivery.title }).check();
  await bar(page).getByRole("checkbox").check();
  // The box starts just under the bar's top edge, where the browser alone would leave it.
  await page.evaluate(() => {
    const top = document.querySelector("[data-app-bar]")!;
    const box = document.querySelector("#order-freight")!;
    window.scrollBy(0, box.getBoundingClientRect().top - top.getBoundingClientRect().top - 30);
  });
  await next(page).click();
  await expect(page.locator("#order-freight")).toBeFocused();
  await aboveBar(page);
});

test("APP-03 R204: a slot that starts during the review leads back to step 4", async ({ page }) => {
  await orderApi(page);
  await signedIn(page);
  // Five minutes before the first slot: the price still holds when the slot starts.
  await page.clock.setSystemTime(BEFORE_SLOT);
  await toReview(page);
  await payAndAccept(page);
  await page.clock.setSystemTime(BEFORE_SLOT.getTime() + 6 * 60_000);
  await next(page).click();
  const alert = bar(page).getByRole("alert");
  await expect(alert).toContainText(t.order.review.errors.slotPast);
  await alert.getByRole("button").click();
  await onStep(page, "service", 4);
  await expect(main(page).locator('select[name="pickup-slot"] option:checked')).toContainText(
    "14 h 00",
  );
  await next(page).click();
  await onStep(page, "verification", 5);
});

test("APP-03 R204: a slot refused by the server while still to come is kept on step 4", async ({
  page,
}) => {
  const api = await orderApi(page);
  api.answers["POST /v1/orders"] = () => ({
    status: 422,
    body: {
      error: {
        code: "RULE_REFUSED",
        message: "refused",
        trace_id: "e2e",
        fields: [{ name: "service.slot", reason: "slotInvalid" }],
      },
    },
  });
  await signedIn(page);
  await toService(page);
  const slot = main(page).locator('select[name="pickup-slot"]');
  await slot.selectOption({ index: 2 });
  const chosen = await slot.inputValue();
  await service(page);
  await onStep(page, "verification", 5);
  await payAndAccept(page);
  await next(page).click();
  await bar(page).getByRole("alert").getByRole("button").click();
  await onStep(page, "service", 4);
  await expect(slot).toHaveValue(chosen);
});

/** Lets the page finish what a late answer starts (a navigation, a write). */
const settle = (page: Page) =>
  page.evaluate(async () => {
    for (let i = 0; i < 10; i += 1) await new Promise((done) => requestAnimationFrame(done));
  });

/** Signs out from the account tab while a request is held. */
async function leave(page: Page) {
  // Not a reload: it would cut the held request.
  await page.evaluate(() => {
    window.history.pushState({}, "", "/fr/compte");
    window.dispatchEvent(new PopStateEvent("popstate", { state: {} }));
  });
  await page.getByRole("button", { name: t.clientApp.account.signOut }).click();
  await expect(page.getByRole("link", { name: t.auth.signIn.submit })).toBeVisible();
}

test("APP-03 GH-143 R202: signed out while the order leaves, it is made once and found at the next sign-in", async ({
  page,
}) => {
  const api = await orderApi(page);
  const create = api.answers["POST /v1/orders"]!;
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  api.answers["POST /v1/orders"] = async (call) => {
    const answer = await create(call); // the server has made the order
    await held;
    return answer;
  };
  await validated(page);
  await expect.poll(() => api.sent("POST /v1/orders").length).toBe(1);
  await leave(page);
  const answered = page.waitForResponse("**/v1/orders");
  release();
  await answered;
  await settle(page);
  await expect(page).toHaveURL(/\/fr\/compte$/);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(RECIPIENT);

  await page.getByRole("link", { name: t.auth.signIn.submit }).click();
  await askCode(page);
  await typeCode(page, "123456");
  await expect(page).not.toHaveURL(/connexion/);
  await tab(page, "fr", "home").click();
  await expect(main(page).getByText(ORDER_NUMBER)).toBeVisible();
  expect(api.sent("POST /v1/orders")).toHaveLength(1);
});

test("APP-03 GH-143: signed out during the account check, nothing is sent and the screen stays", async ({
  page,
}) => {
  const api = await orderApi(page);
  await signedIn(page);
  await toReview(page);
  await payAndAccept(page);
  const check = api.answers["GET /v1/me"]!;
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  let asked = 0;
  api.answers["GET /v1/me"] = async (call) => {
    asked += 1;
    await held;
    return check(call);
  };
  await next(page).click();
  await expect.poll(() => asked).toBeGreaterThan(0);
  await leave(page);
  const answered = page.waitForResponse("**/v1/me");
  release();
  await answered;
  await settle(page);
  await expect(page).toHaveURL(/\/fr\/compte$/);
  await expect(page.getByRole("link", { name: t.auth.signIn.submit })).toBeVisible();
  expect(api.sent("POST /v1/orders")).toHaveLength(0);
});

// The mock build (the DEV APK): no API call at all.
test("APP-02 mock: a whole order to the confirmation", async ({ page }, info) => {
  const { mockURL } = info.config.metadata as { mockURL: string };
  await page.route("**/v1/**", (route) => {
    throw new Error(`the mock build called ${route.request().url()}`);
  });
  await page.clock.install({ time: MORNING });
  await page.goto(`${mockURL}/fr/connexion`);
  await askCode(page, "fr", "50 000 000");
  await typeCode(page, "482615");
  await expect(h1(page)).toHaveText(t.clientApp.home.greeting);
  await page.goto(`${mockURL}/fr/commander`);

  const pick = async (label: string, address: string) => {
    await main(page).getByRole("textbox", { name: label, exact: true }).fill(address.slice(0, 6));
    await main(page).getByRole("button", { name: address }).click();
    await expect(main(page).getByText(t.order.address.inZone)).toBeVisible();
  };
  await onStep(page, "expediteur", 1);
  await pick(t.order.sender.address, PICKUP);
  await openContact(page);
  await field(page, "name").fill("Amel B.");
  await field(page, "phone").fill("50 000 000");
  await next(page).click();
  await onStep(page, "destinataire", 2);
  await pick(t.order.recipient.address, "Rue Ibn Khaldoun");
  await field(page, "name").fill(RECIPIENT);
  await field(page, "phone").fill("22 000 000");
  await next(page).click();
  await parcel(page);
  await service(page);
  await onStep(page, "verification", 5);
  await payAndAccept(page);
  await next(page).click();
  await expect(page).toHaveURL(/\/fr\/commander\/confirmation\?n=FG-/);
  await expect(h1(page)).toHaveText(t.clientApp.order.done);
  await expect(page.getByRole("link", { name: fill(t.notFound.home, {}) })).toBeVisible();
});
