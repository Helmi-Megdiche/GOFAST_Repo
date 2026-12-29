import type { Page, Route } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { expect, offContract, test } from "./contract";
import { openContact } from "./flow";
import {
  catalog,
  funnelReply,
  meFor,
  ORDER_ID,
  ORDER_NUMBER,
  orderFor,
  quoteFor,
  ZONES,
} from "./funnel-api";
import { apiError, CLOSED_CHAT, uuid } from "./contract-fixtures";
import { axe, MORNING, noOverflow } from "./helpers";

/**
 * CMD-11 "Order again" on the API adapter: a past order starts a new one, priced today. Every /v1 call
 * is answered here with page.route. Fake names and phones only.
 */

type Order = components["schemas"]["Order"];
type OrderCopy = components["schemas"]["OrderCopy"];
type OrderCreate = components["schemas"]["OrderCreate"];
type QuoteRequest = components["schemas"]["QuoteRequest"];

/** Never today's total (12,750): the old price must not be shown for the new order. */
const OLD_TOTAL = 9_999;
const DRAFT_KEY = "fg.order.draft.v1";

const copy = (cod = 0): OrderCopy => ({
  sender: {
    name: "Yasmine K.",
    phone: "+21620000000",
    address: {
      text: "Avenue Habib Bourguiba",
      landmark: "Porte bleue",
      pin: null,
      zone_id: ZONES.tunis,
    },
  },
  recipient: {
    name: "Amel B.",
    phone: "+21650000000",
    address: { text: "Rue Ibn Khaldoun", landmark: "", pin: null, zone_id: ZONES.marsa },
    instructions: "Sonner deux fois",
    sms_locale: "ar",
  },
  parcel: {
    type: "small",
    parcels: [{ weight_g: 2500 }],
    content: "Livres",
    declared_value_millimes: 48_500,
    fragile: true,
    packaging: false,
    cod_millimes: [cod],
  },
  service: "standard",
});

const pastOrder = (status: Order["status"]): Order =>
  orderFor(
    {
      quote_id: uuid(1),
      accepted_total_millimes: OLD_TOTAL,
      payment_mode: "cashPickup",
      freight_payer_accepted: false,
      terms_accepted: true,
      sender: {
        name: "Yasmine K.",
        phone: "+21620000000",
        address: { text: "Avenue Habib Bourguiba", landmark: "", zone_id: ZONES.tunis },
        slot: { start_at: "2026-11-02T08:00:00Z", end_at: "2026-11-02T10:00:00Z" },
      },
      recipient: {
        name: "Amel B.",
        phone: "+21650000000",
        address: { text: "Rue Ibn Khaldoun", landmark: "", zone_id: ZONES.marsa },
        instructions: "",
        sms_locale: "fr",
      },
      parcel: { type: "small", parcels: [{ weight_g: 2500 }], content: "Livres" },
      service: { code: "standard", slot: null },
    } as OrderCreate,
    { status, cancel_option: { option: "none", fee_millimes: null } },
  );

type Reply = { status: number; body?: unknown };

async function fakeApi(
  page: Page,
  { kind = "customer" as "customer" | "merchant", status = "delivered" as Order["status"] } = {},
) {
  const state = {
    calls: [] as { key: string; body: unknown; idempotencyKey: string | null }[],
    unexpected: [] as string[],
    next: new Map<string, Reply[]>(),
    copy: copy(),
  };
  await page.addInitScript(
    ([id, sessionKind]) => {
      localStorage.setItem(
        "fg.mock.session",
        JSON.stringify({
          accountId: id,
          userId: id,
          role: sessionKind === "merchant" ? "admin" : null,
          kind: sessionKind,
          contract: sessionKind === "merchant" ? "validated" : null,
          phoneVerified: true,
          maskedPhone: "+216 ** *** 000",
        }),
      );
    },
    [meFor().account_id, kind] as const,
  );
  const order = pastOrder(status);
  if (status === "delivered")
    order.parcels = order.parcels.map((parcel) => ({ ...parcel, status: "handed_over" }));
  const base = `/v1/orders/${ORDER_ID}`;
  const me =
    kind === "merchant"
      ? meFor({ kind: "merchant", role: "admin", contract: "validated" })
      : meFor();
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const key = `${request.method()} ${new URL(request.url()).pathname}`;
    const body: unknown = request.postData() ? JSON.parse(request.postData()!) : null;
    state.calls.push({ key, body, idempotencyKey: request.headers()["idempotency-key"] ?? null });
    const replies: Record<string, () => Reply> = {
      "GET /v1/me": () => ({ status: 200, body: me }),
      "GET /v1/me/addresses": () => ({ status: 200, body: [] }),
      "GET /v1/me/recipients": () => ({ status: 200, body: [] }),
      "GET /v1/orders": () => ({ status: 200, body: { items: [order], next_cursor: null } }),
      [`GET ${base}`]: () => ({ status: 200, body: { ...order, events: [] } }),
      [`GET ${base}/copy`]: () => ({ status: 200, body: state.copy }),
      [`GET ${base}/cash-receipts`]: () => ({ status: 200, body: { items: [] } }),
      [`GET ${base}/proofs`]: () => ({ status: 200, body: { items: [] } }),
      [`GET ${base}/chat`]: () => ({ status: 200, body: CLOSED_CHAT }),
      [`GET ${base}/rating`]: () => ({
        status: 200,
        body: {
          state: "closed",
          open_until: null,
          driver_first_name: null,
          rated_by: null,
          rating: null,
        },
      }),
      [`GET /v1/tracking/${ORDER_NUMBER}`]: () => ({
        status: 200,
        body: {
          status,
          eta_at: null,
          history: [{ status, at: "2026-11-02T09:00:00Z" }],
          from_city: "Tunis",
          to_city: "La Marsa",
          parcel_count: 1,
          parcel_outcomes: ["to_collect"],
        },
      }),
      "POST /v1/quotes": () => ({ status: 201, body: quoteFor(body as QuoteRequest) }),
      "POST /v1/orders": () => ({ status: 201, body: orderFor(body as OrderCreate) }),
    };
    const reply = state.next.get(key)?.shift() ?? replies[key]?.() ?? funnelReply(key, body);
    if (!reply) state.unexpected.push(key);
    await route.fulfill({
      status: reply?.status ?? 501,
      contentType: "application/json",
      body: reply?.body === undefined ? undefined : JSON.stringify(reply.body),
      headers: reply ? undefined : offContract("501 fallback, caught by state.unexpected"),
    });
  });
  const calls = (key: string) => state.calls.filter((call) => call.key === key);
  return { state, calls };
}

const main = (page: Page) => page.locator("main");
const again = (page: Page, name = "Commander à nouveau") =>
  main(page).getByRole("button", { name, exact: true });
const dialog = (page: Page) => page.getByRole("dialog");
const readDraft = (page: Page) =>
  page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "null"), DRAFT_KEY);
const detailPath = (locale: string, space = "compte") =>
  `/${locale}/${space}/commandes/${ORDER_NUMBER}`;
const next = (page: Page, name: string) => page.getByRole("button", { name }).click();

/** A draft the customer had started. */
async function startedDraft(page: Page) {
  await page.goto("/fr/commander/expediteur");
  await openContact(page);
  await page.getByRole("textbox", { name: "Votre nom", exact: true }).fill("Salma K.");
  await expect.poll(async () => (await readDraft(page))?.sender.name).toBe("Salma K.");
  return readDraft(page);
}

test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: MORNING });
});

test("CMD-11 R205 R206: from a delivered order to W15 at today's price, then a new order", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await page.goto(detailPath("fr"));
  await expect(main(page).getByText("9,999 TND").first()).toBeVisible();
  await again(page).click();

  await expect(page).toHaveURL(/\/commander\/expediteur$/);
  await expect(page.getByRole("status").filter({ hasText: /desservie/ })).toBeVisible();
  await openContact(page);
  await expect(page.getByRole("textbox", { name: "Votre nom", exact: true })).toHaveValue(
    "Yasmine K.",
  );
  const seeded = await readDraft(page);
  expect(seeded).toMatchObject({ quote: null, payment: null, termsAccepted: false });
  await page.getByLabel("Créneau de collecte").selectOption({ index: 1 });
  await next(page, "Continuer");
  await expect(page).toHaveURL(/\/commander\/destinataire$/);
  await next(page, "Continuer");
  await expect(page).toHaveURL(/\/commander\/colis$/);
  await expect(page.getByRole("textbox", { name: "Poids estimé (kg)", exact: true })).toHaveValue(
    "2,5",
  );
  await next(page, "Continuer");
  await expect(page).toHaveURL(/\/commander\/service$/);
  await expect(page.getByRole("radio", { name: /Standard/ })).toBeChecked();
  await next(page, "Vérifier ma commande");
  await expect(page).toHaveURL(/\/commander\/verification$/);
  await expect(main(page).getByText("12,750 TND").first()).toBeVisible();
  await expect(main(page).getByText("9,999 TND")).toHaveCount(0);

  await page.getByRole("radio", { name: /Espèces à l'enlèvement/ }).click();
  await page.getByRole("checkbox", { name: /CGV/ }).check();
  await next(page, "Valider la commande");
  await expect(page).toHaveURL(/\/commander\/confirmation/);

  const [sent] = api.calls("POST /v1/orders");
  const quoted = api.calls("POST /v1/quotes").at(-1)!.body;
  expect(quoted).toMatchObject({ parcels: [{ weight_g: 2500 }], declared_value_millimes: 48_500 });
  expect(sent!.idempotencyKey).toBe(seeded.idempotencyKey);
  expect(sent!.body).toMatchObject({
    accepted_total_millimes: 12_750,
    sender: {
      name: "Yasmine K.",
      phone: "+21620000000",
      address: { text: "Avenue Habib Bourguiba", landmark: "Porte bleue", zone_id: ZONES.tunis },
    },
    recipient: {
      name: "Amel B.",
      phone: "+21650000000",
      address: { text: "Rue Ibn Khaldoun", zone_id: ZONES.marsa },
      instructions: "Sonner deux fois",
      sms_locale: "ar",
    },
    parcel: { type: "small", parcels: [{ weight_g: 2500 }], content: "Livres" },
    service: { code: "standard" },
  });
  expect((sent!.body as OrderCreate).quote_id).not.toBe(uuid(1));
  expect(api.state.unexpected).toEqual([]);
});

test("CMD-11: a started draft is replaced only after a yes", async ({ page }) => {
  const api = await fakeApi(page);
  const before = await startedDraft(page);
  await page.goto(detailPath("fr"));
  await again(page).click();
  await expect(dialog(page)).toContainText("La commande que vous avez commencée sera remplacée.");
  await expect(dialog(page)).not.toContainText("contre-remboursement");
  expect(await axe(page), "axe violations").toEqual([]);
  await dialog(page).getByRole("button", { name: "Annuler" }).click();
  await expect(dialog(page)).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`${ORDER_NUMBER}$`));
  expect(await readDraft(page)).toEqual(before);

  await again(page).click();
  await dialog(page).getByRole("button", { name: "Continuer" }).click();
  await expect(page).toHaveURL(/\/commander\/expediteur$/);
  const seeded = await readDraft(page);
  expect(seeded.sender.name).toBe("Yasmine K.");
  expect(seeded.idempotencyKey).not.toBe(before.idempotencyKey);
  expect(api.state.unexpected).toEqual([]);
});

test("CMD-11 R202: an order waiting for its answer is shown, not replaced", async ({ page }) => {
  const api = await fakeApi(page);
  await startedDraft(page);
  await page.evaluate((key) => {
    const draft = JSON.parse(localStorage.getItem(key)!);
    draft.submitAttemptedAt = Date.now();
    draft.pendingSubmit = { fingerprint: "fp", owner: null };
    localStorage.setItem(key, JSON.stringify(draft));
  }, DRAFT_KEY);
  await page.goto(detailPath("fr"));
  await again(page).click();
  await expect(page).toHaveURL(/\/commander\/verification$/);
  expect((await readDraft(page)).sender.name).toBe("Salma K.");
  expect(api.calls(`GET /v1/orders/${ORDER_ID}/copy`)).toHaveLength(0);
});

test("CMD-11: the merchant space says the cash on delivery is not carried over", async ({
  page,
}) => {
  const api = await fakeApi(page, { kind: "merchant" });
  api.state.copy = copy(35_000);
  await page.goto(detailPath("fr", "pro"));
  await again(page).click();
  await expect(dialog(page)).toContainText("Le contre-remboursement n'est pas repris");
  await dialog(page).getByRole("button", { name: "Continuer" }).click();
  await expect(page).toHaveURL(/\/commander\/expediteur$/);
  expect(JSON.stringify(await readDraft(page))).not.toContain("35000");
});

test("CMD-11: a failed or unknown copy says so, and the button retries", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.next.set(`GET /v1/orders/${ORDER_ID}/copy`, [
    { status: 500, body: apiError(500, []) },
    { status: 404, body: apiError(404, []) },
  ]);
  await page.goto(detailPath("fr"));
  const alert = main(page).getByRole("alert");
  for (let attempt = 0; attempt < 2; attempt++) {
    await again(page).click();
    await expect(alert).toContainText("Impossible de reprendre cette commande.");
    await expect(again(page)).toBeEnabled();
  }
  expect(await readDraft(page)).toBeNull();
  await again(page).click();
  await expect(page).toHaveURL(/\/commander\/expediteur$/);
  expect(api.calls(`GET /v1/orders/${ORDER_ID}/copy`)).toHaveLength(3);
});

test("CMD-11 W14: an offer that is gone is not available, and another is chosen", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.copy = { ...copy(), service: "express" };
  const offers = catalog().offers.filter((offer) => offer.code !== "express");
  api.state.next.set("GET /v1/services", [{ status: 200, body: catalog({ offers }) }]);
  await page.goto(detailPath("fr"));
  await again(page).click();
  await page.getByLabel("Créneau de collecte").selectOption({ index: 1 });
  await next(page, "Continuer");
  await expect(page).toHaveURL(/\/commander\/destinataire$/);
  await next(page, "Continuer");
  await expect(page).toHaveURL(/\/commander\/colis$/);
  await next(page, "Continuer");
  await expect(page).toHaveURL(/\/commander\/service$/);
  const express = page.getByRole("radio", { name: /Express/ });
  await expect(express).toBeDisabled();
  await expect(express).not.toBeChecked();
  await expect(main(page).getByText("Pas encore disponible.").first()).toBeVisible();
  await page.getByRole("radio", { name: /Standard/ }).click();
  await next(page, "Vérifier ma commande");
  await expect(page).toHaveURL(/\/commander\/verification$/);
});

test("CMD-11 R201: an address that left the served zone goes to W17", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.copy.recipient.address.zone_id = ZONES.outside;
  await page.goto(detailPath("fr"));
  await again(page).click();
  await expect(page).toHaveURL(/\/commander\/hors-zone$/);
});

test("CMD-11: a running order has no button", async ({ page }) => {
  await fakeApi(page, { status: "confirmed" });
  await page.goto(detailPath("fr"));
  await expect(main(page).getByRole("heading", { name: "Trajet" })).toBeVisible();
  await expect(again(page)).toHaveCount(0);
});

for (const [locale, name] of [
  ["ar", "اطلب من جديد"],
  ["en", "Order again"],
] as const) {
  test(`CMD-11 ${locale} at 360 px: the button and its question, no overflow`, async ({ page }) => {
    await fakeApi(page);
    await page.setViewportSize({ width: 360, height: 800 });
    await startedDraft(page);
    await page.goto(detailPath(locale));
    await expect(again(page, name)).toBeVisible();
    expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
    expect(await axe(page), "axe violations").toEqual([]);
    await again(page, name).click();
    await expect(dialog(page)).toBeVisible();
    expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
    expect(await axe(page), "axe violations").toEqual([]);
  });
}

const EDIT = "Modifier le nom et le téléphone";
const senderField = (page: Page, name: "Votre nom" | "Téléphone") =>
  page.getByRole("textbox", { name, exact: true });

test("CMD-11 O3: a form only opened, with the account's name in it, is replaced without a question", async ({
  page,
}) => {
  await fakeApi(page);
  await page.goto("/fr/commander/expediteur");
  await expect(page.getByRole("button", { name: EDIT })).toBeVisible();
  await page.goto(detailPath("fr"));
  await again(page).click();
  await expect(page).toHaveURL(/\/commander\/expediteur$/);
});

test("O3: the line follows the account until the customer changes it", async ({ page }) => {
  const api = await fakeApi(page);
  const accountPhone = (phone: string) =>
    api.state.next.set(
      "GET /v1/me",
      Array.from({ length: 9 }, () => ({ status: 200, body: { ...meFor(), phone } })),
    );
  const form = page.locator("form");
  await page.goto("/fr/commander/expediteur");
  await expect(page.getByRole("button", { name: EDIT })).toBeVisible();
  accountPhone("+21655111222");
  await page.reload();
  await expect(form.getByText("+216 55 111 222")).toBeVisible();
  await openContact(page);
  await senderField(page, "Téléphone").fill("+216 50 000 000");
  await expect.poll(async () => (await readDraft(page))?.sender.phone).toBe("+216 50 000 000");
  accountPhone("+21655333444");
  await page.reload();
  await expect(form.getByText("+216 50 000 000")).toBeVisible();
});

test("O3: a phone corrected after its error keeps the field and the focus", async ({ page }) => {
  await fakeApi(page);
  await page.goto("/fr/commander/expediteur");
  await openContact(page);
  const phone = senderField(page, "Téléphone");
  await phone.fill("+216 20 000");
  await expect.poll(async () => (await readDraft(page))?.sender.phone).toBe("+216 20 000");
  await page.reload();
  await expect(page.getByRole("button", { name: EDIT })).toBeVisible();
  await next(page, "Continuer");
  await expect(phone).toHaveAttribute("aria-invalid", "true");
  await phone.press("End");
  await phone.pressSequentially(" 000");
  await expect(phone).not.toHaveAttribute("aria-invalid", "true");
  await expect(phone).toBeFocused();
});

test("O3: 'Continuer' before the account has answered: its name and phone take the errors away", async ({
  page,
}) => {
  await fakeApi(page);
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/v1/me", async (route) => {
    await held;
    await route.fallback();
  });
  await page.goto("/fr/commander/expediteur");
  await expect(page.getByRole("combobox", { name: "Adresse de collecte" })).toBeVisible();
  await next(page, "Continuer");
  const name = senderField(page, "Votre nom");
  await expect(name).toHaveAttribute("aria-invalid", "true");
  answer();
  await expect(name).not.toHaveValue("");
  await expect(name).not.toHaveAttribute("aria-invalid", "true");
  await expect(senderField(page, "Téléphone")).not.toHaveAttribute("aria-invalid", "true");
});
