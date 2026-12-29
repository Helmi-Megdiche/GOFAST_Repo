import { expect, test, type Page } from "@playwright/test";
import { fill, h1, text } from "./helpers";
import {
  addressBox,
  back,
  bar,
  CENTRE,
  delegation,
  DROPOFF,
  field,
  main,
  money,
  next,
  office,
  onStep,
  open,
  ORDER_NUMBER,
  orderApi,
  orderOf,
  parcel,
  payAndAccept,
  PICKUP,
  recipient,
  RECIPIENT,
  RECIPIENT_PHONE,
  saved,
  sender,
  signedIn,
  submitLabel,
  tiles,
  toReview,
  toService,
  ZONES,
  openContact,
} from "./order-api";

const t = text("fr");
const home = (page: Page) => page.getByRole("link", { name: t.notFound.home, exact: true });
const priceRow = (page: Page, label: string, millimes: number) =>
  expect(bar(page).locator("p").filter({ hasText: label })).toContainText(money(millimes));

test("APP-02 APP-03: a whole order in five screens, the price on each, then the order's screen or home", async ({
  page,
}) => {
  const api = await orderApi(page);
  await signedIn(page);
  await open(page);
  // The catalog's lowest "from" price until a quote exists.
  await priceRow(page, t.order.price.fromLabel, 11_800);
  await sender(page);
  await onStep(page, "destinataire", 2);
  await priceRow(page, t.order.price.fromLabel, 11_800);
  await recipient(page);
  await onStep(page, "colis", 3);
  await priceRow(page, t.order.price.fromLabel, 11_800);
  await parcel(page);
  await onStep(page, "service", 4);
  await expect(main(page).getByText(money(17_250))).toBeVisible();
  await main(page).locator("#service-standard").check();
  await priceRow(page, t.order.price.totalPlain, 12_750);
  await next(page).click();
  await onStep(page, "verification", 5);
  await expect(main(page).getByRole("region", { name: t.order.price.detail })).toContainText(
    money(12_750),
  );
  await payAndAccept(page);
  await expect(next(page)).toHaveText(submitLabel(12_750));
  await next(page).click();

  await expect(page).toHaveURL(new RegExp(`/fr/commander/confirmation\\?n=${ORDER_NUMBER}$`));
  await expect(h1(page)).toHaveText(t.clientApp.order.done);
  await expect(main(page)).toContainText(ORDER_NUMBER);
  await expect(home(page)).toBeVisible();
  // APP-05: the order's own screen, and home.
  await expect(main(page).getByRole("link")).toHaveText([
    t.order.confirmation.track,
    t.notFound.home,
  ]);
  await expect(main(page).getByRole("link", { name: t.order.confirmation.track })).toHaveAttribute(
    "href",
    `/fr/compte/commandes/${ORDER_NUMBER}`,
  );

  const posts = api.sent("POST /v1/orders");
  expect(posts).toHaveLength(1);
  expect(posts[0]!.authorization).toBe("Bearer tok-secret-1");
  expect(posts[0]!.cookie).toBeUndefined();
  expect(posts[0]!.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  expect(posts[0]!.body).toMatchObject({
    accepted_total_millimes: 12_750,
    payment_mode: "cashPickup",
    service: { code: "standard" },
    sender: {
      name: "Amel B.",
      phone: "+21650000000",
      address: { text: PICKUP, zone_id: ZONES.tunis },
      slot: { start_at: expect.any(String), end_at: expect.any(String) },
    },
    recipient: {
      name: RECIPIENT,
      phone: RECIPIENT_PHONE,
      address: { text: "Rue Ibn Khaldoun", zone_id: ZONES.marsa },
    },
  });

  // The arrow and Android Back share one step (lib/back.ts): home, never the emptied review.
  await back(page).click();
  await expect(page).toHaveURL(/\/fr$/);
});

test("APP-02: the confirmation's button goes home", async ({ page }) => {
  await orderApi(page);
  await signedIn(page);
  await toReview(page);
  await payAndAccept(page);
  await next(page).click();
  await home(page).click();
  await expect(page).toHaveURL(/\/fr$/);
});

const from = (label: string, address: string) => fill(t.clientApp.home.from, { label, address });
const homeContinue = (page: Page) =>
  page.getByRole("button", { name: t.cmd.continue, exact: true });

test("APP-02 AC05: a pinned saved address starts at step 2, the sender filled", async ({
  page,
}) => {
  const api = await orderApi(page);
  api.book.addresses.push(office({ pin: CENTRE }));
  await signedIn(page);
  await page.goto("/fr");
  await expect(main(page).getByText(from("Bureau", "12 rue de Rome"))).toBeVisible();
  await page.getByRole("combobox", { name: t.order.recipient.address }).fill("5 rue de Marseille");
  await homeContinue(page).click();
  await onStep(page, "destinataire", 2);
  await expect(addressBox(page, "recipient")).toHaveValue("5 rue de Marseille");
  expect((await stored(page)).sender).toMatchObject({
    name: "Amel B.",
    phone: expect.stringMatching(/50 ?000 ?000$/),
    address: { text: "12 rue de Rome", landmark: "Porte bleue", confirmed: true },
    slot: { startUtc: expect.any(String) },
  });
  // Step 1 was never opened: one step back is home.
  await back(page).click();
  await expect(page).toHaveURL(/\/fr$/);
});

test("APP-02 AC05: another address typed on home keeps nothing of the recipient before", async ({
  page,
}) => {
  await orderApi(page);
  await signedIn(page);
  await open(page);
  await sender(page);
  await recipient(page);
  await onStep(page, "colis", 3);
  await page.goto("/fr");
  await page.getByRole("combobox", { name: t.order.recipient.address }).fill("99 avenue Autre");
  await homeContinue(page).click();
  await page.waitForURL(/\/commander\/\w+$/);
  const draft = await page.evaluate(() => JSON.stringify(Object.values(localStorage)));
  expect(draft).toContain("99 avenue Autre");
  expect(draft).not.toContain(RECIPIENT);
  expect(draft).not.toContain(RECIPIENT_PHONE);
});

test("APP-02 R201: the same street name picked in another town replaces the recipient", async ({
  page,
}) => {
  const api = await orderApi(page);
  api.answers["POST /v1/address-searches"] = () => ({
    status: 200,
    body: {
      available: true,
      suggestions: [
        {
          name: DROPOFF,
          area: "Bab Bhar, Tunis",
          text: DROPOFF,
          pin: CENTRE,
          zone_id: ZONES.tunis,
        },
      ],
    },
  });
  await signedIn(page);
  await open(page);
  await sender(page);
  await recipient(page); // DROPOFF, at La Marsa
  await onStep(page, "colis", 3);
  await page.goto("/fr");
  await page.getByRole("combobox", { name: t.order.recipient.address }).fill("Rue Ibn K");
  await page.getByRole("option", { name: /Bab Bhar/ }).click();
  await homeContinue(page).click();
  await onStep(page, "destinataire", 2);
  await expect(addressBox(page, "recipient")).toHaveValue(DROPOFF);
  await expect(delegation(page)).toHaveValue(ZONES.tunis);
  await expect(field(page, "name")).toHaveValue("");
});

test("APP-02 AC05: the departure line opens step 1 with the sender filled", async ({ page }) => {
  const api = await orderApi(page);
  api.book.addresses.push(office({ pin: CENTRE }));
  await signedIn(page);
  await page.goto("/fr");
  await page.getByRole("button", { name: from("Bureau", "12 rue de Rome") }).click();
  await onStep(page, "expediteur", 1);
  await expect(addressBox(page, "sender")).toHaveValue("12 rue de Rome");
  await openContact(page);
  await expect(field(page, "name")).toHaveValue("Amel B.");
});

test("APP-02 R201: a saved address with no pin starts at step 1", async ({ page }) => {
  const api = await orderApi(page);
  api.book.addresses.push(office());
  await signedIn(page);
  await page.goto("/fr");
  await expect(main(page).getByText(from("Bureau", "12 rue de Rome"))).toBeVisible();
  await homeContinue(page).click();
  await onStep(page, "expediteur", 1);
  await expect(addressBox(page, "sender")).toHaveValue("12 rue de Rome");
});

/** The third has the most orders, then the first; the second has none. */
function withRecipients(api: Awaited<ReturnType<typeof orderApi>>) {
  api.book.recipients.push(saved(1), saved(2), saved(3));
  api.orders.push(
    orderOf("Personne 3", 1, { status: "delivered" }),
    orderOf("Personne 3", 2, { status: "delivered" }),
    orderOf("Personne 1", 3, { status: "delivered" }),
  );
}
const tiles3 = (page: Page) =>
  page.getByRole("region", { name: t.clientApp.home.frequent }).getByRole("button");
const stored = (page: Page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem("fg.order.draft.v1") ?? "null"));

test("APP-02 AC05: frequent recipients by orders, a tap fills the recipient", async ({ page }) => {
  const api = await orderApi(page);
  withRecipients(api);
  api.book.addresses.push(office({ pin: CENTRE }));
  await signedIn(page);
  await page.goto("/fr");
  await expect(tiles3(page)).toHaveText([/Personne 3/, /Personne 1/, /Nouveau/]);
  await tiles3(page).first().click();
  await onStep(page, "destinataire", 2);
  await expect(field(page, "name")).toHaveValue("Personne 3");
  await expect(addressBox(page, "recipient")).toHaveValue("3 rue de Test");

  // "Nouveau" empties what the tile filled.
  await page.goto("/fr");
  await tiles3(page).last().click();
  await onStep(page, "destinataire", 2);
  await expect(field(page, "name")).toHaveValue("");
  await expect(addressBox(page, "recipient")).toHaveValue("");
});

test("APP-02 R202: a double tap on a frequent recipient makes one draft", async ({ page }) => {
  const api = await orderApi(page);
  withRecipients(api);
  await signedIn(page);
  await page.goto("/fr");
  await tiles3(page).first().dblclick();
  await onStep(page, "expediteur", 1);
  expect((await stored(page)).recipient.name).toBe("Personne 3");
  // One history entry for the order: one Back returns home.
  await page.goBack();
  await expect(page).toHaveURL(/\/fr$/);
});

test("APP-02 AC05: the three newest orders in progress, with the time only when known", async ({
  page,
}) => {
  const api = await orderApi(page);
  api.orders.push(
    orderOf("A", 1, { status: "received" }),
    orderOf("B", 2, { status: "confirmed" }),
    orderOf("C", 3, { status: "assigned" }),
    orderOf("D", 4, { status: "in_transit", eta_at: "2026-11-04T13:20:00Z" }),
    orderOf("E", 5, { status: "delivered" }),
  );
  await signedIn(page);
  await page.goto("/fr");
  const cards = main(page).locator("a[data-inverse].rounded-xl");
  await expect(cards).toHaveText([/FG-5A1C-0704/, /FG-5A1C-0703/, /FG-5A1C-0702/]);
  await expect(cards.first()).toContainText("14 h 20");
  await expect(cards.nth(1)).not.toContainText(/\d{1,2} h \d{2}/);
});

/** The browser's Contact Picker, answered by `window.__contact`. */
async function stubContacts(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "contacts", {
      configurable: true,
      value: {
        select: async () => {
          const mode = (window as { __contact?: string }).__contact;
          if (mode === "fail") throw new Error("no contacts app");
          return mode === "cancel" ? [] : [{ name: ["Salma K."], tel: ["29 000 000"] }];
        },
      },
    });
  });
}
const contact = (page: Page, mode: "pick" | "cancel" | "fail") =>
  page.evaluate((value) => void ((window as { __contact?: string }).__contact = value), mode);

test("APP-03: a contact fills the recipient; cancel changes nothing; a failure says so", async ({
  page,
}) => {
  await orderApi(page);
  await stubContacts(page);
  await signedIn(page);
  await open(page);
  await sender(page);
  await onStep(page, "destinataire", 2);
  const pick = main(page).getByRole("button", { name: t.order.recipient.contacts });
  await contact(page, "cancel");
  await field(page, "name").fill("Nom tapé");
  await pick.click();
  await expect(field(page, "name")).toHaveValue("Nom tapé");
  await expect(field(page, "phone")).toHaveValue("");
  await expect(main(page).getByText(t.order.recipient.contactsFailed)).toHaveCount(0);

  await contact(page, "fail");
  await pick.click();
  await expect(
    main(page).getByRole("alert").filter({ hasText: t.order.recipient.contactsFailed }),
  ).toBeVisible();
  await expect(field(page, "name")).toHaveValue("Nom tapé");

  await contact(page, "pick");
  await pick.click();
  await expect(field(page, "name")).toHaveValue("Salma K.");
  await expect(field(page, "phone")).toHaveValue("+21629000000");
  await expect(main(page).getByText(t.order.recipient.contactsFailed)).toHaveCount(0);
});

test("APP-03 R207: another collection slot asks a new quote and shows its price", async ({
  page,
}) => {
  const api = await orderApi(page);
  const plain = api.answers["POST /v1/quotes"]!;
  const night = 2_500;
  let late = "";
  api.answers["POST /v1/quotes"] = async (call) => {
    const answer = await plain(call);
    if (answer === "lost" || (call.body as { pickup_start_at?: string }).pickup_start_at !== late)
      return answer;
    const quote = answer.body as {
      total_millimes: number;
      surcharges: unknown[];
      lines: { kind: string; millimes: number | null; unit_millimes: number | null }[];
    };
    quote.total_millimes += night;
    quote.surcharges = [{ code: "night", millimes: night, ceiling_millimes: 5_000 }];
    for (const line of quote.lines)
      if (line.kind === "surcharge") line.millimes = line.unit_millimes = night;
    return answer;
  };
  await signedIn(page);
  await toService(page);
  const slot = field(page, "pickup-slot");
  const before = await slot.inputValue();
  const last = (await slot.locator("option").last().getAttribute("value"))!;
  expect(last).not.toBe(before);
  await main(page).locator("#service-standard").check();
  await priceRow(page, t.order.price.totalPlain, 12_750);
  const asked = api.sent("POST /v1/quotes").length;
  const first = (api.sent("POST /v1/quotes")[0]!.body as { pickup_start_at: string })
    .pickup_start_at;
  // Any start but the first slot's is the late one.
  api.answers["POST /v1/quotes"] = ((wrapped) => (call) => {
    const start = (call.body as { pickup_start_at: string }).pickup_start_at;
    if (start !== first) late = start;
    return wrapped(call);
  })(api.answers["POST /v1/quotes"]!);

  await slot.selectOption(last);
  await expect.poll(() => api.sent("POST /v1/quotes").length).toBeGreaterThan(asked);
  await priceRow(page, t.order.price.totalPlain, 12_750 + night);
  await expect(main(page).locator("#service-standard")).toBeChecked();
  await next(page).click();
  await onStep(page, "verification", 5);
  await payAndAccept(page);
  await next(page).click();
  await expect(page).toHaveURL(/confirmation/);
  const body = api.sent("POST /v1/orders")[0]!.body as {
    accepted_total_millimes: number;
    sender: { slot: { start_at: string } };
  };
  expect(body.accepted_total_millimes).toBe(12_750 + night);
  expect(body.sender.slot.start_at).toBe(late);
});

test("APP-03 R201: the street map reads its tiles from the API origin, and a pin sets the délégation", async ({
  page,
  baseURL,
}) => {
  const api = await orderApi(page);
  api.book.addresses.push(office({ pin: CENTRE }));
  await tiles(page);
  const asked: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith(".pmtiles")) asked.push(request.url());
  });
  await signedIn(page);
  await page.goto("/fr");
  await page.getByRole("button", { name: from("Bureau", "12 rue de Rome") }).click();
  await onStep(page, "expediteur", 1);
  const map = main(page).getByTestId("street-map");
  await expect(map).toHaveAttribute("data-ready", "");
  await expect(main(page).getByTestId("map-pin")).toBeVisible();
  await expect(delegation(page)).toHaveValue(ZONES.tunis);
  await map.scrollIntoViewIfNeeded();
  const box = (await map.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2 + 100, box.y + box.height / 2);
  await expect(delegation(page)).toHaveValue(ZONES.marsa);
  expect(new Set(asked)).toEqual(new Set([`${baseURL}/tiles/tunisia.pmtiles`]));
  expect(api.sent("POST /v1/zone-checks").at(-1)!.body).toHaveProperty("pin");
});
