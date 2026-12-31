import { readFileSync } from "node:fs";
import { type Page, type Route } from "@playwright/test";
import arMessages from "@fastgo/i18n/ar";
import enMessages from "@fastgo/i18n/en";
import frMessages from "@fastgo/i18n/fr";
import type { components } from "@fastgo/contract";
import { expect, test } from "./contract";
import { NOTIFICATIONS, apiError, uuid } from "./contract-fixtures";
import { catalog, ZONES, funnelReply } from "./funnel-api";
import { LOCALES, MORNING, VIEWPORTS, checkPage, leavesOnce } from "./helpers";

/**
 * MER7 (PRO-02, PRO-04, PRO-05, P01): the merchant space on the API adapter. Every /v1 call is
 * answered here with page.route: no API runs. Fake names, amounts and codes.
 */

type S = components["schemas"];
type Reply = { status: number; body?: unknown };
type Call = { method: string; path: string; query: string; body: string; key: string | null };

const COMPANY = uuid(1);
const PAYOUT = uuid(70);
const OLD_PAYOUT = uuid(71);
const INVOICE = uuid(90);

/** The heading is checked in the three languages. */
const ALL_LOCALES = [...LOCALES, { code: "en", dir: "ltr" }] as const;
const COMPANY_NAME = "Comptoir-Fictif-des-Essais-et-des-Exemples";

const err = (status: number, fields: { name: string; reason: string }[] = []) => {
  const body = apiError(status, fields);
  body.error.message = "SERVER TEXT, never shown";
  return body;
};

const DASHBOARD: S["MerchantDashboard"] = {
  generated_at: "2026-11-04T08:00:00Z",
  parcels: { in_progress: 17, to_collect_today: 4, delivery_failed: 2 },
  deliveries_by_day: Array.from({ length: 14 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 9, 22 + i)).toISOString().slice(0, 10),
    delivered: i === 9 ? 12 : i,
  })),
  results_30d: { delivered: 9, returned: 3 },
  return_reasons: [
    { reason_code: "recipientAbsent", count: 2 },
    { reason_code: "other", count: 1 },
  ],
  cod: {
    next_payout_on: "2026-11-10",
    to_prepare_millimes: 200_000,
    to_transfer_millimes: 50_500,
    with_drivers_millimes: 33_000,
    collected_week_millimes: 283_500,
  },
};

const BALANCE: S["CreditBalance"] = {
  company_id: COMPANY,
  credit_limit_millimes: 500_000,
  payment_terms_days: 30,
  outstanding_millimes: 123_400,
  open_orders_millimes: 23_400,
  unbilled_millimes: 40_000,
  invoiced_due_millimes: 60_000,
  available_millimes: 376_600,
  overdue_invoices: 0,
  account_payment: "allowed",
};

const LINES: S["CodPayoutLine"][] = [
  {
    parcel_id: uuid(701),
    barcode: "FG-7K4M-2QXP-1",
    tracking_number: "FG-7K4M-2QXP",
    recipient_name: "Amel Exemple",
    delivered_at: "2026-11-03T23:30:00Z",
    cod_millimes: 48_500,
    collected_millimes: 48_500,
    fee_millimes: 1_000,
  },
  {
    parcel_id: uuid(702),
    barcode: "FG-3WNA-9TZD-1",
    tracking_number: "FG-3WNA-9TZD",
    recipient_name: null,
    delivered_at: "2026-11-05T10:00:00Z",
    cod_millimes: 120_000,
    collected_millimes: 110_001,
    fee_millimes: 0,
  },
];

const summary = (over: Partial<S["CodPayoutSummary"]> = {}): S["CodPayoutSummary"] => ({
  id: PAYOUT,
  company_id: COMPANY,
  company_name: "Société Exemple",
  payout_on: "2026-11-10",
  period_from: "2026-11-03",
  period_to: "2026-11-09",
  status: "prepared",
  parcel_count: 2,
  collected_millimes: 158_501,
  fees_millimes: 1_000,
  deducted_millimes: 7_001,
  net_millimes: 150_500,
  prepared_at: "2026-11-10T08:00:00Z",
  transferred_on: null,
  transfer_reference: null,
  ...over,
});
const DETAIL: S["CodPayoutDetail"] = {
  ...summary(),
  lines: LINES,
  deductions: [
    {
      invoice_id: INVOICE,
      invoice_number: "FAC-2026-0000009",
      due_on: "2026-11-01",
      amount_millimes: 7_001,
    },
  ],
};
const OLD = summary({
  id: OLD_PAYOUT,
  payout_on: "2026-11-03",
  period_from: "2026-10-27",
  period_to: "2026-11-02",
  status: "transferred",
  transferred_on: "2026-11-03",
  transfer_reference: "VIR-TEST-1",
});

const INVOICE_ROW: S["InvoiceSummary"] = {
  id: INVOICE,
  number: "FAC-2026-0000009",
  issued_at: "2026-11-01T08:00:00Z",
  customer_id: COMPANY,
  net_millimes: 60_000,
  vat_millimes: null,
  stamp_millimes: null,
  total_millimes: 60_000,
  due_millimes: 52_999,
  status: "partial",
  period: "2026-10",
  due_on: "2026-12-01",
};

const line = (n: number, over: Partial<S["OrderImportLine"]> = {}): S["OrderImportLine"] => ({
  line: n,
  status: "valid",
  recipient_name: `Client Test ${n}`,
  city: "La Marsa",
  price_millimes: 9_250,
  order_id: null,
  tracking_number: null,
  errors: [],
  ...over,
});

const REPORT: S["OrderImport"] = {
  id: uuid(800),
  file_name: "commandes-test.csv",
  dry_run: true,
  created_at: "2026-11-04T08:30:00Z",
  line_count: 4,
  valid_count: 2,
  refused_count: 2,
  total_millimes: 18_500,
  announced_fees: { retry_fee_millimes: 1_000, return_fee_millimes: 5_000, travel_fee_millimes: 0 },
  surcharges: [
    { code: "night", millimes: 700, ceiling_millimes: 900 },
    { code: "demand", millimes: 800, ceiling_millimes: 1_000 },
  ],
  lines: [
    line(2),
    line(3, {
      status: "refused",
      price_millimes: null,
      recipient_name: "=HYPERLINK(1)",
      errors: [
        { name: "phone", reason: "invalid" },
        { name: "city", reason: "outOfZone" },
      ],
    }),
    line(4),
    line(5, {
      status: "refused",
      price_millimes: null,
      errors: [{ name: "order", reason: "aReasonFromLater" }],
    }),
  ],
};
const CREATED: S["OrderImport"] = {
  ...REPORT,
  dry_run: false,
  lines: REPORT.lines.map((l) =>
    l.status === "valid"
      ? { ...l, status: "created", order_id: uuid(900 + l.line), tracking_number: "FG-J8RC-5MEH" }
      : l,
  ),
};

/** The routes a member who is not the company's admin is refused (H5). */
const ADMINS_ONLY = /^\/v1\/(contracts|credit-balance|cod-payouts|invoices)/;

/** The text fields of a multipart body, as Chromium sends it. */
function parts(body: string): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const match of body.matchAll(
    /name="([^"]+)"(?:; filename="[^"]*"\r\nContent-Type: [^\r]*)?\r\n\r\n([\s\S]*?)\r\n--/g,
  )) {
    out[match[1]!] = match[2]!;
  }
  return out;
}

const CONTRACT: S["Contract"] = {
  id: uuid(601),
  company_id: COMPANY,
  company_name: "Boutique Test",
  status: "approved",
  credit_limit_millimes: 1_500_000,
  payment_terms_days: 30,
  cod_cycle: "weekly",
  created_by: uuid(602),
  created_at: "2025-04-01T10:00:00Z",
  approved_by: uuid(603),
  approved_at: "2025-04-02T10:00:00Z",
  ended_at: null,
};

/** `GET /v1/me` of the signed-in member. */
const me = (role: "admin" | "user", contract: "validated" | "pending") => ({
  account_id: COMPANY,
  user_id: COMPANY,
  kind: "merchant",
  role,
  contract,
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
});

/**
 * `lowered`: still an `admin` to the screen, a `user` to the API (role changed while signed in).
 * `contract` is what `/v1/me` answers.
 */
async function fakeApi(
  page: Page,
  {
    role = "admin",
    lowered = false,
    contract = "pending",
  }: {
    role?: "admin" | "user";
    lowered?: boolean;
    contract?: "validated" | "pending";
  } = {},
) {
  const refused = role === "user" || lowered;
  const state = {
    balance: BALANCE,
    calls: [] as Call[],
    next: new Map<string, Reply[]>(),
    delayImport: 0,
    points: [
      {
        id: uuid(501),
        label: "Dépôt Test",
        text: "5 Rue des Essais",
        landmark: "Portail",
        pin: null,
        is_default: false,
      },
    ] as S["PickupPoint"][],
    /** Holds the zone checks back until it resolves. */
    holdZone: null as null | Promise<void>,
  };
  await page.clock.setFixedTime(MORNING);
  await page.addInitScript(
    ({ accountId, role }) => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem(
        "fg.mock.session",
        JSON.stringify({
          accountId,
          userId: accountId,
          role,
          kind: "merchant",
          contract: "pending",
          phoneVerified: true,
          maskedPhone: "+216 20 ••• 011",
        }),
      );
    },
    { accountId: COMPANY, role },
  );

  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    state.calls.push({
      method,
      path: url.pathname,
      query: url.search,
      body: request.postData() ?? "",
      key: await request.headerValue("idempotency-key"),
    });
    const reply =
      state.next.get(`${method} ${url.pathname}`)?.shift() ??
      answer(method, url, request.postData());
    if (url.pathname === "/v1/zone-checks") await state.holdZone;
    if (url.pathname === "/v1/order-imports" && state.delayImport) {
      await new Promise((resolve) => setTimeout(resolve, state.delayImport));
    }
    return route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
    });
  });

  function answer(method: string, url: URL, body: string | null): Reply {
    const path = url.pathname;
    const ok = (value: unknown, status = 200) => ({ status, body: value });
    // H5, as the API: the money and the contracts of a company are refused to who is not its admin.
    if (refused && ADMINS_ONLY.test(path)) return { status: 403, body: err(403) };
    if (path === "/v1/contracts") {
      const items = url.searchParams.getAll("status").includes("approved") ? [CONTRACT] : [];
      return ok({ items, next_cursor: null });
    }
    if (path === "/v1/me") return ok(me(role, contract));
    if (path === "/v1/me/company") {
      return ok({
        id: COMPANY,
        status: "active",
        legal_name: COMPANY_NAME,
        tax_number: "0000000/A/M/000",
        billing_address: null,
        created_at: "2026-01-05T08:00:00Z",
      });
    }
    if (path === "/v1/services") return ok(catalog());
    if (path === "/v1/me/merchant-dashboard")
      return ok(refused ? { ...DASHBOARD, cod: null } : DASHBOARD);
    if (path === "/v1/credit-balance") return ok(state.balance);
    // P01 (R208): no price waits for an answer.
    if (method === "GET" && path === "/v1/orders") return ok({ items: [], next_cursor: null });
    // CMD-11: P01 also asks whether a recurring order waits.
    if (method === "GET" && path === "/v1/recurring-orders") return ok({ items: [] });
    if (path === "/v1/me/pickup-points") return ok(state.points);
    if (path === "/v1/zone-checks") return funnelReply("POST /v1/zone-checks", JSON.parse(body!))!;
    if (path === "/v1/cod-payouts") {
      return url.searchParams.get("cursor")
        ? ok({ items: [OLD], next_cursor: null })
        : ok({ items: [summary()], next_cursor: "page2" });
    }
    if (path === `/v1/cod-payouts/${PAYOUT}`) return ok(DETAIL);
    if (path.startsWith("/v1/cod-payouts/")) return { status: 404, body: err(404) };
    if (path === "/v1/invoices") return ok({ items: [INVOICE_ROW], next_cursor: null });
    if (method === "POST" && path === "/v1/order-imports") {
      return ok(parts(body ?? "").dry_run === "true" ? REPORT : CREATED, 201);
    }
    return { status: 501 };
  }

  return {
    state,
    calls: (method: string, path: string) =>
      state.calls.filter((c) => c.method === method && c.path === path),
    imports: () =>
      state.calls
        .filter((c) => c.path === "/v1/order-imports")
        .map((c): Record<string, string | null> => ({ ...parts(c.body), key: c.key })),
    plan: (key: string, ...replies: Reply[]) => state.next.set(key, replies),
  };
}

const main = (page: Page) => page.locator("main");
const button = (page: Page, name: string | RegExp) => main(page).getByRole("button", { name });
const IMPORT = "POST /v1/order-imports";

const FILE = {
  name: "commandes-test.csv",
  mimeType: "text/csv",
  buffer: Buffer.from("nom;telephone\nTest;+21620000000\n"),
};

async function fillImport(page: Page, locale = "fr") {
  await page.goto(`/${locale}/pro/import`);
  await main(page).locator('input[type="file"]').setInputFiles(FILE);
  await expect(main(page).getByText(FILE.name)).toBeVisible();
  await main(page).locator('[data-field="zoneId"]').selectOption(ZONES.marsa);
  await main(page).locator('[data-field="slot"]').selectOption({ index: 1 });
}
const verify = (page: Page) => main(page).locator('form button[type="submit"]').click();

async function checked(page: Page) {
  await fillImport(page);
  await verify(page);
  await expect(main(page).getByRole("heading", { name: "Vérifiez votre import" })).toBeVisible();
}
const CREATE = "Créer les 2 commandes valides";

const EAST = { x: 10.1855, y: 36.8001 };
const zoneSelect = (page: Page) => main(page).locator('[data-field="zoneId"]');
const fromSelect = (page: Page) => main(page).getByLabel("Tous les colis partent de");
const twoPoints = (): S["PickupPoint"][] => [
  {
    id: uuid(501),
    label: "Dépôt Test",
    text: "5 Rue des Essais",
    landmark: "Portail",
    pin: EAST,
    is_default: false,
  },
  {
    id: uuid(502),
    label: "Boutique Test",
    text: "8 Rue Inventée",
    landmark: "",
    pin: null,
    is_default: false,
  },
];

test("PRO-02 PRO-03 CMD-02 R201: a pinned pickup point fills the import's délégation", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.points = twoPoints();
  await page.goto("/fr/pro/import");
  await expect(zoneSelect(page)).toHaveValue(ZONES.marsa);
  // A délégation that only came from the pin goes with its point.
  await fromSelect(page).selectOption(uuid(502));
  await expect(zoneSelect(page)).toHaveValue("");
  await fromSelect(page).selectOption(uuid(501));
  await expect(zoneSelect(page)).toHaveValue(ZONES.marsa);
  // The merchant's pick stays on the next point.
  await zoneSelect(page).selectOption(ZONES.tunis);
  await fromSelect(page).selectOption(uuid(502));
  await expect(zoneSelect(page)).toHaveValue(ZONES.tunis);
});

test("PRO-03 P06: the import starts from the default pickup point", async ({ page }) => {
  const api = await fakeApi(page);
  const [first, second] = twoPoints();
  api.state.points = [first!, { ...second!, is_default: true }];
  await page.goto("/fr/pro/import");
  await expect(fromSelect(page)).toHaveValue(uuid(502));
});

test("PRO-02 PRO-03 R201: a délégation picked by hand wins over a late zone answer", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.state.points = twoPoints();
  let release!: () => void;
  api.state.holdZone = new Promise<void>((resolve) => (release = resolve));
  await page.goto("/fr/pro/import");
  await zoneSelect(page).selectOption(ZONES.tunis);
  const answered = page.waitForResponse("**/v1/zone-checks");
  release();
  await answered;
  await page.waitForLoadState("networkidle");
  await expect(zoneSelect(page)).toHaveValue(ZONES.tunis);
});

test("T08 PRO-02: each error is explained, the good lines go with a new key and the accepted total", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await checked(page);
  await expect(main(page).getByRole("heading", { name: "Vérifiez votre import" })).toBeFocused();
  const rows = main(page).getByRole("row");
  await expect(rows.filter({ hasText: "=HYPERLINK(1)" })).toContainText(
    "Téléphone : valeur non valide",
  );
  await expect(rows.filter({ hasText: "=HYPERLINK(1)" })).toContainText(
    "Ville : délégation non desservie ou inconnue",
  );
  await expect(rows.filter({ hasText: "Client Test 5" })).toContainText("Commande : ligne refusée");
  await expect(main(page)).toContainText("18,500");
  await expect(main(page)).not.toContainText("Hors TVA");
  // T38 R207: before the merchant confirms, each surcharge with its amount per order and its ceiling.
  await expect(main(page).getByText(/Majoration nuit de 0,700/)).toContainText("0,900");
  await expect(main(page).getByText(/Majoration forte demande de 0,800/)).toContainText("1,000");

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    button(page, "Télécharger les erreurs").click(),
  ]);
  const csv = readFileSync(await download.path(), "utf8");
  expect(csv.startsWith("\uFEFFLigne;Destinataire;Ville;Colonne;Erreur\r\n")).toBe(true);
  expect(csv).toContain("3;'=HYPERLINK(1);La Marsa;Téléphone;valeur non valide");

  await button(page, CREATE).click();
  await expect(main(page).getByRole("heading", { name: "Import terminé" })).toBeFocused();
  // RC1: each created order opens from the report, and so does the list.
  await expect(main(page).getByRole("link", { name: "FG-J8RC-5MEH" }).first()).toHaveAttribute(
    "href",
    "/fr/pro/commandes/FG-J8RC-5MEH",
  );
  await expect(main(page).getByRole("link", { name: "Voir les commandes" })).toHaveAttribute(
    "href",
    "/fr/pro/commandes",
  );
  const [dry, real] = api.imports();
  expect(dry!.dry_run).toBe("true");
  expect(real!.dry_run).toBe("false");
  expect(real!.accepted_total_millimes).toBe("18500");
  expect(real!.key).not.toBe(dry!.key);
  expect(real).toMatchObject({
    pickup_address: "5 Rue des Essais",
    pickup_landmark: "Portail",
    pickup_zone_id: ZONES.marsa,
    payment_mode: "account",
    service: "standard",
    parcel_type: "small",
  });
});

test("PRO-02: lines like orders of the last 24 h are named, and creating stays possible", async ({
  page,
}) => {
  await fakeApi(page);
  await page.route("**/v1/order-imports", (route) =>
    route.fulfill({
      status: 201,
      json: {
        ...REPORT,
        lines: REPORT.lines.map((l) =>
          l.status === "valid" ? { ...l, already_ordered: "FG-J8RC-5MEH" } : l,
        ),
      },
    }),
  );
  await checked(page);
  await expect(main(page)).toContainText(
    "2 lignes ressemblent à des commandes créées depuis moins de 24 h.",
  );
  await expect(main(page)).toContainText("Ligne 2 (Client Test 2) : commande FG-J8RC-5MEH");
  await expect(button(page, CREATE)).toBeEnabled();
});

test("PRO-02 R202: a lost answer keeps the key and the bytes, and a double click sends once", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await checked(page);
  api.plan(IMPORT, { status: 500, body: err(500) });
  api.state.delayImport = 300;
  await button(page, CREATE).dblclick();
  await expect(main(page).getByText("Nous n'avons pas reçu la réponse")).toBeVisible();
  expect(api.imports()).toHaveLength(2);
  await expect(button(page, "Changer de fichier")).toHaveCount(0);
  await button(page, "Réessayer").click();
  await expect(main(page).getByRole("heading", { name: "Import terminé" })).toBeVisible();
  const [, first, again] = api.imports();
  expect(again).toEqual(first);
  await expect(main(page)).not.toContainText("SERVER TEXT");
});

test("R202 RV-39: after a lost answer, the report names the orders that exist and why the others do not", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await checked(page);
  const partial: S["OrderImport"] = {
    ...CREATED,
    valid_count: 1,
    refused_count: 3,
    lines: CREATED.lines.map((l) =>
      l.line === 4
        ? {
            ...line(4, { status: "refused", price_millimes: null }),
            errors: [{ name: "order", reason: "quoteChanged" }],
          }
        : l,
    ),
  };
  api.plan(IMPORT, { status: 500, body: err(500) }, { status: 201, body: partial });
  await button(page, CREATE).click();
  await button(page, "Réessayer").click();
  await expect(main(page).getByRole("heading", { name: "Import terminé" })).toBeVisible();
  await expect(main(page)).toContainText("FG-J8RC-5MEH");
  await expect(main(page)).toContainText("prix ou frais changés, à vérifier à nouveau");
  const [, first, again] = api.imports();
  expect(again).toEqual(first);
});

test("R202: a send with no answer is found again after another page, with the same key", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await checked(page);
  api.plan(IMPORT, { status: 500, body: err(500) });
  await button(page, CREATE).click();
  await expect(main(page).getByText("Nous n'avons pas reçu la réponse")).toBeVisible();
  const menu = (name: string) => page.getByRole("link", { name, exact: true }).first();
  await menu("Relevés").click();
  await page.waitForURL("**/fr/pro/releves");
  await menu("Import").click();
  await expect(main(page).getByText("Nous n'avons pas reçu la réponse")).toBeVisible();
  await button(page, "Réessayer").click();
  await expect(main(page).getByRole("heading", { name: "Import terminé" })).toBeVisible();
  const [, first, again] = api.imports();
  expect(again).toEqual(first);
  // Answered: the next visit starts from an empty form.
  await menu("Relevés").click();
  await page.waitForURL("**/fr/pro/releves");
  await menu("Import").click();
  await expect(button(page, "Vérifier")).toBeVisible();
});

test("R202: leaving the site asks first while the orders are being created", async ({ page }) => {
  const api = await fakeApi(page);
  await checked(page);
  api.state.delayImport = 4000;
  await button(page, CREATE).click();
  await expect(button(page, "Création en cours…")).toBeVisible();
  const asked = page.waitForEvent("dialog");
  await page.close({ runBeforeUnload: true });
  const dialog = await asked;
  expect(dialog.type()).toBe("beforeunload");
  await dialog.dismiss();
  await expect(main(page).getByRole("heading", { name: "Import terminé" })).toBeVisible();
});

test("R202: leaving while the orders are being created finds the send again too", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await checked(page);
  api.state.delayImport = 1500;
  await button(page, CREATE).click();
  await page.getByRole("link", { name: "Relevés", exact: true }).first().click();
  await page.waitForURL("**/fr/pro/releves");
  await page.waitForTimeout(1700);
  await page.getByRole("link", { name: "Import", exact: true }).first().click();
  await button(page, "Réessayer").click();
  await expect(main(page).getByRole("heading", { name: "Import terminé" })).toBeVisible();
  const [, first, again] = api.imports();
  expect(again).toEqual(first);
});

test("R202: after a lost answer, a refusal means that nothing exists: the form opens and the next send has a new key", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await checked(page);
  api.plan(
    IMPORT,
    { status: 500, body: err(500) },
    { status: 422, body: err(422, [{ name: "pickup_start_at", reason: "slotInvalid" }]) },
  );
  await button(page, CREATE).click();
  await button(page, "Réessayer").click();
  await expect(main(page).getByText("Le créneau choisi n'est plus valable")).toBeVisible();
  await expect(main(page).getByText("Nous n'avons pas reçu la réponse")).toHaveCount(0);
  await verify(page);
  await button(page, CREATE).click();
  await expect(main(page).getByRole("heading", { name: "Import terminé" })).toBeVisible();
  const sends = api.imports().filter((i) => i.dry_run === "false");
  expect(sends).toHaveLength(3);
  expect(sends[1]).toEqual(sends[0]);
  expect(sends[2]!.key).not.toBe(sends[0]!.key);
});

test("PRO-02 RV-16: the file button says that a file is required and reads its error", async ({
  page,
}) => {
  await fakeApi(page);
  await page.goto("/fr/pro/import");
  const choose = button(page, /^Choisir un fichier/);
  await expect(choose).toHaveAccessibleName("Choisir un fichier (obligatoire)");
  await button(page, "Vérifier").click();
  await expect(choose).toBeFocused();
  await expect(choose).toHaveAccessibleDescription(/Choisissez un fichier\./);
});

test("P01 P04: money already in a transfer is never dated on the next Tuesday", async ({
  page,
}) => {
  await fakeApi(page);
  for (const path of ["/fr/pro", "/fr/pro/cod"]) {
    await page.goto(path);
    await expect(main(page)).toContainText(
      /Dont .*50,500.* en cours de virement, le reste prévu le mardi/,
    );
  }
});

test("PRO-02: a changed price gives a fresh check and waits for a click", async ({ page }) => {
  const api = await fakeApi(page);
  await checked(page);
  api.plan(IMPORT, {
    status: 422,
    body: err(422, [{ name: "accepted_total_millimes", reason: "quoteChanged" }]),
  });
  await button(page, CREATE).click();
  await expect(main(page).getByText("Le prix a changé")).toBeVisible();
  await expect(button(page, CREATE)).toBeEnabled();
  expect(api.imports().map((i) => i.dry_run)).toEqual(["true", "false", "true"]);
});

const CREATE_IN = {
  fr: CREATE,
  ar: "إنشاء الطلبين الصالحين",
  en: "Create the 2 valid orders",
} as const;

const MESSAGES = { fr: frMessages, ar: arMessages, en: enMessages };

for (const locale of [...LOCALES, { code: "en", dir: "ltr" } as const]) {
  test(`RA13 R504 R505: ${locale.code} shows the three fees before the orders are created, and sends them`, async ({
    page,
  }) => {
    const api = await fakeApi(page);
    const text = MESSAGES[locale.code];
    const attempts = text.order.review.attempts;
    await fillImport(page, locale.code);
    await verify(page);
    const card = main(page).getByRole("region", { name: attempts.title });
    await expect(card.getByRole("term")).toHaveText([
      attempts.newAttempt,
      attempts.return,
      attempts.failedPickup,
    ]);
    const values = card.getByRole("definition");
    await expect(values.nth(0)).toContainText(/1[.,]000/);
    await expect(values.nth(1)).toContainText(/5[.,]000/);
    await expect(values.nth(2)).toHaveText(attempts.free);
    await expect(card).toContainText(text.merchantImport.feesNote);
    // Seen without passing the refused lines.
    const table = main(page).getByRole("table");
    expect((await card.boundingBox())!.y).toBeLessThan((await table.boundingBox())!.y);

    await button(page, CREATE_IN[locale.code]).click();
    await expect(
      main(page).getByRole("heading", { name: text.merchantImport.doneTitle }),
    ).toBeVisible();
    const [dry, real] = api.imports();
    expect(dry).not.toHaveProperty("accepted_retry_fee_millimes");
    expect(real).toMatchObject({
      dry_run: "false",
      accepted_retry_fee_millimes: "1000",
      accepted_return_fee_millimes: "5000",
      accepted_travel_fee_millimes: "0",
    });
  });
}

test("RA13 R504 R505: a changed fee gives a fresh check, and the next click sends the new fee", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await checked(page);
  api.plan(
    IMPORT,
    {
      status: 422,
      body: err(422, [{ name: "accepted_return_fee_millimes", reason: "quoteChanged" }]),
    },
    {
      status: 201,
      body: {
        ...REPORT,
        announced_fees: { ...REPORT.announced_fees!, return_fee_millimes: 6_000 },
      },
    },
  );
  await button(page, CREATE).click();
  await expect(main(page).getByRole("alert")).toContainText("Les frais possibles ont changé");
  await expect(main(page)).not.toContainText("Le prix a changé");
  const card = main(page).getByRole("region", { name: frMessages.order.review.attempts.title });
  await expect(card.getByRole("definition").nth(1)).toContainText("6,000");
  await expect(button(page, CREATE)).toBeEnabled();
  expect(api.imports().map((i) => i.dry_run)).toEqual(["true", "false", "true"]);
  await button(page, CREATE).click();
  await expect(main(page).getByRole("heading", { name: "Import terminé" })).toBeVisible();
  const [, refused, , real] = api.imports();
  expect(real!.accepted_return_fee_millimes).toBe("6000");
  expect(real!.key).not.toBe(refused!.key);
});

test("RA13 R504 R505: the check screen fits 360 px in Arabic", async ({ page }) => {
  const ar = LOCALES.find((locale) => locale.code === "ar")!;
  await page.setViewportSize({ width: 360, height: 800 });
  await fakeApi(page);
  await fillImport(page, "ar");
  await verify(page);
  await expect(
    main(page).getByRole("region", { name: arMessages.order.review.attempts.title }),
  ).toBeVisible();
  await checkPage(page, ar, "ra13-import-fees-ar-360");
});

const REFUSALS = [
  [400, "columns.phone", "required", "Il manque la colonne telephone"],
  [400, "file", "unreadable", "Le fichier est illisible"],
  [400, "file", "tooManyLines", "trop de lignes"],
  [422, "pickup_zone_id", "outOfZone", "La délégation de l'enlèvement n'est pas desservie"],
  [422, "pickup_start_at", "slotInvalid", "Le créneau choisi n'est plus valable"],
  [422, "payment_mode", "contractRequired", "demande un contrat validé"],
  [422, "payment_mode", "invoiceOverdue", "Une facture est en retard"],
  [422, "account", "phoneNotVerified", "doit être vérifié par SMS"],
  [429, "", "", "Trop d'imports"],
] as const;

test("PRO-02: every refusal of the whole file has its own message, never the server text", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await fillImport(page);
  for (const [status, name, reason, message] of REFUSALS) {
    api.plan(IMPORT, { status, body: err(status, name ? [{ name, reason }] : []) });
    await verify(page);
    await expect(main(page).getByRole("alert")).toContainText(message);
    await expect(main(page)).not.toContainText("SERVER TEXT");
  }
});

test("PRO-02: a file over 10 MB or of another kind is refused in the browser", async ({ page }) => {
  const api = await fakeApi(page);
  await page.goto("/fr/pro/import");
  const input = main(page).locator('input[type="file"]');
  await input.setInputFiles({ ...FILE, buffer: Buffer.alloc(10_485_761) });
  await expect(main(page).getByRole("alert")).toContainText("dépasse 10 Mo");
  await input.setInputFiles({ ...FILE, name: "photo.png" });
  await expect(main(page).getByRole("alert")).toContainText("ni un CSV ni un fichier Excel");
  await input.setInputFiles({ ...FILE, buffer: Buffer.alloc(10_485_760, "a") });
  await expect(main(page).getByText(FILE.name)).toBeVisible();
  expect(api.imports()).toHaveLength(0);
});

test("PRO-02: a 401 goes to sign-in and keeps the way back", async ({ page }) => {
  const api = await fakeApi(page);
  await fillImport(page);
  api.plan(IMPORT, { status: 401, body: err(401) });
  await verify(page);
  await expect(page).toHaveURL(/\/fr\/connexion\?next=%2F(fr%2F)?pro%2Fimport/);
});

test("PRO-02 R202: a 401 on the first send goes to sign-in without a question", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await checked(page);
  let asked = 0;
  page.on("dialog", (dialog) => {
    asked += 1;
    void dialog.accept();
  });
  api.plan(IMPORT, { status: 401, body: err(401) });
  await button(page, CREATE).click();
  await expect(page).toHaveURL(/\/fr\/connexion\?next=/);
  expect(asked).toBe(0);
});

test("PRO-04 S2: a 401 on the export leaves for sign-in once", async ({ page }) => {
  const api = await fakeApi(page);
  await page.goto("/fr/pro/cod");
  await expect(button(page, "Exporter")).toBeEnabled();
  api.plan("GET /v1/cod-payouts", { status: 401, body: err(401) });
  await leavesOnce(
    page,
    () => button(page, "Exporter").click(),
    /\/fr\/connexion\?next=%2Fpro%2Fcod$/,
  );
});

test("T28 PRO-04: the list, the export of every page and the statement agree to the millime", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await page.goto("/fr/pro/cod");
  await expect(main(page)).toContainText("250,500"); // to receive: 200,000 + 50,500
  const rows = main(page).getByRole("row");
  await expect(rows.filter({ hasText: "150,500" })).toContainText("158,501");
  await expect(rows.filter({ hasText: "150,500" })).toContainText("7,001");
  await button(page, "Voir plus").click();
  await expect(rows.filter({ hasText: "Viré le" })).toHaveCount(1);

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    button(page, "Exporter").click(),
  ]);
  const csv = readFileSync(await download.path(), "utf8");
  expect(csv).toContain("2026-11-03;2026-11-09;2026-11-10;2;158,501;1,000;7,001;150,500");
  expect(csv).toContain("VIR-TEST-1");
  expect(api.calls("GET", "/v1/cod-payouts").some((c) => c.query === "?cursor=page2")).toBe(true);

  await main(page)
    .getByRole("link", { name: /^Relevé \d/ })
    .first()
    .click();
  await expect(main(page).locator("[data-net]")).toContainText("150,500");
  await expect(main(page).locator("h1")).toContainText("3 novembre 2026");
  const first = rows.filter({ hasText: "FG-7K4M-2QXP" });
  // 23:30 UTC is the next day in Tunis.
  await expect(first).toContainText("4 novembre 2026");
  await expect(first).toContainText("47,500");
  await expect(first.getByRole("link", { name: "FG-7K4M-2QXP" })).toHaveAttribute(
    "href",
    "/fr/pro/commandes/FG-7K4M-2QXP",
  );
  const second = rows.filter({ hasText: "FG-3WNA-9TZD" });
  await expect(second).toContainText("Données effacées");
  await expect(second).toContainText(/Demandé\s:\s120,000/);
  await expect(main(page)).toContainText("FAC-2026-0000009");
  await expect(main(page).getByRole("link", { name: "Télécharger en PDF" })).toHaveAttribute(
    "href",
    `/v1/cod-payouts/${PAYOUT}/pdf?lang=fr`,
  );
});

test("PRO-04: an unknown payout says so", async ({ page }) => {
  await fakeApi(page);
  await page.goto(`/fr/pro/cod/${uuid(999)}`);
  await expect(main(page).getByRole("heading", { name: "Relevé introuvable" })).toBeVisible();
});

test("PRO-05: the balance, its blocked states and the monthly statement PDF", async ({ page }) => {
  const api = await fakeApi(page);
  await page.goto("/fr/pro/releves");
  await expect(main(page).locator('[data-balance="used"]')).toContainText("123,400");
  await expect(main(page).locator('[data-balance="available"]')).toContainText("376,600");
  await expect(main(page).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");
  const row = main(page).getByRole("row").filter({ hasText: "FAC-2026-0000009" });
  await expect(row).toContainText("octobre 2026");
  await expect(row).toContainText("52,999");
  await expect(row.getByRole("link")).toHaveAttribute(
    "href",
    `/v1/invoices/${INVOICE}/pdf?lang=fr`,
  );

  for (const [account_payment, message] of [
    ["contractRequired", "Pas de contrat validé"],
    ["invoiceOverdue", "Une facture est en retard"],
    ["creditLimitReached", "L'encours autorisé est atteint"],
  ] as const) {
    api.state.balance = { ...BALANCE, account_payment };
    await page.reload();
    await expect(main(page).getByText(message)).toBeVisible();
  }
});

test("P01 PRO-05: one read failing leaves the other, and retry brings it back", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.plan("GET /v1/me/merchant-dashboard", { status: 500, body: err(500) });
  await page.goto("/fr/pro");
  await expect(main(page).getByRole("alert")).toContainText("Impossible de charger vos chiffres");
  await expect(main(page)).toContainText("123,400");
  await button(page, "Réessayer").click();
  await expect(main(page)).toContainText("75 %"); // 9 / (9 + 3)
  await expect(main(page)).toContainText("2 livraisons ratées.");
  await expect(main(page).getByRole("button", { name: "Traiter" })).toHaveCount(0);

  api.plan("GET /v1/credit-balance", { status: 500, body: err(500) });
  await page.reload();
  await expect(main(page).getByRole("alert")).toContainText("Impossible de charger l'encours");
  await expect(main(page)).toContainText("250,500");
});

const COD_NOTICE = {
  fr: "Les montants du contre-remboursement sont réservés",
  ar: "مبالغ الدفع عند الاستلام مخصصة",
};
const STATEMENTS_NOTICE = {
  fr: "L'encours et les relevés sont réservés à un administrateur",
  ar: "الرصيد المستحق والكشوفات مخصصة لمسؤول",
};

const PAGES = [
  { path: "/pro", name: "p01", ready: "[data-chart]" },
  { path: "/pro/import", name: "p02", ready: '[data-field="slot"]' },
  { path: "/pro/cod", name: "p04", ready: "tbody tr" },
  { path: `/pro/cod/${PAYOUT}`, name: "p05", ready: "[data-net]" },
  { path: "/pro/releves", name: "pro05", ready: "tbody tr" },
];

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    // One page, one test (CI8): the six in one test took 12 s of their 30, and 34 s on a slow runner.
    for (const item of PAGES)
      test(`PRO-02 PRO-04 PRO-05: ${item.name} in ${locale.code} at ${viewport.width}`, async ({
        page,
      }) => {
        await fakeApi(page);
        await page.setViewportSize(viewport);
        await page.goto(`/${locale.code}${item.path}`);
        await expect(main(page).locator(item.ready).first()).toBeVisible();
        await checkPage(page, locale, `mer7-api-${item.name}-${locale.code}-${viewport.width}`);
      });

    test(`PRO-02: p03, the import report, in ${locale.code} at ${viewport.width}`, async ({
      page,
    }) => {
      await fakeApi(page);
      await page.setViewportSize(viewport);
      await fillImport(page, locale.code);
      await verify(page);
      await expect(main(page).locator("tbody tr")).toHaveCount(2);
      await checkPage(page, locale, `mer7-api-p03-${locale.code}-${viewport.width}`);
    });
  }
}

/** The calls on an admins' route. */
const moneyCalls = (api: Awaited<ReturnType<typeof fakeApi>>) =>
  api.state.calls.filter((c) => ADMINS_ONLY.test(c.path));
const navLink = (page: Page, href: string) =>
  page.getByRole("navigation").locator(`a[href$="${href}"]`);

for (const locale of LOCALES) {
  test(`EX09 EX11 H5: a company user has no money entry, tile or call; P01 works (${locale.code}, 360 px)`, async ({
    page,
  }) => {
    const api = await fakeApi(page, { role: "user" });
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/${locale.code}/pro`);
    await expect(main(page).locator("[data-chart]").first()).toBeVisible();
    await expect(navLink(page, "/pro/commandes").first()).toBeAttached();
    for (const href of ["/pro/cod", "/pro/releves", "/pro/factures"])
      await expect(navLink(page, href)).toHaveCount(0);
    await expect(main(page)).not.toContainText("250,500");
    // No load error.
    await expect(main(page).getByRole("alert")).toHaveCount(0);
    await checkPage(page, locale, `gh600-user-p01-${locale.code}`);
    for (const [path, name] of [
      ["/pro/releves", "releves"],
      ["/pro/cod", "cod"],
      [`/pro/cod/${PAYOUT}`, "payout"],
    ] as const) {
      await page.goto(`/${locale.code}${path}`);
      const notice = path === "/pro/releves" ? STATEMENTS_NOTICE : COD_NOTICE;
      await expect(main(page)).toContainText(notice[locale.code as "fr" | "ar"]);
      await checkPage(page, locale, `gh600-user-${name}-${locale.code}`);
    }
    await page.waitForLoadState("networkidle");
    expect(moneyCalls(api)).toEqual([]);
  });
}

test("PRO-01 H5: the home of a company user has the generic title and does not ask for the company", async ({
  page,
}) => {
  const api = await fakeApi(page, { role: "user" });
  await page.goto("/fr/pro");
  await expect(main(page).locator("[data-chart]").first()).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expect(page.locator("h1")).toHaveText("Espace commerçant");
  expect(api.calls("GET", "/v1/me/company")).toHaveLength(0);
});

const payment = (page: Page) => main(page).locator('select:has(option[value="account"])');

/**
 * A `user` on the import. `/v1/me` is read twice on the way in: by the page's guard, then by the
 * import for the contract state (H5). `guard` and `read` are those two answers.
 */
async function userImport(
  page: Page,
  guard: "validated" | "pending",
  read: "validated" | "pending" | "fails",
) {
  const api = await fakeApi(page, { role: "user", contract: read === "fails" ? guard : read });
  api.plan(
    "GET /v1/me",
    { status: 200, body: me("user", guard) },
    ...(read === "fails" ? [{ status: 500, body: err(500) }] : []),
  );
  await fillImport(page);
  return api;
}

/** Check, create, no alert at either step. */
async function completeImport(page: Page) {
  await verify(page);
  await expect(main(page).getByRole("heading", { name: "Vérifiez votre import" })).toBeVisible();
  await expect(main(page).getByRole("alert")).toHaveCount(0);
  await button(page, CREATE).click();
  await expect(main(page).getByRole("heading", { name: "Import terminé" })).toBeVisible();
  await expect(main(page).getByRole("alert")).toHaveCount(0);
}

test("EX09 H5: a company user with an approved contract imports on account by default, and no balance is asked for", async ({
  page,
}) => {
  // Approved after the page's guard read it: the import asks again.
  const api = await userImport(page, "pending", "validated");
  await expect(payment(page)).toHaveValue("account");
  await completeImport(page);
  expect(api.imports().map((sent) => [sent.dry_run, sent.payment_mode])).toEqual([
    ["true", "account"],
    ["false", "account"],
  ]);
  expect(moneyCalls(api)).toEqual([]);
});

test("EX09 H5: a company user with no approved contract imports in cash by default", async ({
  page,
}) => {
  const api = await userImport(page, "validated", "pending");
  await expect(payment(page)).toHaveValue("cashPickup");
  await expect(payment(page).locator('option[value="account"]')).toBeDisabled();
  expect(moneyCalls(api)).toEqual([]);
});

test("EX09 H5: a company user whose contract state cannot be read imports in cash", async ({
  page,
}) => {
  const api = await userImport(page, "validated", "fails");
  await expect(payment(page)).toHaveValue("cashPickup");
  await completeImport(page);
  // The guard's read, then the one that failed.
  expect(api.calls("GET", "/v1/me")).toHaveLength(2);
  expect(moneyCalls(api)).toEqual([]);
});

test("EX09 EX12: an admin lowered to user while signed in keeps a working home, with no money tile", async ({
  page,
}) => {
  const api = await fakeApi(page, { lowered: true });
  await page.goto("/fr/pro");
  await expect(main(page).locator("[data-chart]").first()).toBeVisible();
  await expect.poll(() => api.calls("GET", "/v1/credit-balance").length).toBeGreaterThan(0);
  await page.waitForLoadState("networkidle");
  await expect(main(page)).not.toContainText("Impossible de charger");
  await expect(main(page)).not.toContainText("250,500");
  await expect(main(page)).toContainText("75 %");
});

for (const locale of ALL_LOCALES) {
  test(`PRO-01 P01: the heading is the company name (${locale.code})`, async ({ page }) => {
    await fakeApi(page);
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/${locale.code}/pro`);
    await expect(page.locator("h1")).toHaveText(COMPANY_NAME);
    await expect(main(page).locator("[data-chart]").first()).toBeVisible();
    await checkPage(page, locale, `rc3-api-p01-${locale.code}`);
  });
}

test("PRO-01 P01: a failing company read keeps the generic title, silently", async ({ page }) => {
  const api = await fakeApi(page);
  api.plan("GET /v1/me/company", { status: 500, body: err(500) });
  await page.goto("/fr/pro");
  await expect.poll(() => api.calls("GET", "/v1/me/company").length).toBe(1);
  await expect(main(page).locator("[data-chart]").first()).toBeVisible();
  await expect(page.locator("h1")).toHaveText("Espace commerçant");
  await expect(main(page).getByRole("alert")).toHaveCount(0);
});

test("SEC3 R104 PRO-02: the refused lines of a company without an approved contract say why", async ({
  page,
}) => {
  await userImport(page, "pending", "pending");
  await expect(main(page)).toContainText("Votre contrat n'est pas encore validé");
  await expect(main(page)).toContainText(
    "cod_tnd, à laisser vide jusqu'à la validation du contrat",
  );
});
