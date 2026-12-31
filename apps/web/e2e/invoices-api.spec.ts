import { type Page, type Route } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { expect, test } from "./contract";
import { NOTIFICATIONS, apiError, uuid } from "./contract-fixtures";
import { catalog } from "./funnel-api";
import { VIEWPORTS, axe, checkPage, noOverflow } from "./helpers";

/**
 * RC4 (ESP-05, EX09): the invoices of a customer (C04, C05) and of a company (/pro/factures) on the API
 * adapter. Every /v1 call is answered here with page.route: no API runs. Fake names, amounts and codes.
 */

type S = components["schemas"];
type Summary = S["InvoiceSummary"];
type Detail = S["InvoiceDetail"];
type Line = S["InvoiceLine"];

/** 22 December 2026, 10:30 in Tunis. */
const NOW = new Date("2026-12-22T09:30:00Z");
const ACCOUNT = uuid(1);

const numberOf = (n: number) => `FAC-2026-${String(n).padStart(7, "0")}`;
const codeOf = (n: number) => `FG-${String(1000 + n)}-TEST`;
const NOTE = "AV-2026-0000001";

const line = (n: number): Line => ({
  order_id: uuid(2000 + n),
  tracking_number: codeOf(n),
  kind: "freight",
  parcel_index: null,
  service: "express",
  net_millimes: 9_500,
  discount_millimes: null,
  vat_rate: null,
});

/** An invoice of `orders` orders, `n` days before the newest one. */
function invoice(n: number, over: Partial<Summary> = {}, orders = 1): Detail {
  const total = over.total_millimes ?? 9_500 * orders;
  return {
    id: uuid(4000 + n),
    number: numberOf(n),
    issued_at: new Date(Date.parse("2026-12-20T10:00:00Z") - n * 3_600_000 * 24).toISOString(),
    customer_id: ACCOUNT,
    net_millimes: total,
    vat_millimes: null,
    stamp_millimes: null,
    total_millimes: total,
    due_millimes: total,
    status: "unpaid",
    credit_notes: [],
    ...over,
    buyer: { name: "Boutique Test", address: "5 Rue A, Tunis", tax_number: "0000000/A/M/000" },
    lines: Array.from({ length: orders }, (_, i) => line(n * 100 + i)),
  };
}

const paid = (n: number) => invoice(n, { status: "paid", due_millimes: 0 });
const corrected = (n: number) =>
  invoice(n, {
    status: "partial",
    due_millimes: 4_000,
    credit_notes: [
      {
        id: uuid(5001),
        number: NOTE,
        issued_at: "2026-12-21T09:00:00.000Z",
        total_millimes: 2_000,
      },
    ],
  });
/** MER2: November's invoice, past its due date, of 7 orders. */
const monthly = (n: number) =>
  invoice(
    n,
    {
      issued_at: "2026-12-01T07:00:00.000Z",
      period: "2026-11",
      due_on: "2026-12-15",
      overdue: true,
    },
    7,
  );

const summaryOf = ({ buyer: _buyer, lines: _lines, ...summary }: Detail): Summary => summary;

type Options = {
  kind?: "customer" | "merchant";
  role?: "admin" | "user";
  invoices?: Detail[];
  locale?: "fr" | "ar" | "en";
};

async function fakeApi(
  page: Page,
  { kind = "customer", role = "admin", invoices = [], locale = "fr" }: Options = {},
) {
  const merchant = kind === "merchant";
  const state = {
    calls: [] as { method: string; path: string; search: URLSearchParams; body: unknown }[],
    /** Answers to give first, per "METHOD path". `gate` holds the answer until it resolves. */
    next: new Map<string, { status: number; body?: unknown; gate?: Promise<void> }[]>(),
    unexpected: [] as string[],
  };
  await page.clock.setFixedTime(NOW);
  await page.addInitScript(
    (session) => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem("fg.mock.session", JSON.stringify(session));
    },
    {
      accountId: ACCOUNT,
      userId: ACCOUNT,
      role: merchant ? role : null,
      kind,
      contract: merchant ? "validated" : null,
      phoneVerified: true,
      maskedPhone: "+216 20 ••• 011",
    },
  );

  const answer = (method: string, url: URL): { status: number; body?: unknown } => {
    const path = url.pathname;
    const ok = (body: unknown) => ({ status: 200, body });
    if (method === "GET" && path === "/v1/me")
      return ok({
        account_id: ACCOUNT,
        user_id: ACCOUNT,
        kind,
        role: merchant ? role : null,
        contract: merchant ? "validated" : null,
        phone_verified: true,
        email_verified: false,
        password_set: true,
        name: merchant ? "Boutique Test" : "Nour Test",
        phone: "+21620000011",
        email: null,
        google: false,
        locale,
        notifications: NOTIFICATIONS,
        suspended: false,
      });
    if (method === "DELETE" && path === "/v1/me")
      return {
        status: 409,
        body: {
          error: {
            code: "STATE_CONFLICT",
            message: "x",
            fields: [{ name: "amount_due", reason: "amountDue" }],
            trace_id: "tr-rc4",
          },
        },
      };
    // CMD-11: the home also asks whether a recurring order waits.
    if (path === "/v1/recurring-orders") return ok({ items: [] });
    if (path === "/v1/me/balance") {
      const due = invoices.reduce((sum, i) => sum + i.due_millimes, 0);
      return ok({ amount_due_millimes: due, return_balance_millimes: 0 });
    }
    if (path === "/v1/orders") return ok({ items: [], next_cursor: null });
    if (path === "/v1/services") return ok(catalog());
    if (path === "/v1/invoices") {
      const q = url.searchParams;
      // As the API: from and to are Africa/Tunis dates (UTC+1).
      const day = (iso: string) => new Date(Date.parse(iso) + 3_600_000).toISOString().slice(0, 10);
      const status = q.getAll("status");
      const rows = invoices
        .filter(
          (i) =>
            (!q.get("number") || i.number === q.get("number")) &&
            (status.length === 0 || status.includes(i.status)) &&
            (!q.get("from") || day(i.issued_at) >= q.get("from")!) &&
            (!q.get("to") || day(i.issued_at) <= q.get("to")!),
        )
        .sort((a, b) => b.issued_at.localeCompare(a.issued_at));
      const start = Number(q.get("cursor") ?? "0");
      const end = start + Number(q.get("limit") ?? "100");
      return ok({
        items: rows.slice(start, end).map(summaryOf),
        next_cursor: end < rows.length ? String(end) : null,
      });
    }
    const found = invoices.find((i) => path === `/v1/invoices/${i.id}`);
    if (found) return ok(found);
    return { status: 501 };
  };

  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const key = `${method} ${url.pathname}`;
    const raw = request.postData();
    state.calls.push({
      method,
      path: url.pathname,
      search: url.searchParams,
      body: raw ? JSON.parse(raw) : null,
    });
    if (key === "POST /v1/tickets") {
      return route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ ref: "T-3001" } satisfies S["TicketCreated"]),
      });
    }
    const queued = state.next.get(key)?.shift();
    if (queued?.gate) await queued.gate;
    const reply = queued && queued.status !== 200 ? queued : answer(method, url);
    if (reply.status === 501) state.unexpected.push(key);
    return route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
    });
  });

  return {
    state,
    calls: (path: string) => state.calls.filter((c) => c.path === path),
    /** Every call on an invoice route. */
    invoiceCalls: () => state.calls.filter((c) => c.path.startsWith("/v1/invoices")),
    /** The list calls of the page itself (not the one that adds up what is due). */
    lists: () =>
      state.calls.filter((c) => c.path === "/v1/invoices" && c.search.get("limit") === "25"),
  };
}

const main = (page: Page) => page.getByRole("main");
const rows = (page: Page) => main(page).getByRole("table").locator("tbody tr");
const nav = (page: Page) => page.getByRole("navigation");
const view = (page: Page, number: string) =>
  main(page).getByRole("link", { name: `Voir ${number}`, exact: true });
/** The amount of the invoices to pay, above the list. */
const dueTile = (page: Page) =>
  main(page).getByText("Factures à régler", { exact: true }).locator("..");

test("T02 ESP-05: a customer reads what is due, the list, an invoice, its PDFs and credit note", async ({
  page,
}) => {
  const open = corrected(1);
  const settled = paid(2);
  const api = await fakeApi(page, { invoices: [open, settled] });
  await page.goto("/fr/compte");
  await main(page).getByRole("link", { name: "Voir mes factures" }).click();
  await expect(page).toHaveURL("/fr/compte/factures");
  // The invoice, its credit note under it, the older invoice.
  await expect(rows(page)).toHaveCount(3);
  await expect(main(page)).toContainText(/4,000\sTND/);

  await view(page, open.number).click();
  await expect(main(page).getByRole("link", { name: "Télécharger la facture" })).toHaveAttribute(
    "href",
    `/v1/invoices/${open.id}/pdf?lang=fr`,
  );
  // 2,000 credited and nothing paid beyond: 4,000 due of 7,500 left, so a receipt exists.
  await expect(main(page).getByRole("link", { name: "Télécharger le reçu" })).toHaveAttribute(
    "href",
    `/v1/invoices/${open.id}/receipt?lang=fr`,
  );
  await expect(main(page).locator(`a[href="/fr/compte/commandes/${codeOf(100)}"]`)).toHaveCount(2);
  await expect(main(page).getByRole("link", { name: "Contester cette facture" })).toHaveAttribute(
    "href",
    `/fr/compte/reclamations/nouvelle?facture=${open.number}`,
  );

  await main(page)
    .getByRole("link", { name: /Corrigée par l'avoir/ })
    .click();
  await expect(main(page).getByRole("link", { name: "Télécharger l'avoir" })).toHaveAttribute(
    "href",
    `/v1/credit-notes/${uuid(5001)}/pdf?lang=fr`,
  );
  await main(page)
    .getByRole("link", { name: /Cet avoir corrige/ })
    .click();
  await expect(page).toHaveURL(`/fr/compte/factures/${open.number}`);
  expect(api.state.unexpected).toEqual([]);
});

for (const [locale, freight, night, rain, discount] of [
  ["fr", "Livraison Express", "Majoration nuit", "Majoration pluie", "Remise"],
  ["ar", null, "رسوم إضافية: الليل", "رسوم إضافية: المطر", "تخفيض"],
  ["en", null, "Night surcharge", "Rain surcharge", "Discount"],
] as const) {
  test(`R207 R602: C05 in ${locale} shows the transport, each surcharge by name, then the discount`, async ({
    page,
  }) => {
    const named = invoice(1, { total_millimes: 9_500 });
    named.lines[0] = {
      ...named.lines[0]!,
      discount_millimes: 500,
      surcharges: [
        { code: "night", millimes: 1_100 },
        { code: "rain", millimes: 800 },
      ],
    };
    // Issued before the names were kept: one row, as before.
    const old = invoice(2);
    await fakeApi(page, { locale, invoices: [named, old] });
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/${locale}/compte/factures/${named.number}`);
    await expect(rows(page)).toHaveCount(4);
    // 9,500 net + 0,500 discount - 1,900 of surcharges.
    if (freight) await expect(rows(page).nth(0)).toContainText(freight);
    await expect(rows(page).nth(0)).toContainText(/8[.,]100/);
    await expect(rows(page).nth(1)).toContainText(night);
    await expect(rows(page).nth(1)).toContainText(/1[.,]100/);
    await expect(rows(page).nth(2)).toContainText(rain);
    await expect(rows(page).nth(2)).toContainText(/0[.,]800/);
    await expect(rows(page).nth(3)).toContainText(discount);
    await expect(rows(page).nth(3)).toContainText(/-0[.,]500/);
    await expect(main(page)).toContainText(/9[.,]500/);
    expect(await noOverflow(page), "horizontal overflow in px").toBeLessThanOrEqual(0);
    expect(await axe(page), "axe violations").toEqual([]);

    await page.goto(`/${locale}/compte/factures/${old.number}`);
    await expect(main(page)).toContainText(old.number);
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).nth(0)).toContainText(/9[.,]500/);
  });
}

test("T02 ESP-05: an unpaid invoice has no receipt", async ({ page }) => {
  const open = invoice(1);
  await fakeApi(page, { invoices: [open] });
  await page.goto(`/fr/compte/factures/${open.number}`);
  await expect(main(page).getByRole("link", { name: "Télécharger la facture" })).toBeVisible();
  await expect(main(page).getByRole("link", { name: "Télécharger le reçu" })).toHaveCount(0);
});

test("T37: an amount due refuses the closing and leads to the invoices page", async ({ page }) => {
  await fakeApi(page, { invoices: [invoice(1)] });
  await page.goto("/fr/compte/profil");
  await main(page).getByRole("button", { name: "Fermer mon compte" }).click();
  await page.getByRole("dialog").getByLabel("Votre mot de passe").fill("nouveau-mdp-1");
  await page.getByRole("button", { name: "Oui, fermer mon compte" }).click();
  await page.getByRole("dialog").getByRole("link", { name: "Voir mes factures" }).click();
  await expect(page).toHaveURL("/fr/compte/factures");
  await expect(view(page, numberOf(1))).toBeVisible();
});

test("EX09: a company admin reads what is due over every page, and one page of invoices", async ({
  page,
}) => {
  // 130 invoices of 1,000 each: two pages of the amount due, six of the list.
  const many = Array.from({ length: 130 }, (_, i) => invoice(i + 1, { total_millimes: 1_000 }));
  const api = await fakeApi(page, { kind: "merchant", invoices: many });
  await page.goto("/fr/pro/factures");
  await expect(nav(page).getByRole("link", { name: "Factures" })).toHaveAttribute(
    "href",
    "/fr/pro/factures",
  );
  await expect(nav(page).getByRole("link", { name: "Factures" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(dueTile(page)).toContainText(/130,000\sTND/);
  await expect(rows(page)).toHaveCount(25);
  await expect(main(page).getByRole("status")).toHaveText("25 factures affichées");
  await expect(view(page, numberOf(1))).toHaveAttribute("href", `/fr/pro/factures/${numberOf(1)}`);
  // A company has no /v1/me/balance.
  expect(api.calls("/v1/me/balance")).toEqual([]);

  const more = main(page).getByRole("button", { name: "Afficher plus" });
  await more.click();
  await expect(rows(page)).toHaveCount(50);
  await expect(main(page).getByRole("status")).toHaveText("50 factures affichées");
  await expect(more).toBeFocused();
  expect(api.lists()[1]!.search.get("cursor")).toBe("25");
  expect(api.state.unexpected).toEqual([]);
});

test("EX09: a failed 'more' keeps the rows and retries; the last page takes the focus", async ({
  page,
}) => {
  const many = Array.from({ length: 30 }, (_, i) => invoice(i + 1));
  const api = await fakeApi(page, { kind: "merchant", invoices: many });
  await page.goto("/fr/pro/factures");
  await expect(rows(page)).toHaveCount(25);
  api.state.next.set("GET /v1/invoices", [{ status: 500, body: apiError(500) }]);
  await main(page).getByRole("button", { name: "Afficher plus" }).click();
  await expect(main(page).getByRole("alert")).toHaveText("La suite n'a pas pu être chargée.");
  await expect(rows(page)).toHaveCount(25);
  await main(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(rows(page)).toHaveCount(30);
  await expect(main(page).getByRole("button", { name: "Afficher plus" })).toHaveCount(0);
  await expect(view(page, numberOf(26))).toBeFocused();
});

test("EX09: an amount due that cannot be read whole is an error, not a part of it", async ({
  page,
}) => {
  const many = Array.from({ length: 130 }, (_, i) => invoice(i + 1, { total_millimes: 1_000 }));
  const api = await fakeApi(page, { kind: "merchant", invoices: many });
  // The tile's second page fails; the list and the tile's first page answer.
  await page.route("**/v1/invoices?*cursor=100*", (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify(apiError(500)),
    }),
  );
  await page.goto("/fr/pro/factures");
  await expect(main(page)).toContainText("La somme à régler n'a pas pu être calculée.");
  await expect(main(page)).not.toContainText(/100,000\sTND/);
  await expect(rows(page)).toHaveCount(25);
  await page.unroute("**/v1/invoices?*cursor=100*");
  await main(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(dueTile(page)).toContainText(/130,000\sTND/);
  expect(api.state.unexpected).toEqual([]);
});

test("EX09: the month is in the URL, and a late answer of another month changes nothing", async ({
  page,
}) => {
  const many = Array.from({ length: 30 }, (_, i) => invoice(i + 1));
  // 30 November 23:30 UTC is already December in Tunis.
  const edge = invoice(90, { issued_at: "2026-11-30T23:30:00.000Z" });
  const october = invoice(91, { issued_at: "2026-10-15T09:00:00.000Z" });
  const api = await fakeApi(page, { kind: "merchant", invoices: [...many, edge, october] });
  await page.goto("/fr/pro/factures");
  await expect(rows(page)).toHaveCount(25);
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  api.state.next.set("GET /v1/invoices", [{ status: 200, gate }]);
  await main(page).getByRole("button", { name: "Afficher plus" }).click();
  await expect.poll(() => api.lists().length).toBe(2);
  const month = main(page).getByRole("combobox", { name: "Émises en" });
  await month.selectOption("2026-10");
  await expect(page).toHaveURL("/fr/pro/factures?mois=2026-10");
  await expect(rows(page)).toHaveCount(1);
  const asked = api.lists().at(-1)!.search;
  expect([asked.get("from"), asked.get("to")]).toEqual(["2026-10-01", "2026-10-31"]);
  const late = page.waitForResponse((r) => r.url().includes("cursor=25"));
  release();
  await (await late).finished();
  // Two frames, so that React has handled the answer before the rows are counted.
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  await expect(rows(page)).toHaveCount(1);
  await expect(view(page, october.number)).toBeVisible();

  // A shared link shows the same month.
  await page.goto("/fr/pro/factures?mois=2026-12");
  await expect(month).toHaveValue("2026-12");
  await expect(rows(page)).toHaveCount(19 + 1);
  await month.selectOption("2026-09");
  await expect(
    main(page).getByRole("heading", { name: "Aucune facture émise ce mois-là" }),
  ).toBeVisible();
  await month.selectOption("");
  await expect(page).toHaveURL("/fr/pro/factures");
  await expect(rows(page)).toHaveCount(25);
});

test("EX09: a company with no invoice is told so", async ({ page }) => {
  await fakeApi(page, { kind: "merchant" });
  await page.goto("/fr/pro/factures");
  await expect(
    main(page).getByRole("heading", { name: "Aucune facture pour le moment" }),
  ).toBeVisible();
  await expect(main(page)).toContainText("Aucune facture à régler");
});

test("EX09: a monthly invoice is late, shows its month and counts its orders", async ({ page }) => {
  const bill = monthly(3);
  const credited = corrected(1);
  await fakeApi(page, { kind: "merchant", invoices: [credited, bill] });
  await page.goto("/fr/pro/factures");
  // The credit note right under its invoice.
  await expect(rows(page).nth(1)).toContainText(NOTE);
  await expect(rows(page).nth(2)).toContainText("Facture mensuelle, novembre 2026");
  await expect(rows(page).nth(2)).toContainText("En retard");
  // The filter is the month of issue: November's invoice leaves in December, and the empty month says so.
  await page.goto("/fr/pro/factures?mois=2026-11");
  await expect(main(page)).toContainText("La facture d'un mois est émise après la fin de ce mois.");
  await page.goto("/fr/pro/factures?mois=2026-12");
  await expect(rows(page).nth(2)).toContainText("Facture mensuelle, novembre 2026");
  await view(page, bill.number).click();
  await expect(main(page)).toContainText("Mois facturé");
  await expect(main(page)).toContainText("novembre 2026");
  await expect(main(page)).toContainText("Échéance");
  await expect(main(page)).toContainText("En retard");
  await expect(main(page)).toContainText("7 commandes");
  const orderLinks = main(page).getByRole("table").locator('a[href^="/fr/pro/commandes/"]');
  await expect(orderLinks).toHaveCount(7);
  await expect(main(page).locator('a[href*="/compte"]')).toHaveCount(0);
  await expect(main(page)).toContainText("[TVA]");
  await expect(main(page)).toContainText("[TIMBRE]");
  await expect(main(page).getByRole("link", { name: "Factures et reçus" })).toHaveAttribute(
    "href",
    "/fr/pro/factures",
  );

  await page.goto(`/fr/pro/factures/${NOTE}`);
  await expect(main(page).getByRole("link", { name: /Cet avoir corrige/ })).toHaveAttribute(
    "href",
    `/fr/pro/factures/${credited.number}`,
  );
});

test("EX09: another company's number answers like an unknown one", async ({ page }) => {
  await fakeApi(page, { kind: "merchant", invoices: [invoice(1)] });
  await page.goto("/fr/pro/factures/FAC-2026-0999999");
  await expect(main(page).getByRole("heading", { name: "Facture introuvable" })).toBeVisible();
  await expect(main(page)).toContainText("Cette facture n'existe pas dans votre entreprise.");
});

test("EX09: a monthly invoice is contested with a number typed from it", async ({ page }) => {
  const bill = monthly(3);
  const api = await fakeApi(page, { kind: "merchant", invoices: [bill] });
  await page.goto(`/fr/pro/factures/${bill.number}`);
  await main(page).getByRole("link", { name: "Contester cette facture" }).click();
  await expect(page).toHaveURL(`/fr/pro/reclamations/nouvelle?facture=${bill.number}`);
  await expect(main(page)).toContainText(`Vous contestez la facture ${bill.number}.`);
  await expect(main(page).getByRole("radio")).toHaveCount(0);
  await expect(main(page).getByRole("combobox", { name: "Sujet" })).toHaveValue("billing");
  const field = main(page).getByRole("textbox", { name: "Numéro de suivi" });
  const send = main(page).getByRole("button", { name: "Envoyer la réclamation" });
  await main(page).getByRole("textbox", { name: "Votre message" }).fill("Montant à vérifier.");
  await field.fill("FG-9Z9Z-9Z9Z");
  await send.click();
  await expect(main(page)).toContainText("Ce numéro ne figure pas sur cette facture.");
  await expect(field).toBeFocused();
  expect(api.calls("/v1/tickets")).toEqual([]);
  await field.fill(codeOf(302).toLowerCase());
  await send.click();
  await expect.poll(() => api.calls("/v1/tickets").length).toBe(1);
  expect(api.calls("/v1/tickets")[0]!.body).toEqual({
    order_code: codeOf(302),
    category: "billing",
    message: "Montant à vérifier.",
  });
  expect(api.calls("/v1/orders")).toEqual([]);
});

test("EX09: an invoice of one order preselects it in the claim", async ({ page }) => {
  const one = invoice(1);
  await fakeApi(page, { kind: "merchant", invoices: [one] });
  await page.goto(`/fr/pro/reclamations/nouvelle?facture=${one.number}`);
  await expect(main(page).locator("form")).toContainText(codeOf(100));
  await expect(main(page).getByRole("textbox", { name: "Numéro de suivi" })).toHaveCount(0);
});

test("EX09: a company user has no entry, reads a notice, and no invoice is asked for", async ({
  page,
}) => {
  const bill = monthly(3);
  const api = await fakeApi(page, { kind: "merchant", role: "user", invoices: [bill] });
  for (const path of ["/fr/pro/factures", `/fr/pro/factures/${bill.number}`]) {
    await page.goto(path);
    await expect(main(page)).toContainText(
      "Les factures sont réservées à un administrateur de votre entreprise.",
    );
    await expect(nav(page).getByRole("link", { name: "Commandes", exact: true })).toBeVisible();
    for (const name of ["Factures", "Paiements à la livraison", "Relevés"])
      await expect(nav(page).getByRole("link", { name })).toHaveCount(0);
  }
  await page.goto(`/fr/pro/reclamations/nouvelle?facture=${bill.number}`);
  await expect(main(page).getByRole("textbox", { name: "Numéro de suivi" })).toBeVisible();
  await expect(main(page)).not.toContainText(bill.number);
  await page.waitForLoadState("networkidle");
  expect(api.invoiceCalls()).toEqual([]);
});

const PAGES = [
  { name: "c04", kind: "customer", path: "compte/factures", ready: numberOf(3) },
  { name: "c05", kind: "customer", path: `compte/factures/${numberOf(3)}`, ready: codeOf(300) },
  { name: "pro-factures", kind: "merchant", path: "pro/factures", ready: numberOf(3) },
  {
    name: "pro-facture",
    kind: "merchant",
    path: `pro/factures/${numberOf(3)}`,
    ready: codeOf(300),
  },
] as const;
const ALL_LOCALES = [
  { code: "fr", dir: "ltr" },
  { code: "ar", dir: "rtl" },
  { code: "en", dir: "ltr" },
] as const;

for (const locale of ALL_LOCALES) {
  for (const viewport of VIEWPORTS) {
    for (const { name, kind, path, ready } of PAGES) {
      test(`EX09 T02 ${name} ${locale.code} ${viewport.width}px`, async ({ page }) => {
        await page.setViewportSize(viewport);
        await fakeApi(page, {
          kind,
          locale: locale.code,
          invoices: [corrected(1), monthly(3), paid(4)],
        });
        await page.goto(`/${locale.code}/${path}`);
        await expect(main(page).getByText(ready).first()).toBeVisible();
        await expect(main(page).locator("[aria-busy='true']")).toHaveCount(0);
        await checkPage(page, locale, `${name}-${locale.code}-${viewport.width}`);
      });
    }
  }
}

/** Beside the space nav, the company's list never scrolls sideways (768 to 1440 px). */
test("EX09: the company's table fits from 768 to 1440 px in three languages", async ({ page }) => {
  await fakeApi(page, { kind: "merchant", invoices: [corrected(1), monthly(3), paid(4)] });
  for (const locale of ALL_LOCALES) {
    await page.goto(`/${locale.code}/pro/factures`);
    await expect(main(page).getByText(numberOf(3)).first()).toBeVisible();
    for (const width of [768, 900, 1024, 1100, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const over = await main(page)
        .getByRole("region")
        .evaluate((region) => region.scrollWidth - region.clientWidth);
      expect(over, `${locale.code} ${width}px`).toBeLessThanOrEqual(0);
    }
  }
});
