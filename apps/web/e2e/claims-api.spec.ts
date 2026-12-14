import { expect, test, type Page, type Route } from "@playwright/test";
import type { components, ErrorBody, ErrorCode } from "@fastgo/contract";
import { axe, noOverflow } from "./helpers";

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
    },
    {
      id: "0b6f7f0e-1111-4222-8333-000000000002",
      author: "staff",
      body: "Nous regardons cela.",
      created_at: "2026-12-01T10:00:00.000Z",
    },
  ],
  reopenable_until: null,
  ...over,
});
const order = (code: string, service: Order["service"] = "express") =>
  ({
    id: `0b6f7f0e-1111-4222-8333-${code.replace(/\D/g, "").padEnd(12, "0")}`,
    tracking_number: code,
    service,
    created_at: "2026-11-30T08:00:00.000Z",
  }) as Order;

async function fakeApi(page: Page, on: Record<string, Handler> = {}) {
  const state = { calls: [] as Call[], unexpected: [] as string[] };
  await page.addInitScript((mockTicket) => {
    localStorage.setItem(
      "fg.mock.session",
      JSON.stringify({
        accountId: "acc-customer",
        userId: "acc-customer",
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
          ownerAccountId: "acc-customer",
          openedBy: "acc-customer",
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
    const handler = on[key] ?? (key === "GET /v1/me" ? () => ok(ME) : undefined);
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
  account_id: "acc-customer",
  user_id: "acc-customer",
  kind: "customer",
  role: null,
  contract: null,
  phone_verified: true,
  name: "Nour Hamdi",
  phone: "+21655123456",
  email: null,
  google: false,
  locale: "fr",
  notifications: { sms: true, email: false, offers: false },
};

const main = (page: Page) => page.locator("main");
const ok = (body: unknown): Reply => ({ status: 200, body });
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
      ok([summary({ ref: "T-3002", state: "to_complete" }), summary({ ref: "T-3001" })]),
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
    "GET /v1/tickets": () => (++n === 1 ? { status: 500, body: err("INTERNAL_ERROR") } : ok([])),
  });
  await page.goto("/fr/compte/reclamations");
  await expect(main(page).getByText("Les réclamations n'ont pas pu être chargées.")).toBeVisible();
  await expect(main(page).getByText("SERVER TEXT")).toHaveCount(0);
  await main(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(main(page).getByText("Aucune réclamation")).toBeVisible();
  await expect(main(page).getByText(MOCK_TICKET)).toHaveCount(0);
});

test("C06: a 401 sends the person to sign-in and back", async ({ page }) => {
  await fakeApi(page, { "GET /v1/tickets": () => ({ status: 401, body: err("AUTH_REQUIRED") }) });
  await page.goto("/fr/compte/reclamations");
  await page.waitForURL(/\/fr\/connexion\?next=%2Fcompte%2Freclamations/);
});

test("C07 new: the form has no attachment picker, sends the contract body with a key, and opens the claim", async ({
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
  await expect(main(page).getByRole("button", { name: "Ajouter des pièces jointes" })).toHaveCount(
    0,
  );
  await expect(page.locator('input[type="file"]')).toHaveCount(0);
  await expect(main(page).getByText("Facture")).toHaveCount(0);
  // RV-28: the API gives no declared value, so the rules block neither shows one nor the flat cap.
  await expect(main(page).getByText("Valeur déclarée de la commande")).toHaveCount(0);
  await expect(main(page).getByText("Sans valeur déclarée")).toHaveCount(0);
  await expect(main(page).getByText("dans les 48 h qui suivent")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.getByLabel("Sujet").selectOption("damage");
  await page.getByLabel("Votre message").fill("Le colis est arrivé cabossé.");
  await page.getByRole("button", { name: "Envoyer la réclamation" }).click();
  await expect(page).toHaveURL(/reclamations\/T-3005$/);
  await expect(main(page).getByText("Le colis est arrivé cabossé.")).toBeVisible();
  expect(created).toBe(true);
  const [post] = api.calls("POST /v1/tickets");
  expect(post?.body).toEqual({
    order_code: ORDER,
    category: "damage",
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
  await page.getByLabel("Sujet").selectOption("loss");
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
  await page.getByLabel("Sujet").selectOption("damage");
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
  await page.getByLabel("Sujet").selectOption("damage");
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

test("T30 C07 detail: the thread, no attachment and no invoice, reply sends the message alone", async ({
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
  await expect(main(page).getByRole("button", { name: "Ajouter des pièces jointes" })).toHaveCount(
    0,
  );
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

for (const [name, path] of [
  ["C06", "/fr/compte/reclamations"],
  ["C07 new", `/fr/compte/reclamations/nouvelle?commande=${ORDER}`],
  ["C07 detail", "/fr/compte/reclamations/T-3001"],
] as const) {
  test(`${name}: axe and no horizontal scroll at 360 px`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await fakeApi(page, {
      "GET /v1/tickets": () => ok([summary()]),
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
