import { type Page, type Route } from "@playwright/test";
import type { components, ErrorBody, ErrorCode } from "@fastgo/contract";
import { expect, test } from "./contract";
import { CLOSED_CHAT, NOTIFICATIONS, uuid } from "./contract-fixtures";
import { LOCALES, VIEWPORTS, checkPage } from "./helpers";
import { catalog } from "./funnel-api";

/**
 * RC2 (ESP-06, EX10, T30, R804 for merchants): /pro/reclamations on the API adapter. Every /v1 call
 * is answered here with page.route: no API runs. Fake names, amounts and codes.
 */

type S = components["schemas"];
type Order = S["Order"];
type Summary = S["TicketSummary"];
type Detail = S["TicketDetail"];
type Reply = { status: number; body?: unknown };
type Call = {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  key: string | null;
};
type Handler = (call: Call) => Reply;

const COMPANY = uuid(1);
const CODE = "FG-7K4M-2QXP";
const UNKNOWN = "FG-9Z9Z-9Z9Z";

const ok = (body: unknown): Reply => ({ status: 200, body });
const claims = (items: unknown[]): Reply => ok({ items, next_cursor: null });
const err = (code: ErrorCode, fields: S["FieldError"][] = []): ErrorBody => ({
  error: { code, message: "SERVER TEXT, never shown", fields, trace_id: "tr-rc2" },
});

const summary = (over: Partial<Summary> = {}): Summary => ({
  ref: "T-3001",
  order_code: CODE,
  category: "damage",
  state: "open",
  created_at: "2026-12-01T09:00:00.000Z",
  updated_at: "2026-12-02T09:00:00.000Z",
  ...over,
});
/** T30: the contract has no internal note to send: a claim carries client and staff messages only. */
const detail = (over: Partial<Detail> = {}): Detail => ({
  ...summary(),
  messages: [
    {
      id: "0b6f7f0e-1111-4222-8333-000000000001",
      author: "client",
      body: "Le colis est arrivé cabossé.",
      created_at: "2026-12-01T09:00:00.000Z",
      attachments: [],
    },
    {
      id: "0b6f7f0e-1111-4222-8333-000000000002",
      author: "staff",
      body: "Nous regardons cela.",
      created_at: "2026-12-01T10:00:00.000Z",
      attachments: [],
    },
  ],
  reopenable_until: null,
  found_on: "2026-12-01",
  found_time: null,
  report_delay_hours: 48,
  answer_hours: 48,
  ...over,
});

const ORDER: Order = {
  id: uuid(2001),
  tracking_number: CODE,
  address_unconfirmed: false,
  departure: { zone_id: uuid(11), zone_name: "Tunis" },
  arrival: { zone_id: uuid(12), zone_name: "Sfax" },
  pickup_slot: { start_at: "2026-12-01T08:00:00Z", end_at: "2026-12-01T10:00:00Z" },
  status: "confirmed",
  service: "express",
  payment_mode: "account",
  freight_payer: "sender",
  total_millimes: 9_500,
  cod_total_millimes: 0,
  lines: [{ kind: "base", unit_millimes: 9_500, count: 1, millimes: 9_500 }],
  created_at: "2026-11-30T08:00:00.000Z",
  eta_at: "2026-12-01T12:00:00Z",
  sender: { name: "Boutique Test", phone: "+21620000011", address: "5 Rue A", city: "Tunis" },
  recipient: { name: "Client Test", phone: "+21698000002", address: "2 Rue B", city: "Sfax" },
  parcels: [
    {
      id: uuid(3001),
      index: 1,
      barcode: "BC-1",
      type: "medium",
      weight_declared_g: 1500,
      weight_measured_g: null,
      weight_tolerance_g: 500,
      proof_level: "codeOrPhotoWithPosition",
      proof_at: null,
      status: "to_collect",
      attempts: 0,
      cod_millimes: 0,
    },
  ],
  loss_reported: false,
  cancel: null,
  cancel_option: { option: "free", fee_millimes: null, travel_fees_millimes: 0 },
  fragile: false,
};

async function fakeApi(
  page: Page,
  on: Record<string, Handler> = {},
  role: "admin" | "user" = "admin",
) {
  const state = { calls: [] as Call[], unexpected: [] as string[] };
  await page.addInitScript(
    (session) => localStorage.setItem("fg.mock.session", JSON.stringify(session)),
    {
      accountId: COMPANY,
      userId: COMPANY,
      role,
      kind: "merchant",
      contract: "validated",
      phoneVerified: true,
      maskedPhone: "+216 20 ••• 011",
    },
  );
  const always: Record<string, Handler> = {
    "GET /v1/services": () => ok(catalog()),
    "GET /v1/me": () =>
      ok({
        account_id: COMPANY,
        user_id: COMPANY,
        kind: "merchant",
        role,
        contract: "validated",
        phone_verified: true,
        email_verified: false,
        password_set: true,
        name: "Boutique Test",
        phone: "+21620000011",
        email: null,
        google: false,
        locale: "fr",
        notifications: NOTIFICATIONS,
        suspended: false,
      } satisfies S["Me"]),
  };
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const key = `${request.method()} ${url.pathname}`;
    const raw = request.postData();
    const call: Call = {
      method: request.method(),
      path: url.pathname,
      body: raw ? JSON.parse(raw) : null,
      key: request.headers()["idempotency-key"] ?? null,
    };
    state.calls.push(call);
    const handler = on[key] ?? always[key];
    if (!handler) {
      state.unexpected.push(key);
      return route.fulfill({ status: 501 });
    }
    const reply = handler(call);
    return route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
    });
  });
  return {
    state,
    calls: (key: string) => state.calls.filter((c) => `${c.method} ${c.path}` === key),
  };
}

/** The order pages read the order by its number, then by its id. */
const orderRoutes: Record<string, Handler> = {
  "GET /v1/orders": () => ok({ items: [ORDER], next_cursor: null } satisfies S["OrderList"]),
  [`GET /v1/orders/${ORDER.id}`]: () => ok({ ...ORDER, events: [] }),
  [`GET /v1/orders/${ORDER.id}/proofs`]: () => ok({ items: [] }),
  [`GET /v1/orders/${ORDER.id}/cash-receipts`]: () => ok({ items: [] }),
  [`GET /v1/orders/${ORDER.id}/chat`]: () => ok(CLOSED_CHAT),
  [`GET /v1/tracking/${CODE}`]: () =>
    ok({
      status: ORDER.status,
      eta_at: ORDER.eta_at,
      history: [{ status: "received", at: ORDER.created_at }],
      from_city: "Tunis",
      to_city: "Sfax",
      parcel_count: 1,
      parcel_outcomes: ["to_collect"],
    }),
};

const main = (page: Page) => page.getByRole("main");
const submit = (page: Page) => main(page).getByRole("button", { name: "Envoyer la réclamation" });
const numberField = (page: Page) => main(page).getByRole("textbox", { name: "Numéro de suivi" });

async function fill(page: Page) {
  await main(page).getByRole("combobox", { name: "Sujet" }).selectOption("damage");
  await main(page).getByLabel("Date de la constatation").fill("2026-12-01");
  await main(page).getByRole("textbox", { name: "Votre message" }).fill("Colis abîmé.");
}

for (const role of ["admin", "user"] as const) {
  test(`ESP-06: a ${role} reads the company's claims, with the new request button`, async ({
    page,
  }) => {
    const api = await fakeApi(page, { "GET /v1/tickets": () => claims([summary()]) }, role);
    await page.goto("/fr/pro/reclamations");
    await expect(main(page).getByRole("link", { name: "Ouvrir T-3001" })).toHaveAttribute(
      "href",
      "/fr/pro/reclamations/T-3001",
    );
    await expect(main(page).getByRole("link", { name: "Nouvelle demande" })).toHaveAttribute(
      "href",
      "/fr/pro/reclamations/nouvelle",
    );
    await expect(
      page.getByRole("navigation").getByRole("link", { name: "Réclamations" }),
    ).toHaveAttribute("aria-current", "page");
    expect(api.state.unexpected).toEqual([]);
  });
}

test("ESP-06: an empty list keeps one new request button", async ({ page }) => {
  await fakeApi(page, { "GET /v1/tickets": () => claims([]) });
  await page.goto("/fr/pro/reclamations");
  await expect(main(page).getByText("Aucune réclamation")).toBeVisible();
  await expect(main(page).getByRole("link", { name: "Nouvelle demande" })).toHaveCount(1);
});

test("ESP-06: a claim is opened from the order page", async ({ page }) => {
  const api = await fakeApi(page, {
    ...orderRoutes,
    "POST /v1/tickets": () => ({
      status: 201,
      body: { ref: "T-3001" } satisfies S["TicketCreated"],
    }),
    "GET /v1/tickets/T-3001": () => ok(detail()),
  });
  await page.goto(`/fr/pro/commandes/${CODE}`);
  await main(page).getByRole("link", { name: "Signaler un problème" }).click();
  await expect(page).toHaveURL(`/fr/pro/reclamations/nouvelle?commande=${CODE}`);
  await expect(numberField(page)).toHaveCount(0);
  await fill(page);
  await submit(page).click();
  await expect(page).toHaveURL("/fr/pro/reclamations/T-3001");
  const [post] = api.calls("POST /v1/tickets");
  expect(post?.body).toEqual({
    order_code: CODE,
    category: "damage",
    found_on: "2026-12-01",
    message: "Colis abîmé.",
  });
  expect(post?.key).toBeTruthy();
});

test("ESP-06: a typed number is checked and normalised, and no order list is read", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    "POST /v1/tickets": () => ({
      status: 201,
      body: { ref: "T-3001" } satisfies S["TicketCreated"],
    }),
    "GET /v1/tickets/T-3001": () => ok(detail()),
  });
  // With ?facture (RC4): see invoices-api.spec.ts.
  await page.goto("/fr/pro/reclamations/nouvelle");
  await expect(numberField(page)).toHaveAttribute("dir", "ltr");
  await expect(main(page).getByRole("link", { name: "Voir les commandes" })).toHaveAttribute(
    "href",
    "/fr/pro/commandes",
  );
  await fill(page);
  await submit(page).click();
  await expect(main(page).getByText("Saisissez le numéro de suivi.")).toBeVisible();
  await numberField(page).fill("FG-7K4M");
  await submit(page).click();
  await expect(main(page).getByText("Ce numéro n'est pas au format")).toBeVisible();
  await expect(numberField(page)).toBeFocused();
  expect(api.calls("POST /v1/tickets")).toEqual([]);
  await numberField(page).fill(`  ${CODE.toLowerCase()} `);
  await submit(page).click();
  await expect(page).toHaveURL("/fr/pro/reclamations/T-3001");
  expect(api.calls("POST /v1/tickets")[0]?.body?.order_code).toBe(CODE);
  expect(api.calls("GET /v1/orders")).toEqual([]);
});

test("EX10: a number that is not the company's is said on the field", async ({ page }) => {
  await fakeApi(page, {
    "POST /v1/tickets": () => ({
      status: 422,
      body: err("RULE_REFUSED", [{ name: "order_code", reason: "orderNotFound" }]),
    }),
  });
  await page.goto("/fr/pro/reclamations/nouvelle");
  await numberField(page).fill(UNKNOWN);
  await fill(page);
  await submit(page).click();
  await expect(numberField(page)).toHaveAttribute("aria-invalid", "true");
  await expect(
    main(page).getByText("Cette commande n'existe pas dans votre entreprise."),
  ).toBeVisible();
  await expect(main(page).getByText("SERVER TEXT")).toHaveCount(0);
});

test("EX10: a link with a number that is not the company's says so, with no word of an invoice", async ({
  page,
}) => {
  await fakeApi(page, { "GET /v1/orders": () => ok({ items: [], next_cursor: null }) });
  await page.goto("/fr/pro/reclamations/nouvelle?commande=FG-9Z9Z-9Z9Z");
  await expect(main(page).getByText("Commande introuvable")).toBeVisible();
  // Not the space nav's "Factures" entry: the wording about an invoice.
  await expect(main(page).getByText(/(ou|cette|la) facture/i)).toHaveCount(0);
});

test("T30 C07: only the company's and GOFAST's messages, and a reply", async ({ page }) => {
  let replies = 0;
  const api = await fakeApi(page, {
    "GET /v1/tickets/T-3001": () => ok(detail()),
    "POST /v1/tickets/T-3001/messages": () => {
      replies += 1;
      return {
        status: 201,
        body: {
          id: "0b6f7f0e-1111-4222-8333-000000000003",
          author: "client",
          body: "Voici plus de détails.",
          created_at: "2026-12-03T09:00:00.000Z",
          attachments: [],
        } satisfies S["TicketMessage"],
      };
    },
  });
  await page.goto("/fr/pro/reclamations/T-3001");
  const messages = main(page)
    .getByRole("listitem")
    .filter({ hasText: /cabossé|regardons/ });
  await expect(messages).toHaveCount(2);
  await expect(messages.first()).toContainText("Votre entreprise");
  await expect(messages.last()).toContainText("Service client Apex Delivery");
  await expect(main(page).getByText("Vous", { exact: true })).toHaveCount(0);
  await expect(main(page).getByRole("link", { name: "Voir la commande" })).toHaveAttribute(
    "href",
    `/fr/pro/commandes/${CODE}`,
  );
  await expect(main(page).locator('a[href*="/compte"]')).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  await main(page).getByRole("textbox", { name: "Votre réponse" }).fill("Voici plus de détails.");
  await main(page).getByRole("button", { name: "Envoyer" }).click();
  await expect(main(page).getByRole("textbox", { name: "Votre réponse" })).toHaveValue("");
  expect(replies).toBe(1);
  expect(api.calls("POST /v1/tickets/T-3001/messages")[0]?.key).toBeTruthy();
});

test("R804: a resolved claim is reopened within the delay", async ({ page }) => {
  let reopened = false;
  await fakeApi(page, {
    "GET /v1/tickets/T-3001": () =>
      ok(
        reopened
          ? detail()
          : detail({ state: "resolved", reopenable_until: "2027-01-01T09:00:00.000Z" }),
      ),
    "POST /v1/tickets/T-3001/reopen": () => {
      reopened = true;
      return ok(summary());
    },
  });
  await page.goto("/fr/pro/reclamations/T-3001");
  await page.waitForLoadState("networkidle");
  await main(page).getByRole("button", { name: "Rouvrir la réclamation" }).click();
  await expect(main(page).getByRole("textbox", { name: "Votre réponse" })).toBeVisible();
});

test("R804: an archived claim is read-only", async ({ page }) => {
  await fakeApi(page, { "GET /v1/tickets/T-3001": () => ok(detail({ state: "archived" })) });
  await page.goto("/fr/pro/reclamations/T-3001");
  await expect(main(page).getByText("Cette réclamation est archivée")).toBeVisible();
  await expect(main(page).getByRole("textbox")).toHaveCount(0);
  await expect(main(page).getByRole("button", { name: "Rouvrir la réclamation" })).toHaveCount(0);
});

for (const [name, ref] of [
  ["another company's claim", "T-3999"],
  ["an unknown reference", "T-0000"],
] as const) {
  test(`EX10: ${name} (404) is not found, and nothing of it shows`, async ({ page }) => {
    await fakeApi(page, {
      [`GET /v1/tickets/${ref}`]: () => ({ status: 404, body: err("NOT_FOUND") }),
    });
    await page.goto(`/fr/pro/reclamations/${ref}`);
    await expect(main(page).getByText("Réclamation introuvable")).toBeVisible();
    await expect(main(page).getByText("n'existe pas dans votre entreprise")).toBeVisible();
    await expect(main(page).getByText(CODE)).toHaveCount(0);
    await expect(main(page).getByRole("link", { name: "Réclamations" }).last()).toHaveAttribute(
      "href",
      "/fr/pro/reclamations",
    );
  });
}

const ALL_LOCALES = [...LOCALES, { code: "en", dir: "ltr" }];
const PAGES = [
  ["list", "/reclamations"],
  ["new", "/reclamations/nouvelle"],
  ["detail", "/reclamations/T-3001"],
  ["order", `/commandes/${CODE}`],
] as const;

for (const locale of ALL_LOCALES) {
  for (const viewport of VIEWPORTS) {
    for (const [name, path] of PAGES) {
      test(`ESP-06 page check: ${name} ${locale.code} at ${viewport.width}`, async ({ page }) => {
        await page.setViewportSize(viewport);
        await fakeApi(page, {
          ...orderRoutes,
          "GET /v1/tickets": () =>
            claims([
              summary({ state: "to_complete" }),
              summary({ ref: "T-3000", category: "delay", state: "resolved" }),
            ]),
          "GET /v1/tickets/T-3001": () => ok(detail({ state: "to_complete" })),
        });
        await page.goto(`/${locale.code}/pro${path}`);
        await expect(
          name === "list"
            ? main(page).locator("tbody tr").first()
            : name === "new"
              ? main(page).locator("form")
              : name === "detail"
                ? main(page).locator("form")
                : main(page).getByRole("heading", { level: 2 }).first(),
        ).toBeVisible();
        await checkPage(page, locale, `rc2-claims-${name}-${locale.code}-${viewport.width}`);
      });
    }
  }
}

test("T48 R801: a company states when the loss was found, is told it is too late, and reads the date", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-12-22T11:00:00Z"));
  let n = 0;
  const api = await fakeApi(page, {
    ...orderRoutes,
    "POST /v1/tickets": () =>
      ++n === 1
        ? { status: 422, body: err("RULE_REFUSED", [{ name: "found_on", reason: "reportedLate" }]) }
        : { status: 201, body: { ref: "T-3001" } satisfies S["TicketCreated"] },
    "GET /v1/tickets/T-3001": () => ok(detail({ category: "loss", found_on: "2026-12-21" })),
  });
  await page.goto(`/fr/pro/reclamations/nouvelle?commande=${CODE}`);
  await expect(main(page).getByRole("textbox", { name: "Votre message" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  await main(page).getByRole("combobox", { name: "Sujet" }).selectOption("loss");
  await main(page).getByRole("textbox", { name: "Votre message" }).fill("Colis jamais reçu.");
  const foundOn = main(page).getByLabel("Date de la constatation");
  await submit(page).click();
  await expect(main(page).getByText("Indiquez la date de la constatation.")).toBeVisible();
  await expect(foundOn).toBeFocused();
  await foundOn.fill("2026-12-01");
  await submit(page).click();
  await expect(main(page).getByRole("alert")).toContainText(
    "Votre réclamation n'a pas été envoyée.",
  );
  await expect(main(page).getByRole("link", { name: "Contacter Apex Delivery" })).toHaveAttribute(
    "href",
    "/fr/contact",
  );
  await foundOn.fill("2026-12-21");
  await submit(page).click();
  await expect(page).toHaveURL("/fr/pro/reclamations/T-3001");
  expect(api.calls("POST /v1/tickets")[1]?.body?.found_on).toBe("2026-12-21");
  await expect(main(page).getByText("Constaté le")).toBeVisible();
});

test("T48 R801: another order number clears the late refusal", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-22T11:00:00Z"));
  await fakeApi(page, {
    ...orderRoutes,
    "POST /v1/tickets": () => ({
      status: 422,
      body: err("RULE_REFUSED", [{ name: "found_on", reason: "reportedLate" }]),
    }),
  });
  await page.goto("/fr/pro/reclamations/nouvelle");
  await expect(main(page).getByRole("textbox", { name: "Votre message" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  const number = main(page).getByRole("textbox", { name: "Numéro de suivi" });
  await number.fill(CODE);
  await main(page).getByRole("combobox", { name: "Sujet" }).selectOption("damage");
  await main(page).getByRole("textbox", { name: "Votre message" }).fill("Colis abîmé.");
  await main(page).getByLabel("Date de la constatation").fill("2026-12-01");
  await submit(page).click();
  const refusal = main(page).getByText("Votre réclamation n'a pas été envoyée.");
  await expect(refusal).toBeVisible();
  await number.fill("FG-");
  await expect(refusal).toHaveCount(0);
  await expect(main(page).getByText("Le délai de signalement est dépassé.")).toHaveCount(0);
});
