import { type Page, type Route } from "@playwright/test";
import { expect, test } from "./contract";
import { uuid } from "./contract-fixtures";
import type { components, ErrorBody, ErrorCode } from "@fastgo/contract";
import { axe, noOverflow, shot } from "./helpers";
import { catalog } from "./funnel-api";
import frCatalog from "@fastgo/i18n/messages/fr.json";
import enCatalog from "@fastgo/i18n/messages/en.json";
import arCatalog from "@fastgo/i18n/messages/ar.json";

/**
 * C06 and C07 on the API adapter (ESP-06, GH-33): /v1/tickets behind the `account` flag. Built with
 * NEXT_PUBLIC_API_DOMAINS=auth,orders,pricing,account (playwright.api.config.ts, port 3200). Every /v1 call is
 * answered here with page.route: no API runs. The bodies are typed on the generated contract
 * (`components["schemas"]`), so a field the contract does not have does not compile (the #217 pattern); the
 * unit tests of lib/api/claims.ts read the same shapes. The mock claim tables are seeded with rows the
 * screens must never show (RV-28, RV-30: keyed objects, in the shape the mock reader reads). Fake data only.
 */

type Ticket = components["schemas"]["TicketSummary"];
type Detail = components["schemas"]["TicketDetail"];
type Order = components["schemas"]["Order"];
type Reply = { status: number; body?: unknown } | "abort";
type Call = {
  method: string;
  path: string;
  search: string;
  body: Record<string, unknown> | null;
  key: string | null;
};
type Handler = (call: Call) => Reply | Promise<Reply>;

const err = (code: ErrorCode, fields: components["schemas"]["FieldError"][] = []): ErrorBody => ({
  error: { code, message: "SERVER TEXT, never shown", fields, trace_id: "tr-e2e" },
});

const ORDER = "FG-7K4M-2QXP";
const OTHER_ORDER = "FG-3H8N-4RTV";
const MOCK_TICKET = "T-1988";

const summary = (over: Partial<Ticket> = {}): Ticket => ({
  ref: "T-3001",
  order_code: ORDER,
  category: "damage",
  state: "open",
  created_at: "2026-12-01T09:00:00.000Z",
  updated_at: "2026-12-02T09:00:00.000Z",
  ...over,
});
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
const order = (code: string, service: Order["service"] = "express"): Order => ({
  id: `0b6f7f0e-1111-4222-8333-${code.replace(/\D/g, "").padEnd(12, "0")}`,
  tracking_number: code,
  address_unconfirmed: false,
  departure: { zone_id: uuid(11), zone_name: "Tunis" },
  arrival: { zone_id: uuid(12), zone_name: "Sfax" },
  pickup_slot: { start_at: "2026-12-01T08:00:00Z", end_at: "2026-12-01T10:00:00Z" },
  status: "confirmed",
  service,
  payment_mode: "cashPickup",
  freight_payer: "sender",
  total_millimes: 12500,
  lines: [{ kind: "base", unit_millimes: 8000, count: 1, millimes: 8000 }],
  created_at: "2026-11-30T08:00:00.000Z",
  eta_at: "2026-12-01T12:00:00Z",
  sender: { name: "Amel Test", phone: "+21698000001", address: "1 rue A", city: "Tunis" },
  recipient: { name: "Sami Test", phone: "+21698000002", address: "2 rue B", city: "Sfax" },
  parcels: [
    {
      id: uuid(301),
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
  cancel_option: { option: "free", fee_millimes: null },
  fragile: false,
  cod_total_millimes: 0,
});

async function fakeApi(page: Page, on: Record<string, Handler> = {}) {
  const state = { calls: [] as Call[], unexpected: [] as string[] };
  await page.addInitScript((mockTicket) => {
    localStorage.setItem(
      "fg.mock.session",
      JSON.stringify({
        accountId: uuid(7),
        userId: uuid(7),
        role: null,
        kind: "customer",
        contract: null,
        phoneVerified: true,
        maskedPhone: "+216 55 ••• 456",
      }),
    );
    // A mock claim the API screens must never render (RV-28). Keyed object, as the mock reader reads it (RV-30).
    localStorage.setItem(
      "fg.mock.tickets",
      JSON.stringify({
        [mockTicket]: {
          ref: mockTicket,
          orderCode: "FG-5A1P-0006",
          ownerAccountId: uuid(7),
          openedBy: uuid(7),
          category: "loss",
          status: "open",
          invoiceNumber: null,
          createdAt: "2026-10-01T09:00:00.000Z",
          updatedAt: "2026-10-01T09:00:00.000Z",
          closedAt: null,
          archivedAt: null,
        },
      }),
    );
  }, MOCK_TICKET);
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const key = `${request.method()} ${url.pathname}`;
    const raw = request.postData();
    const call: Call = {
      method: request.method(),
      path: url.pathname,
      search: url.search,
      body: raw ? JSON.parse(raw) : null,
      key: request.headers()["idempotency-key"] ?? null,
    };
    state.calls.push(call);
    // The session refresh every account page makes.
    const handler =
      on[key] ??
      (key === "GET /v1/me" ? () => ok(ME) : undefined) ??
      // ZA4: the answer time of a new claim is read from the catalog.
      (key === "GET /v1/services" ? () => ok(catalog()) : undefined);
    if (!handler) {
      state.unexpected.push(key);
      return route.fulfill({ status: 501 });
    }
    const reply = await handler(call);
    if (reply === "abort") return route.abort("failed");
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

const ME: components["schemas"]["Me"] = {
  account_id: uuid(7),
  user_id: uuid(7),
  kind: "customer",
  role: null,
  contract: null,
  phone_verified: true,
  email_verified: false,
  name: "Nour Hamdi",
  phone: "+21655123456",
  email: null,
  google: false,
  locale: "fr",
  notifications: { sms: true, email: false, offers: false },
  suspended: false,
};

const main = (page: Page) => page.locator("main");
const FOUND = "2026-12-01";
/** A damage or a loss also asks when it was found (R801). */
async function subject(page: Page, category: "damage" | "loss") {
  await page.getByLabel("Sujet").selectOption(category);
  await page.getByLabel("Date de la constatation").fill(FOUND);
}
const ok = (body: unknown): Reply => ({ status: 200, body });
const claims = (items: Ticket[], next: string | null = null): Reply =>
  ok({ items, next_cursor: next } satisfies components["schemas"]["TicketList"]);
const orders = (...codes: string[]): Reply =>
  ok({
    items: codes.map((c) => order(c)),
    next_cursor: null,
  } satisfies components["schemas"]["OrderList"]);

async function mockSeedKeys(page: Page) {
  return page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("fg.mock.seed")));
}

test("C06: the list is GET /v1/tickets, newest first as the API sorts, no mock claim", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    "GET /v1/tickets": () =>
      claims([summary({ ref: "T-3002", state: "to_complete" }), summary({ ref: "T-3001" })]),
  });
  await page.goto("/fr/compte/reclamations");
  await expect(main(page).getByRole("link", { name: "Ouvrir T-3002" })).toBeVisible();
  await expect(main(page).getByRole("link", { name: "Ouvrir T-3001" })).toBeVisible();
  await expect(main(page).getByText("À compléter")).toBeVisible();
  await expect(main(page).getByText(MOCK_TICKET)).toHaveCount(0);
  expect(await mockSeedKeys(page)).toEqual([]);
  expect(api.state.unexpected).toEqual([]);
});

test("C06: an empty list says so, a failed list says so and retries", async ({ page }) => {
  let n = 0;
  await fakeApi(page, {
    "GET /v1/tickets": () =>
      ++n === 1 ? { status: 500, body: err("INTERNAL_ERROR") } : claims([]),
  });
  await page.goto("/fr/compte/reclamations");
  await expect(main(page).getByText("Les réclamations n'ont pas pu être chargées.")).toBeVisible();
  await expect(main(page).getByText("SERVER TEXT")).toHaveCount(0);
  await main(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(main(page).getByText("Aucune réclamation")).toBeVisible();
  await expect(main(page).getByText(MOCK_TICKET)).toHaveCount(0);
});

for (const width of [360, 1280]) {
  test(`C06 GH-239: show more asks the next page with its cursor and keeps the rows (${width} px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    let n = 0;
    const api = await fakeApi(page, {
      "GET /v1/tickets": (call) => {
        if (!call.search) return claims([summary({ ref: "T-3002" })], "next-1");
        return ++n === 1
          ? { status: 500, body: err("INTERNAL_ERROR") }
          : claims([summary({ ref: "T-3001" })]);
      },
    });
    await page.goto("/fr/compte/reclamations");
    const more = main(page).getByRole("button", { name: "Voir plus" });
    await more.click();
    await expect(main(page).getByText("La suite n'a pas pu être chargée.")).toBeVisible();
    await expect(main(page).getByRole("link", { name: "Ouvrir T-3002" })).toBeVisible();
    await axe(page);
    await more.click();
    await expect(main(page).getByRole("link", { name: "Ouvrir T-3001" })).toBeVisible();
    await expect(main(page).getByRole("link", { name: "Ouvrir T-3002" })).toBeVisible();
    await expect(more).toHaveCount(0);
    await expect(main(page).getByText("La suite n'a pas pu être chargée.")).toHaveCount(0);
    await noOverflow(page);
    expect(api.calls("GET /v1/tickets").map((c) => c.search)).toEqual([
      "",
      "?cursor=next-1",
      "?cursor=next-1",
    ]);
    expect(api.state.unexpected).toEqual([]);
  });
}

test("C06: a 401 sends the person to sign-in and back", async ({ page }) => {
  await fakeApi(page, { "GET /v1/tickets": () => ({ status: 401, body: err("AUTH_REQUIRED") }) });
  await page.goto("/fr/compte/reclamations");
  await page.waitForURL(/\/fr\/connexion\?next=%2Fcompte%2Freclamations/);
});

test("C07 new: without a file the form sends the contract body alone, with a key, and opens the claim", async ({
  page,
}) => {
  let created = false;
  const api = await fakeApi(page, {
    "GET /v1/orders": () => orders(ORDER),
    "POST /v1/tickets": () => {
      created = true;
      return {
        status: 201,
        body: { ref: "T-3005" } satisfies components["schemas"]["TicketCreated"],
      };
    },
    "GET /v1/tickets/T-3005": () =>
      ok(detail({ ref: "T-3005", messages: [detail().messages[0]!] })),
  });
  await page.goto(`/fr/compte/reclamations/nouvelle?commande=${ORDER}`);
  await expect(page.getByLabel("Votre message")).toBeVisible();
  await expect(
    main(page).getByRole("button", { name: "Ajouter des photos ou un PDF" }),
  ).toBeVisible();
  await expect(main(page).getByText("Vous contestez la facture")).toHaveCount(0);
  // RV-28: the API gives no declared value, so the rules block neither shows one nor the flat cap.
  await expect(main(page).getByText("Valeur déclarée de la commande")).toHaveCount(0);
  await expect(main(page).getByText("Sans valeur déclarée")).toHaveCount(0);
  // R801: the order keeps its own delay, so a new claim says it with no number.
  await expect(main(page).getByText("dans le délai prévu à la commande")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await subject(page, "damage");
  await page.getByLabel("Votre message").fill("Le colis est arrivé cabossé.");
  await page.getByRole("button", { name: "Envoyer la réclamation" }).click();
  await expect(page).toHaveURL(/reclamations\/T-3005$/);
  await expect(main(page).getByText("Le colis est arrivé cabossé.")).toBeVisible();
  expect(created).toBe(true);
  const [post] = api.calls("POST /v1/tickets");
  expect(post?.body).toEqual({
    order_code: ORDER,
    category: "damage",
    found_on: FOUND,
    message: "Le colis est arrivé cabossé.",
  });
  expect(post?.key).toMatch(/^[0-9a-f-]{36}$/);
  expect(api.state.unexpected).toEqual([]);
});

test("C07 new: a lost answer then a retry sends the same key and the same body", async ({
  page,
}) => {
  let n = 0;
  const api = await fakeApi(page, {
    "GET /v1/orders": () => orders(ORDER),
    "POST /v1/tickets": () => (++n === 1 ? "abort" : { status: 201, body: { ref: "T-3006" } }),
    "GET /v1/tickets/T-3006": () => ok(detail({ ref: "T-3006" })),
  });
  await page.goto(`/fr/compte/reclamations/nouvelle?commande=${ORDER}`);
  await page.waitForLoadState("networkidle");
  await subject(page, "loss");
  await page.getByLabel("Votre message").fill("Colis jamais reçu.");
  await page.getByRole("button", { name: "Envoyer la réclamation" }).click();
  await expect(main(page).getByText("La demande n'a pas pu être envoyée.")).toBeVisible();
  await page.getByRole("button", { name: "Envoyer la réclamation" }).click();
  await expect(page).toHaveURL(/reclamations\/T-3006$/);
  const posts = api.calls("POST /v1/tickets");
  expect(posts).toHaveLength(2);
  expect(posts[1]?.key).toBe(posts[0]?.key);
  expect(posts[1]?.body).toEqual(posts[0]?.body);
});

for (const width of [1280, 360]) {
  test(`R202 GH-438 C07 new: a lost answer is said over the form at ${width} px, and the retry keeps its key`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 780 });
    const api = await fakeApi(page, {
      "GET /v1/orders": () => orders(ORDER),
      "POST /v1/tickets": () => ({
        status: 409,
        body: err("STATE_CONFLICT", [{ name: "request", reason: "answerLost" }]),
      }),
    });
    await page.goto(`/fr/compte/reclamations/nouvelle?commande=${ORDER}`);
    await page.waitForLoadState("networkidle");
    await subject(page, "loss");
    await page.getByLabel("Votre message").fill("Colis jamais reçu.");
    const send = page.getByRole("button", { name: "Envoyer la réclamation" });
    const notice = page.getByRole("dialog", { name: "Demande déjà reçue" });
    await expect(notice).toHaveCount(0);
    await send.click();
    await expect(notice.getByRole("alert")).toContainText(
      "Votre première demande nous est bien parvenue",
    );
    expect(await axe(page), "axe violations").toEqual([]);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    await notice.getByRole("button", { name: "Fermer" }).click();
    await expect(notice).toHaveCount(0);
    await expect(page.getByLabel("Votre message")).toHaveValue("Colis jamais reçu.");
    await send.click();
    await expect(notice).toBeVisible();
    const posts = api.calls("POST /v1/tickets");
    expect(posts).toHaveLength(2);
    expect(posts[1]?.key).toBe(posts[0]?.key);
    const reloaded = page.waitForEvent("load");
    await notice.getByRole("button", { name: "Recharger la page" }).click();
    await reloaded;
    await expect(notice).toHaveCount(0);
  });
}

test("EX10 C07 new: 422 orderNotFound (a foreign or unknown order) and 400 show the refusal text, never the server text", async ({
  page,
}) => {
  let n = 0;
  await fakeApi(page, {
    "GET /v1/orders": () => orders(ORDER),
    "POST /v1/tickets": () =>
      ++n === 1
        ? {
            status: 422,
            body: err("RULE_REFUSED", [{ name: "order_code", reason: "orderNotFound" }]),
          }
        : {
            status: 400,
            body: err("VALIDATION_FAILED", [{ name: "category", reason: "categoryInvalid" }]),
          },
  });
  await page.goto(`/fr/compte/reclamations/nouvelle?commande=${ORDER}`);
  await page.waitForLoadState("networkidle");
  await subject(page, "damage");
  await page.getByLabel("Votre message").fill("Bonjour.");
  for (let i = 0; i < 2; i += 1) {
    await page.getByRole("button", { name: "Envoyer la réclamation" }).click();
    await expect(main(page).getByText("La demande a été refusée.")).toBeVisible();
    await expect(page).toHaveURL(/nouvelle/);
  }
  await expect(main(page).getByText("SERVER TEXT")).toHaveCount(0);
});

test("C07 new: a message over 2000 characters is refused in the form, nothing is sent", async ({
  page,
}) => {
  const api = await fakeApi(page, { "GET /v1/orders": () => orders(ORDER) });
  await page.goto(`/fr/compte/reclamations/nouvelle?commande=${ORDER}`);
  await page.waitForLoadState("networkidle");
  await subject(page, "damage");
  await page.getByLabel("Votre message").fill("x".repeat(2001));
  await page.getByRole("button", { name: "Envoyer la réclamation" }).click();
  await expect(
    main(page).getByText("Votre message est trop long : 2000 caractères au maximum."),
  ).toBeVisible();
  expect(api.calls("POST /v1/tickets")).toHaveLength(0);
});

test("C07 new: without ?commande the orders of the API are offered; an unknown order or an invoice is not found", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    "GET /v1/orders": (call) =>
      call.search.includes("tracking=") ? orders() : orders(ORDER, OTHER_ORDER),
    // XC13: ?facture reads the invoice by its number; none here.
    "GET /v1/invoices": () => ({ status: 200, body: { items: [], next_cursor: null } }),
  });
  await page.goto("/fr/compte/reclamations/nouvelle");
  const select = main(page).getByLabel("Commande concernée");
  await expect(select.locator("option")).toHaveCount(3);
  await expect(select).toContainText(ORDER);
  await expect(select).not.toContainText("FG-5A1");
  await page.goto("/fr/compte/reclamations/nouvelle?commande=FG-9Z9Z-9Z9Z");
  await expect(main(page).getByText("Commande ou facture introuvable")).toBeVisible();
  await page.goto("/fr/compte/reclamations/nouvelle?facture=FAC-2026-0000001");
  await expect(main(page).getByText("Commande ou facture introuvable")).toBeVisible();
  expect(api.state.unexpected).toEqual([]);
});

test("T30 C07 detail: the thread, no file and no invoice, a reply without a file sends the message alone", async ({
  page,
}) => {
  let replied = false;
  const api = await fakeApi(page, {
    "GET /v1/tickets/T-3001": () =>
      ok(
        replied
          ? detail({
              messages: [
                ...detail().messages,
                {
                  id: "0b6f7f0e-1111-4222-8333-000000000003",
                  author: "client",
                  body: "Voici la photo décrite.",
                  created_at: "2026-12-03T09:00:00.000Z",
                  attachments: [],
                },
              ],
            })
          : detail(),
      ),
    "POST /v1/tickets/T-3001/messages": () => {
      replied = true;
      return { status: 201, body: detail().messages[0] };
    },
  });
  await page.goto("/fr/compte/reclamations/T-3001");
  await expect(main(page).getByText("Le colis est arrivé cabossé.")).toBeVisible();
  await expect(main(page).getByText("Nous regardons cela.")).toBeVisible();
  await expect(main(page).getByText("Service client GOFAST")).toBeVisible();
  // T30: the page holds the two messages and nothing else (no internal note exists in the contract).
  await expect(
    main(page)
      .locator("ul li")
      .filter({ hasText: /Vous|Service client GOFAST/ }),
  ).toHaveCount(2);
  await expect(main(page).getByRole("list", { name: "Pièces jointes" })).toHaveCount(0);
  await expect(main(page).getByText("Facture contestée")).toHaveCount(0);
  await expect(main(page).getByText("Valeur déclarée de la commande")).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  await main(page).getByLabel("Votre réponse").fill("Voici la photo décrite.");
  await main(page).getByRole("button", { name: "Envoyer", exact: true }).click();
  await expect(main(page).getByText("Voici la photo décrite.").last()).toBeVisible();
  const [post] = api.calls("POST /v1/tickets/T-3001/messages");
  expect(post?.body).toEqual({ message: "Voici la photo décrite." });
  expect(post?.key).toMatch(/^[0-9a-f-]{36}$/);
  expect(api.state.unexpected).toEqual([]);
});

test("C07 detail: a reply on a claim closed meanwhile (409 STATE_CONFLICT) says so and reloads", async ({
  page,
}) => {
  let closed = false;
  await fakeApi(page, {
    "GET /v1/tickets/T-3001": () =>
      ok(
        closed
          ? detail({ state: "resolved", reopenable_until: "2027-01-01T09:00:00.000Z" })
          : detail(),
      ),
    "POST /v1/tickets/T-3001/messages": () => {
      closed = true;
      return { status: 409, body: err("STATE_CONFLICT", [{ name: "status", reason: "resolved" }]) };
    },
  });
  await page.goto("/fr/compte/reclamations/T-3001");
  await page.waitForLoadState("networkidle");
  await main(page).getByLabel("Votre réponse").fill("Bonjour.");
  await main(page).getByRole("button", { name: "Envoyer", exact: true }).click();
  await expect(main(page).getByText("Cette réclamation vient d'être close.")).toBeVisible();
  await expect(main(page).getByRole("button", { name: "Rouvrir la réclamation" })).toBeVisible();
});

// ── A claim GOFAST closed while the reply was being typed: the text is never lost. ─────────────
const REOPEN_BY = "2027-01-01T09:00:00.000Z";
const TYPED = "Voici mon explication, longue à retaper.";
const MESSAGES = "POST /v1/tickets/T-3001/messages";
const GET = "GET /v1/tickets/T-3001";
const conflict = (reason: string): Reply => ({
  status: 409,
  body: err("STATE_CONFLICT", [{ name: "status", reason }]),
});
const KEPT = {
  fr: {
    reopen: "Votre réponse est gardée ici. Pour l'envoyer, rouvrez la réclamation.",
    closed:
      "Votre réponse est gardée ici, mais elle ne peut plus être envoyée. Copiez-la dans une nouvelle réclamation.",
  },
  ar: {
    reopen: "نحتفظ بردّك هنا. لإرساله، أعد فتح الشكوى.",
    closed: "نحتفظ بردّك هنا، لكن لم يعد بالإمكان إرساله. انسخه في شكوى جديدة.",
  },
  en: {
    reopen: "Your reply is kept here. To send it, reopen the claim.",
    closed: "Your reply is kept here, but it can no longer be sent. Copy it into a new claim.",
  },
} as const;

async function typeAndSend(page: Page, t: typeof frCatalog) {
  await page.waitForLoadState("networkidle");
  await main(page).getByLabel(t.claims.detail.reply.label).fill(TYPED);
  await main(page).getByRole("button", { name: t.claims.detail.reply.submit, exact: true }).click();
}

for (const [lang, t] of [
  ["fr", frCatalog],
  ["ar", arCatalog],
  ["en", enCatalog],
] as const) {
  test(`ESP-06 C07 detail: a claim closed while replying keeps the text, and sends it once reopened (${lang}, 360 px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    let claim: "open" | "resolved" | "reopened" = "open";
    const api = await fakeApi(page, {
      [GET]: () =>
        ok(
          claim === "resolved"
            ? detail({ state: "resolved", reopenable_until: REOPEN_BY })
            : detail(),
        ),
      [MESSAGES]: () => {
        if (claim === "reopened") return { status: 201, body: detail().messages[0] };
        claim = "resolved";
        return conflict("resolved");
      },
      "POST /v1/tickets/T-3001/reopen": () => {
        claim = "reopened";
        return ok(summary());
      },
    });
    await page.goto(`/${lang}/compte/reclamations/T-3001`);
    await typeAndSend(page, t);
    const box = main(page).getByLabel(t.claims.detail.reply.label);
    const send = main(page).getByRole("button", {
      name: t.claims.detail.reply.submit,
      exact: true,
    });
    await expect(main(page).getByText(t.claims.detail.closedNow)).toBeVisible();
    await expect(main(page).getByText(KEPT[lang].reopen)).toBeVisible();
    await expect(box).toHaveValue(TYPED);
    await expect(box).toHaveAttribute("readonly", "");
    await expect(send).toHaveCount(0);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page), "axe violations").toEqual([]);
    await shot(page, `claim-kept-text-${lang}-360`);

    await main(page).getByRole("button", { name: t.claims.detail.reopen.button }).click();
    await expect(send).toBeVisible();
    await expect(main(page).getByText(t.claims.detail.closedNow)).toHaveCount(0);
    await expect(main(page).getByText(KEPT[lang].reopen)).toHaveCount(0);
    await expect(box).toHaveValue(TYPED);
    await expect(box).not.toHaveAttribute("readonly", "");
    await send.click();
    await expect(box).toHaveValue("");
    expect(api.calls(MESSAGES).at(-1)?.body).toEqual({ message: TYPED });
    expect(api.calls(MESSAGES)).toHaveLength(2);
    expect(api.state.unexpected).toEqual([]);
  });
}

test("ESP-06 C07 detail: a claim archived while replying keeps the text to copy, with no reopen", async ({
  page,
}) => {
  let archived = false;
  await fakeApi(page, {
    [GET]: () => ok(detail(archived ? { state: "archived" } : {})),
    [MESSAGES]: () => {
      archived = true;
      return conflict("archived");
    },
  });
  await page.goto("/fr/compte/reclamations/T-3001");
  await typeAndSend(page, frCatalog);
  await expect(main(page).getByText(KEPT.fr.closed)).toBeVisible();
  await expect(main(page).getByLabel("Votre réponse")).toHaveValue(TYPED);
  await expect(main(page).getByRole("button", { name: "Envoyer", exact: true })).toHaveCount(0);
  await expect(main(page).getByRole("button", { name: "Rouvrir la réclamation" })).toHaveCount(0);
});

test("ESP-06 C07 detail: the read after a 409 fails: the page and the text stay, Send works again", async ({
  page,
}) => {
  let posts = 0;
  let down = false;
  const api = await fakeApi(page, {
    [GET]: () => {
      if (down) return { status: 500, body: err("INTERNAL_ERROR") };
      return ok(detail(posts > 0 ? { state: "resolved", reopenable_until: REOPEN_BY } : {}));
    },
    [MESSAGES]: () => {
      posts += 1;
      down = posts === 1;
      return conflict("resolved");
    },
  });
  await page.goto("/fr/compte/reclamations/T-3001");
  await typeAndSend(page, frCatalog);
  const box = main(page).getByLabel("Votre réponse");
  const send = main(page).getByRole("button", { name: "Envoyer", exact: true });
  await expect(main(page).getByText(frCatalog.claims.detail.error.title)).toBeVisible();
  await expect(main(page).getByText("Nous regardons cela.")).toBeVisible();
  await expect(main(page).getByText(frCatalog.claims.detail.closedNow)).toHaveCount(0);
  await expect(box).toHaveValue(TYPED);
  await send.click();
  await expect(main(page).getByText(frCatalog.claims.detail.closedNow)).toBeVisible();
  await expect(box).toHaveValue(TYPED);
  expect(api.calls(MESSAGES)).toHaveLength(2);
});

for (const older of ["fails", "answers the claim still open"] as const) {
  test(`ESP-06 C07 detail: the read of a first reply ${older} after a second one met a closed claim: the text stays, closed`, async ({
    page,
  }) => {
    let posts = 0;
    let reads = 0;
    let letGo = () => {};
    const held = new Promise<void>((resolve) => (letGo = resolve));
    const api = await fakeApi(page, {
      [GET]: () => ok(detail(posts > 1 ? { state: "resolved", reopenable_until: REOPEN_BY } : {})),
      [MESSAGES]: () => {
        posts += 1;
        return posts === 1 ? { status: 201, body: detail().messages[0] } : conflict("resolved");
      },
    });
    await page.goto("/fr/compte/reclamations/T-3001");
    await page.waitForLoadState("networkidle");
    // Over the fake: only the read that follows the first reply is held.
    await page.route("**/v1/tickets/T-3001", async (route) => {
      if (route.request().method() !== "GET" || ++reads > 1) return route.fallback();
      await held;
      return route.fulfill(
        older === "fails"
          ? { status: 500, json: err("INTERNAL_ERROR") }
          : { status: 200, json: detail() },
      );
    });
    const box = main(page).getByLabel("Votre réponse");
    const send = main(page).getByRole("button", { name: "Envoyer", exact: true });
    await box.fill("Un premier message.");
    await send.click();
    await expect(box).toHaveValue("");
    await expect.poll(() => reads).toBe(1);
    await box.fill(TYPED);
    await send.click();
    await expect(main(page).getByText(KEPT.fr.reopen)).toBeVisible();
    const answered = page.waitForResponse((r) => r.url().endsWith("/v1/tickets/T-3001"));
    letGo();
    await answered;
    await page.waitForLoadState("networkidle");
    await expect(main(page).getByText(KEPT.fr.reopen)).toBeVisible();
    await expect(box).toHaveValue(TYPED);
    await expect(main(page).getByText(frCatalog.claims.detail.error.title)).toHaveCount(0);
    expect(api.calls(MESSAGES)).toHaveLength(2);
  });
}

test("ESP-06 C07 detail: a later good read takes away the error of an earlier one", async ({
  page,
}) => {
  let posts = 0;
  await fakeApi(page, {
    [GET]: () => ok(detail(posts > 1 ? { state: "resolved", reopenable_until: REOPEN_BY } : {})),
    [MESSAGES]: () => {
      posts += 1;
      return posts === 1 ? { status: 201, body: detail().messages[0] } : conflict("resolved");
    },
  });
  await page.goto("/fr/compte/reclamations/T-3001");
  await page.waitForLoadState("networkidle");
  // The read after the second reply is held until the one after the first has failed.
  let reads = 0;
  const waiting: (() => void)[] = [];
  await page.route("**/v1/tickets/T-3001", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const turn = reads++;
    await new Promise<void>((resolve) => (waiting[turn] = resolve));
    return turn === 0
      ? route.fulfill({ status: 500, json: err("INTERNAL_ERROR") })
      : route.fallback();
  });
  const box = main(page).getByLabel("Votre réponse");
  const send = main(page).getByRole("button", { name: "Envoyer", exact: true });
  const failed = main(page).getByText(frCatalog.claims.detail.error.title);
  await box.fill("Un premier message.");
  await send.click();
  await expect(box).toHaveValue("");
  await box.fill(TYPED);
  await send.click();
  await expect.poll(() => waiting.length).toBe(2);
  waiting[0]!();
  await expect(failed).toBeVisible();
  waiting[1]!();
  await expect(main(page).getByText(KEPT.fr.reopen)).toBeVisible();
  await expect(failed).toHaveCount(0);
  await expect(box).toHaveValue(TYPED);
});

test("ESP-06 C07 detail: the read after a sent reply fails: the page stays, and can be read again", async ({
  page,
}) => {
  let down = false;
  await fakeApi(page, {
    [GET]: () => (down ? { status: 500, body: err("INTERNAL_ERROR") } : ok(detail())),
    [MESSAGES]: () => {
      down = true;
      return { status: 201, body: detail().messages[0] };
    },
  });
  await page.goto("/fr/compte/reclamations/T-3001");
  await typeAndSend(page, frCatalog);
  const box = main(page).getByLabel("Votre réponse");
  await expect(main(page).getByText(frCatalog.claims.detail.error.title)).toBeVisible();
  await expect(main(page).getByText("Nous regardons cela.")).toBeVisible();
  await box.fill(TYPED);
  down = false;
  await main(page).getByRole("button", { name: "Actualiser les échanges" }).click();
  await expect(main(page).getByText(frCatalog.claims.detail.error.title)).toHaveCount(0);
  await expect(box).toHaveValue(TYPED);
});

test("ESP-06 C07 detail: the read after a reopen fails: the text stays, pressing again converges", async ({
  page,
}) => {
  let claim: "open" | "resolved" | "reopened" = "open";
  let down = false;
  const api = await fakeApi(page, {
    [GET]: () => {
      if (down) return { status: 500, body: err("INTERNAL_ERROR") };
      return ok(
        claim === "resolved"
          ? detail({ state: "resolved", reopenable_until: REOPEN_BY })
          : detail(),
      );
    },
    [MESSAGES]: () => {
      claim = "resolved";
      return conflict("resolved");
    },
    // Replay by state (x-replay): a second press answers 200 with the claim as it is now, open.
    "POST /v1/tickets/T-3001/reopen": () => {
      down = claim !== "reopened";
      claim = "reopened";
      return ok(summary());
    },
  });
  await page.goto("/fr/compte/reclamations/T-3001");
  await typeAndSend(page, frCatalog);
  const reopen = main(page).getByRole("button", { name: "Rouvrir la réclamation" });
  const box = main(page).getByLabel("Votre réponse");
  await reopen.click();
  await expect(main(page).getByText(frCatalog.claims.detail.error.title)).toBeVisible();
  await expect(box).toHaveValue(TYPED);
  await reopen.click();
  await expect(main(page).getByRole("button", { name: "Envoyer", exact: true })).toBeVisible();
  await expect(reopen).toHaveCount(0);
  await expect(box).toHaveValue(TYPED);
  expect(api.calls("POST /v1/tickets/T-3001/reopen")).toHaveLength(2);
});

test("C07 detail: a resolved claim is reopened with POST /v1/tickets/{ref}/reopen (no key, no body)", async ({
  page,
}) => {
  let reopened = false;
  const api = await fakeApi(page, {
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
  await page.goto("/fr/compte/reclamations/T-3001");
  await expect(main(page).getByLabel("Votre réponse")).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  await main(page).getByRole("button", { name: "Rouvrir la réclamation" }).click();
  await expect(main(page).getByLabel("Votre réponse")).toBeVisible();
  await expect(main(page).getByRole("button", { name: "Rouvrir la réclamation" })).toHaveCount(0);
  const [post] = api.calls("POST /v1/tickets/T-3001/reopen");
  expect(post?.key).toBeNull();
  expect(post?.body).toBeNull();
});

test("C07 detail: an archived claim is read-only: no reply, no reopen", async ({ page }) => {
  await fakeApi(page, { "GET /v1/tickets/T-3001": () => ok(detail({ state: "archived" })) });
  await page.goto("/fr/compte/reclamations/T-3001");
  await expect(main(page).getByText("Cette réclamation est archivée")).toBeVisible();
  await expect(main(page).getByLabel("Votre réponse")).toHaveCount(0);
  await expect(main(page).getByRole("button", { name: "Rouvrir la réclamation" })).toHaveCount(0);
});

test("EX10 C07 detail: a claim that is not hers (404) is not found, and a mock claim never shows", async ({
  page,
}) => {
  await fakeApi(page, {
    [`GET /v1/tickets/${MOCK_TICKET}`]: () => ({ status: 404, body: err("NOT_FOUND") }),
  });
  await page.goto(`/fr/compte/reclamations/${MOCK_TICKET}`);
  await expect(main(page).getByText("Réclamation introuvable")).toBeVisible();
  await expect(main(page).getByText("FG-5A1P-0006")).toHaveCount(0);
});

for (const locale of ["fr", "ar"] as const) {
  for (const [name, path] of [
    ["C06", `/${locale}/compte/reclamations`],
    ["C07 new", `/${locale}/compte/reclamations/nouvelle?commande=${ORDER}`],
    ["C07 detail", `/${locale}/compte/reclamations/T-3001`],
  ] as const) {
    test(`${name} (${locale}): axe and no horizontal scroll at 360 px`, async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 800 });
      await fakeApi(page, {
        "GET /v1/tickets": () => claims([summary()]),
        "GET /v1/tickets/T-3001": () => ok(detail()),
        "GET /v1/orders": () => orders(ORDER),
      });
      await page.goto(path);
      await expect(main(page).locator("h1, h2").first()).toBeVisible();
      await page.waitForLoadState("networkidle");
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page)).toEqual([]);
    });
  }
}

const SEND_NEW = "Envoyer la réclamation";

test("S1 C07 detail: the same reply sent twice, with a success between, is two requests with two keys", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    "GET /v1/tickets/T-3001": () => ok(detail()),
    "POST /v1/tickets/T-3001/messages": () => ({ status: 201, body: detail().messages[0] }),
  });
  await page.goto("/fr/compte/reclamations/T-3001");
  await page.waitForLoadState("networkidle");
  const box = main(page).getByLabel("Votre réponse");
  for (let i = 1; i <= 2; i += 1) {
    await box.fill("OK");
    await main(page).getByRole("button", { name: "Envoyer", exact: true }).click();
    await expect.poll(() => api.calls("POST /v1/tickets/T-3001/messages").length).toBe(i);
    await expect(box).toHaveValue("");
  }
  const [first, second] = api.calls("POST /v1/tickets/T-3001/messages");
  expect(first?.body).toEqual(second?.body);
  expect(first?.key).toMatch(/^[0-9a-f-]{36}$/);
  expect(second?.key).not.toBe(first?.key);
});

test("S1 RV-39 C07 detail: a reply lost then sent again keeps its key; another text gets a new key", async ({
  page,
}) => {
  let n = 0;
  const api = await fakeApi(page, {
    "GET /v1/tickets/T-3001": () => ok(detail()),
    "POST /v1/tickets/T-3001/messages": () =>
      ++n <= 2 ? "abort" : { status: 201, body: detail().messages[0] },
  });
  await page.goto("/fr/compte/reclamations/T-3001");
  await page.waitForLoadState("networkidle");
  const box = main(page).getByLabel("Votre réponse");
  const send = main(page).getByRole("button", { name: "Envoyer", exact: true });
  await box.fill("Un");
  await send.click();
  await expect(main(page).getByText("La demande n'a pas pu être envoyée.")).toBeVisible();
  await send.click();
  await expect.poll(() => api.calls("POST /v1/tickets/T-3001/messages").length).toBe(2);
  await box.fill("Deux");
  await send.click();
  await expect.poll(() => api.calls("POST /v1/tickets/T-3001/messages").length).toBe(3);
  const [a, b, c] = api.calls("POST /v1/tickets/T-3001/messages");
  expect(b?.key).toBe(a?.key);
  expect(c?.key).not.toBe(a?.key);
});

test("S4 RV-39 C07 new: a changed message or category after a lost answer is a new request with a new key", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    "GET /v1/orders": () => orders(ORDER),
    "POST /v1/tickets": () => "abort",
  });
  await page.goto(`/fr/compte/reclamations/nouvelle?commande=${ORDER}`);
  await page.waitForLoadState("networkidle");
  const send = () => page.getByRole("button", { name: SEND_NEW }).click();
  await subject(page, "damage");
  await page.getByLabel("Votre message").fill("Premier texte.");
  await send();
  await expect.poll(() => api.calls("POST /v1/tickets").length).toBe(1);
  await expect(main(page).getByText("La demande n'a pas pu être envoyée.")).toBeVisible();
  await page.getByLabel("Votre message").fill("Second texte.");
  await send();
  await expect.poll(() => api.calls("POST /v1/tickets").length).toBe(2);
  await subject(page, "loss");
  await send();
  await expect.poll(() => api.calls("POST /v1/tickets").length).toBe(3);
  const keys = api.calls("POST /v1/tickets").map((c) => c.key);
  expect(new Set(keys).size).toBe(3);
});

test("S2 C07 new: 1995 characters and 10 trailing newlines are over the cap as the API counts it: refused in the form", async ({
  page,
}) => {
  const api = await fakeApi(page, { "GET /v1/orders": () => orders(ORDER) });
  await page.goto(`/fr/compte/reclamations/nouvelle?commande=${ORDER}`);
  await page.waitForLoadState("networkidle");
  await subject(page, "damage");
  await page.getByLabel("Votre message").fill("x".repeat(1995) + "\n".repeat(10));
  await page.getByRole("button", { name: SEND_NEW }).click();
  await expect(
    main(page).getByText("Votre message est trop long : 2000 caractères au maximum."),
  ).toBeVisible();
  expect(api.calls("POST /v1/tickets")).toHaveLength(0);
});

test("S2 C07 new and reply: a server 400 maxLength on the message marks the field as too long", async ({
  page,
}) => {
  const tooLong = () => ({
    status: 400,
    body: err("VALIDATION_FAILED", [{ name: "message", reason: "maxLength" }]),
  });
  await fakeApi(page, {
    "GET /v1/orders": () => orders(ORDER),
    "POST /v1/tickets": tooLong,
    "GET /v1/tickets/T-3001": () => ok(detail()),
    "POST /v1/tickets/T-3001/messages": tooLong,
  });
  const text = "Votre message est trop long : 2000 caractères au maximum.";
  await page.goto(`/fr/compte/reclamations/nouvelle?commande=${ORDER}`);
  await page.waitForLoadState("networkidle");
  await subject(page, "damage");
  await page.getByLabel("Votre message").fill("Bonjour.");
  await page.getByRole("button", { name: SEND_NEW }).click();
  await expect(main(page).getByText(text)).toBeVisible();
  await expect(main(page).getByText("La demande a été refusée.")).toHaveCount(0);
  await page.goto("/fr/compte/reclamations/T-3001");
  await page.waitForLoadState("networkidle");
  await main(page).getByLabel("Votre réponse").fill("Bonjour.");
  await main(page).getByRole("button", { name: "Envoyer", exact: true }).click();
  await expect(main(page).getByText(text)).toBeVisible();
});

test("M4 C07: a 403 on a write shows the refusal text, never the network text", async ({
  page,
}) => {
  const denied = () => ({ status: 403, body: err("ACCESS_DENIED") });
  await fakeApi(page, {
    "GET /v1/orders": () => orders(ORDER),
    "POST /v1/tickets": denied,
    "GET /v1/tickets/T-3001": () => ok(detail()),
    "POST /v1/tickets/T-3001/messages": denied,
    "GET /v1/tickets/T-3002": () =>
      ok(
        detail({
          ref: "T-3002",
          state: "resolved",
          reopenable_until: "2027-01-01T09:00:00.000Z",
        }),
      ),
    "POST /v1/tickets/T-3002/reopen": denied,
  });
  const refused = main(page).getByText("La demande a été refusée.");
  const network = main(page).getByText("La demande n'a pas pu être envoyée.");
  await page.goto(`/fr/compte/reclamations/nouvelle?commande=${ORDER}`);
  await page.waitForLoadState("networkidle");
  await subject(page, "damage");
  await page.getByLabel("Votre message").fill("Bonjour.");
  await page.getByRole("button", { name: SEND_NEW }).click();
  await expect(refused).toBeVisible();
  await expect(network).toHaveCount(0);
  await page.goto("/fr/compte/reclamations/T-3001");
  await page.waitForLoadState("networkidle");
  await main(page).getByLabel("Votre réponse").fill("Bonjour.");
  await main(page).getByRole("button", { name: "Envoyer", exact: true }).click();
  await expect(refused).toBeVisible();
  await expect(network).toHaveCount(0);
  await page.goto("/fr/compte/reclamations/T-3002");
  await page.waitForLoadState("networkidle");
  await main(page).getByRole("button", { name: "Rouvrir la réclamation" }).click();
  await expect(refused).toBeVisible();
  await expect(network).toHaveCount(0);
});

test("M1 C07 detail: a reopen answered 200 for a claim that is not open says it was not closed", async ({
  page,
}) => {
  await fakeApi(page, {
    "GET /v1/tickets/T-3001": () =>
      ok(detail({ state: "resolved", reopenable_until: "2027-01-01T09:00:00.000Z" })),
    "POST /v1/tickets/T-3001/reopen": () => ok(summary({ state: "to_complete" })),
  });
  await page.goto("/fr/compte/reclamations/T-3001");
  await page.waitForLoadState("networkidle");
  await main(page).getByRole("button", { name: "Rouvrir la réclamation" }).click();
  await expect(main(page).getByText("Cette réclamation n'est plus close.")).toBeVisible();
});

/**
 * A 401 write leaves for sign-in once: the account guard replaces the route (soft) and the writer
 * does not navigate again. The helper runs the click, waits for the sign-in URL, then checks that no
 * second navigation to it follows.
 */
async function clickToSignIn(page: Page, click: () => Promise<void>, next: RegExp) {
  let arrivals = 0;
  const seen = (frame: { url(): string }) => {
    if (next.test(frame.url())) arrivals += 1;
  };
  page.on("framenavigated", seen);
  try {
    await click();
    await page.waitForURL(next);
    await page.waitForLoadState("load");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(500);
    expect(arrivals).toBe(1);
  } finally {
    page.off("framenavigated", seen);
  }
}

test("S4 EX10 C07: a 401 on a write sends the person to sign-in, the query of the form kept", async ({
  page,
}) => {
  const gone = () => ({ status: 401, body: err("AUTH_REQUIRED") });
  await fakeApi(page, {
    "GET /v1/orders": () => orders(ORDER),
    "POST /v1/tickets": gone,
    "GET /v1/tickets/T-3001": () => ok(detail()),
    "POST /v1/tickets/T-3001/messages": gone,
    "GET /v1/tickets/T-3002": () =>
      ok(
        detail({
          ref: "T-3002",
          state: "resolved",
          reopenable_until: "2027-01-01T09:00:00.000Z",
        }),
      ),
    "POST /v1/tickets/T-3002/reopen": gone,
  });
  // create: the path and its ?commande come back after sign-in
  await page.goto(`/fr/compte/reclamations/nouvelle?commande=${ORDER}`);
  await page.waitForLoadState("networkidle");
  await subject(page, "damage");
  await page.getByLabel("Votre message").fill("Bonjour.");
  await clickToSignIn(
    page,
    () => page.getByRole("button", { name: SEND_NEW }).click(),
    /\/fr\/connexion\?next=%2Fcompte%2Freclamations%2Fnouvelle/,
  );
  expect(new URL(page.url()).searchParams.get("next")).toBe(
    `/compte/reclamations/nouvelle?commande=${ORDER}`,
  );
  // reply
  await page.goto("/fr/compte/reclamations/T-3001");
  await page.waitForLoadState("networkidle");
  await main(page).getByLabel("Votre réponse").fill("Bonjour.");
  await clickToSignIn(
    page,
    () => main(page).getByRole("button", { name: "Envoyer", exact: true }).click(),
    /\/fr\/connexion\?next=%2Fcompte%2Freclamations%2FT-3001/,
  );
  // reopen
  await page.goto("/fr/compte/reclamations/T-3002");
  await page.waitForLoadState("networkidle");
  await main(page).getByRole("button", { name: "Rouvrir la réclamation" }).click();
  await page.waitForURL(/\/fr\/connexion\?next=%2Fcompte%2Freclamations%2FT-3002/);
});

const T48_NOW = new Date("2026-12-22T11:00:00Z");

for (const [locale, t] of [
  ["fr", frCatalog],
  ["ar", arCatalog],
  ["en", enCatalog],
] as const) {
  const texts = t.claims.new;
  test(`T48 R801 C07 new (${locale}): the date of the finding is asked for a damage or a loss only, and a late claim is refused clearly`, async ({
    page,
  }) => {
    let n = 0;
    await page.setViewportSize({ width: 360, height: 800 });
    await page.clock.setFixedTime(T48_NOW);
    const api = await fakeApi(page, {
      "GET /v1/orders": () => orders(ORDER),
      "POST /v1/tickets": () =>
        ++n === 1
          ? {
              status: 422,
              body: err("RULE_REFUSED", [{ name: "found_on", reason: "reportedLate" }]),
            }
          : { status: 201, body: { ref: "T-3005" } },
      "GET /v1/tickets/T-3005": () =>
        ok(detail({ ref: "T-3005", found_on: "2026-12-21", found_time: "14:20" })),
    });
    await page.goto(`/${locale}/compte/reclamations/nouvelle?commande=${ORDER}`);
    await expect(page.getByLabel(texts.message)).toBeVisible();
    await page.waitForLoadState("networkidle");
    const category = page.getByLabel(texts.category);
    const foundOn = page.getByLabel(texts.foundOn);
    const foundTime = page.getByLabel(texts.foundTime);
    const send = main(page).getByRole("button", { name: texts.submit, exact: true });
    await expect(foundOn).toHaveCount(0);
    for (const other of ["delay", "other"]) {
      await category.selectOption(other);
      await expect(foundOn).toHaveCount(0);
      await expect(foundTime).toHaveCount(0);
    }
    await category.selectOption("loss");
    await expect(foundOn).toBeVisible();
    await category.selectOption("damage");
    await expect(foundOn).toHaveAttribute("max", "2026-12-22");
    await expect(foundOn).toHaveAttribute("required", "");
    await expect(foundTime).not.toHaveAttribute("required", "");

    await page.getByLabel(texts.message).fill("Colis abîmé.");
    await send.click();
    await expect(main(page).getByText(texts.errors.foundOnRequired)).toBeVisible();
    await expect(foundOn).toBeFocused();
    await foundOn.fill("2026-12-25");
    await send.click();
    await expect(main(page).getByText(texts.errors.foundInFuture)).toBeVisible();
    expect(api.calls("POST /v1/tickets")).toHaveLength(0);

    await foundOn.fill("2026-12-01");
    await foundTime.fill("14:20");
    await send.click();
    const refusal = main(page).getByRole("alert").filter({ hasText: texts.reportedLate });
    await expect(refusal).toBeVisible();
    await expect(refusal.getByRole("link", { name: texts.contact })).toHaveAttribute(
      "href",
      `/${locale}/contact`,
    );
    await expect(main(page).getByText(texts.errors.reportedLate)).toBeVisible();
    await expect(foundOn).toHaveAttribute("aria-invalid", "true");
    await expect(foundOn).toBeFocused();
    await expect(main(page).getByText("SERVER TEXT")).toHaveCount(0);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page)).toEqual([]);

    await foundOn.fill("2026-12-21");
    await expect(refusal).toHaveCount(0);
    await expect(foundOn).not.toHaveAttribute("aria-invalid", "true");
    await send.click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/compte/reclamations/T-3005$`));
    const [first, second] = api.calls("POST /v1/tickets");
    expect(second?.body).toEqual({
      order_code: ORDER,
      category: "damage",
      found_on: "2026-12-21",
      found_time: "14:20",
      message: "Colis abîmé.",
    });
    expect(second?.key).not.toBe(first?.key);
    await expect(main(page).getByText(t.claims.detail.foundOn)).toBeVisible();
    await expect(main(page)).toContainText(/14\D+20/);
    expect(await noOverflow(page)).toBeLessThanOrEqual(0);
    expect(await axe(page)).toEqual([]);
  });
}

test("R801 R804: a claim of 72 h says 72 h; a new one takes the catalog's answer time", async ({
  page,
}) => {
  const terms = {
    quote_validity_minutes: 15,
    claim_report_delay_hours: 48,
    claim_answer_hours: 72,
    promise_express_hours: 12,
    promise_standard_days: 1,
  };
  await fakeApi(page, {
    "GET /v1/orders": () => orders(ORDER),
    "GET /v1/services": () => ok(catalog({ terms })),
    "GET /v1/tickets/T-3001": () => ok(detail({ report_delay_hours: 96, answer_hours: 24 })),
  });
  await page.goto("/fr/compte/reclamations/T-3001");
  await expect(main(page)).toContainText("dans les 96 h qui suivent");
  await expect(main(page)).toContainText("Sous 24 h");
  await page.goto(`/fr/compte/reclamations/nouvelle?commande=${ORDER}`);
  await expect(main(page)).toContainText("Sous 72 h");
  await expect(main(page)).toContainText("dans le délai prévu à la commande");
});

test("T48 R801 C07 detail: a claim with no date of finding has no such line", async ({ page }) => {
  await fakeApi(page, {
    "GET /v1/tickets/T-3001": () => ok(detail({ category: "delay", found_on: null })),
  });
  await page.goto("/fr/compte/reclamations/T-3001");
  await expect(main(page).getByText("Le colis est arrivé cabossé.")).toBeVisible();
  await expect(main(page).getByText("Constaté le")).toHaveCount(0);
});
