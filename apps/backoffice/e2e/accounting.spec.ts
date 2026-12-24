import { expect, test, type Page } from "@playwright/test";
import { ENTRIES, INVOICE_ID, JOURNAL, LEDGER, OLDER } from "./accounting-fixtures";
import {
  LOCALES,
  VIEWPORTS,
  apiError,
  checkPage,
  fakeApi,
  me,
  stallBody,
  type Call,
} from "./helpers";

// GES-05 INV9 FIN-09 DR02 DR26 (A24 Comptabilité), against a faked /v1: the journals, the ledger and the accountant export of INV6.

type Role = Parameters<typeof me>[0] & string;
type Answer = (query: URLSearchParams) => { status: number; body?: unknown };
type Books = { journal?: Answer; ledger?: Answer };
const PATH = "/v1/accounting-export";

/** Signs a role in; the export answers a CSV, or the given refusal. `asked` holds every query sent to the export. */
async function signIn(
  page: Page,
  role: Role,
  refusal?: { status: number; body: unknown },
  books: Books = {},
) {
  const reads: string[] = [];
  const handler = ({ path, search }: Call) => {
    const query = new URLSearchParams(search);
    const answer =
      path === "/v1/accounting-journal"
        ? (books.journal ?? (() => ({ status: 200, body: JOURNAL })))
        : path === "/v1/accounting-ledger"
          ? (books.ledger ?? (() => ({ status: 200, body: LEDGER })))
          : null;
    if (!answer) return undefined;
    reads.push(`${path}${search}`);
    return answer(query);
  };
  const fake = await fakeApi(page, { me: me(role), handlers: [handler] });
  const asked: Record<string, string>[] = [];
  // Registered after the fake, so it answers first.
  await page.route(`**${PATH}**`, (route) => {
    const query = Object.fromEntries(new URL(route.request().url()).searchParams);
    asked.push(query);
    if (refusal)
      return route.fulfill({
        status: refusal.status,
        contentType: "application/json",
        body: JSON.stringify(refusal.body),
      });
    return route.fulfill({
      status: 200,
      contentType: "text/csv; charset=utf-8",
      headers: {
        "content-disposition": `attachment; filename="gofast-${query.kind}-${query.from}-${query.to}.csv"`,
      },
      body: "number\r\n",
    });
  });
  return { fake, asked, reads };
}

const today = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Tunis",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

const KINDS = [
  ["invoices", "Factures"],
  ["creditNotes", "Avoirs"],
  ["payments", "Règlements"],
  ["refunds", "Remboursements"],
] as const;

const button = (page: Page, name: string) => page.locator("main").getByRole("button", { name });
// The export card has its own period, beside the one of the books.
const card = (page: Page) => page.getByRole("region", { name: "Export expert-comptable" });
const days = (page: Page) => page.getByRole("group", { name: "Période" });
const period = async (page: Page, from: string, to: string) => {
  await card(page).getByLabel("Du", { exact: true }).fill(from);
  await card(page).getByLabel("Au", { exact: true }).fill(to);
};

test("FIN-09 DR26: the accountant downloads each kind for the current month, under the API's file name", async ({
  page,
}) => {
  const { fake, asked } = await signIn(page, "accountant");
  await page.goto("/fr/comptabilite");
  await expect(page.locator("main h1")).toHaveText("Comptabilité");
  await expect(page.getByRole("heading", { name: "Export expert-comptable" })).toBeVisible();
  const from = `${today().slice(0, 8)}01`;
  await expect(card(page).getByLabel("Du", { exact: true })).toHaveValue(from);
  await expect(card(page).getByLabel("Au", { exact: true })).toHaveValue(today());
  for (const [kind, name] of KINDS) {
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      button(page, name).click(),
    ]);
    expect(download.suggestedFilename()).toBe(`gofast-${kind}-${from}-${today()}.csv`);
    expect(asked.at(-1)).toEqual({ kind, from, to: today() });
  }
  expect(asked).toHaveLength(KINDS.length);
  expect(fake.unexpected).toEqual([]);
});

test("FIN-09 DR26: 367 days is refused on the Au field with no call, 366 days is sent", async ({
  page,
}) => {
  const { asked } = await signIn(page, "accountant");
  await page.goto("/fr/comptabilite");
  await period(page, "2026-01-01", "2027-01-02");
  await button(page, "Factures").click();
  const to = card(page).getByLabel("Au", { exact: true });
  await expect(to).toHaveAttribute("aria-invalid", "true");
  await expect(to).toHaveAccessibleDescription("La période ne peut pas dépasser 366 jours.");
  await expect(to).toBeFocused();
  // To before from.
  await period(page, "2026-02-02", "2026-02-01");
  await button(page, "Factures").click();
  await expect(to).toHaveAccessibleDescription(
    "La date de fin doit être égale ou postérieure à la date de début.",
  );
  await card(page).getByLabel("Du", { exact: true }).fill("");
  await button(page, "Factures").click();
  await expect(to).toHaveAccessibleDescription("Choisissez deux dates valides.");
  expect(asked).toEqual([]);

  await period(page, "2026-01-01", "2027-01-01");
  await expect(to).not.toHaveAttribute("aria-invalid", "true");
  await Promise.all([page.waitForEvent("download"), button(page, "Factures").click()]);
  expect(asked).toEqual([{ kind: "invoices", from: "2026-01-01", to: "2027-01-01" }]);
});

test("FIN-09: an export that stalls has a minute, then the screen says it failed and can be asked again", async ({
  page,
}) => {
  await signIn(page, "accountant");
  await stallBody(page, PATH);
  await page.clock.install();
  await page.goto("/fr/comptabilite");
  const invoices = page.getByRole("button", { name: "Factures", exact: true });
  await invoices.click();
  await expect(invoices).toHaveAttribute("aria-busy", "true");
  // A big file on a slow line: the 10 s of the other calls must not cut it.
  await page.clock.runFor(59_000);
  await expect(invoices).toHaveAttribute("aria-busy", "true");
  await page.clock.runFor(2_000);
  await expect(page.locator("main").getByRole("alert")).toBeVisible();
  await expect(invoices).toHaveAttribute("aria-busy", "false");
});

test("FIN-09 DR26: a 400 tooLong of the API is shown on the Au field", async ({ page }) => {
  const { asked } = await signIn(page, "accountant", {
    status: 400,
    body: {
      error: {
        code: "VALIDATION_FAILED",
        message: "SERVER TEXT, never shown",
        fields: [{ name: "to", reason: "tooLong" }],
        trace_id: "tr-e2e",
      },
    },
  });
  await page.goto("/fr/comptabilite");
  await button(page, "Règlements").click();
  await expect(card(page).getByLabel("Au", { exact: true })).toHaveAccessibleDescription(
    "La période ne peut pas dépasser 366 jours.",
  );
  expect(asked).toHaveLength(1);
  await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
});

for (const status of [403, 500]) {
  test(`FIN-09: a ${status} of the export shows a general error line and downloads nothing`, async ({
    page,
  }) => {
    const reply = apiError(status, "X") as { status: number; body: unknown };
    await signIn(page, "accountant", reply);
    let downloads = 0;
    page.on("download", () => downloads++);
    await page.goto("/fr/comptabilite");
    await button(page, "Factures").click();
    await expect(page.locator("main").getByRole("alert")).toHaveText(
      "L'export a échoué. Réessayez.",
    );
    expect(downloads).toBe(0);
  });
}

const monthStart = () => `${today().slice(0, 8)}01`;
const main = (page: Page) => page.locator("main");
const table = (page: Page, name: string) => main(page).getByRole("table", { name });
const entries = (page: Page) => main(page).locator("tbody[data-entry]");
const tab = (page: Page, name: string) => main(page).getByRole("tab", { name });

for (const role of ["management", "operations", "accountant", "admin"] as const) {
  test(`DR02 GES-05: ${role} reads the journal and the ledger`, async ({ page }) => {
    const { fake, asked, reads } = await signIn(page, role);
    await page.goto("/fr/comptabilite");
    await expect(page.locator("main h1")).toHaveText("Comptabilité");
    await expect(entries(page)).toHaveCount(ENTRIES.length);
    expect(reads).toEqual([`/v1/accounting-journal?from=${monthStart()}&to=${today()}`]);
    await tab(page, "Grand livre").click();
    await expect(table(page, "Mouvements du compte").locator("tbody tr")).toHaveCount(2);
    expect(reads.at(-1)).toBe(
      `/v1/accounting-ledger?from=${monthStart()}&to=${today()}&account=customers`,
    );
    // Only the accountant has DR26.
    await expect(card(page)).toHaveCount(role === "accountant" ? 1 : 0);
    expect(asked).toEqual([]);
    expect(fake.unexpected).toEqual([]);
  });
}

test("GES-05 the journal shows each entry once, its accounts, [COMPTE], the invoice links and the totals of the period", async ({
  page,
}) => {
  await signIn(page, "accountant");
  await page.goto("/fr/comptabilite");
  const sale = entries(page).filter({ hasText: "Facture" }).first();
  await expect(entries(page)).toHaveCount(3);
  await expect(main(page).locator('tbody[data-entry="invoice:12"] tr')).toHaveCount(4);
  await expect(main(page).locator('tbody[data-entry="invoice:12"]')).toContainText(
    "Facture FAC-2026-0000012 · Maison Rim",
  );
  await expect(sale).toBeVisible();
  await expect(main(page).locator('tbody[data-entry="payment:88"]')).toContainText(
    "Règlement VIR-88 de FAC-2026-0000012 · Maison Rim",
  );
  const cash = main(page).locator('tbody[data-entry="freightCollected:7"]');
  await expect(cash).toContainText("Espèces reçues par le livreur, commande FG-7K3M9Q");
  await expect(cash.getByText("[COMPTE]")).toHaveCount(2);
  await expect(cash).toContainText("Espèces chez les livreurs");
  await expect(
    main(page).locator('tbody[data-entry="payment:88"]').getByRole("link"),
  ).toHaveAttribute("href", `/fr/factures/${INVOICE_ID}`);
  await expect(cash.getByRole("link")).toHaveCount(0);
  const totals = main(page).locator('dl[aria-label="Totaux de la période"]');
  await expect(totals).toContainText("Total débit2 046,500");
  await expect(totals).toContainText("Total crédit2 046,500");
  await expect(main(page).getByText("Plan comptable à valider")).toBeVisible();
});

test("GES-05 the journal, the account, the tab and the days are sent and stay in the address", async ({
  page,
}) => {
  const { reads } = await signIn(page, "accountant");
  await page.goto("/fr/comptabilite?du=2026-10-01&au=2026-10-31");
  await expect(entries(page)).toHaveCount(3);
  await main(page).getByRole("combobox", { name: "Journal" }).selectOption({ label: "Banque" });
  await expect(page).toHaveURL(/journal=bank/);
  await expect
    .poll(() => reads.at(-1))
    .toBe("/v1/accounting-journal?from=2026-10-01&to=2026-10-31&journal=bank");
  await tab(page, "Grand livre").click();
  await expect(page).toHaveURL(/onglet=grand-livre/);
  await main(page)
    .getByLabel("Compte", { exact: true })
    .selectOption({ label: "[COMPTE] · Caisse" });
  await expect
    .poll(() => reads.at(-1))
    .toBe("/v1/accounting-ledger?from=2026-10-01&to=2026-10-31&account=cashDesk");
  await days(page).getByLabel("Du", { exact: true }).fill("2026-10-15");
  await expect
    .poll(() => reads.at(-1))
    .toBe("/v1/accounting-ledger?from=2026-10-15&to=2026-10-31&account=cashDesk");
  await page.reload();
  await expect(tab(page, "Grand livre")).toHaveAttribute("aria-selected", "true");
  await expect(main(page).getByLabel("Compte", { exact: true })).toHaveValue("cashDesk");
});

test("GES-05 the ledger shows the opening balance, the running balance and the closing one", async ({
  page,
}) => {
  await signIn(page, "management");
  await page.goto("/fr/comptabilite?onglet=grand-livre");
  const rows = table(page, "Mouvements du compte").locator("tbody tr");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText(/1\s688,000.*Débiteur/);
  await expect(rows.last()).toContainText(/12,000.*Créditeur/);
  const bands = main(page).locator("dl");
  await expect(bands.first()).toContainText(/Solde d'ouverture50,000.*Débiteur/);
  await expect(bands.last()).toContainText(/Total crédit1\s700,000/);
  await expect(bands.last()).toContainText(/Solde de clôture12,000.*Créditeur/);
});

test("GES-05 Load more sends the cursor, adds the entries and keeps the totals", async ({
  page,
}) => {
  const { reads } = await signIn(page, "accountant", undefined, {
    journal: (query) => ({
      status: 200,
      body: query.get("cursor")
        ? { ...JOURNAL, items: OLDER }
        : { ...JOURNAL, next_cursor: "page2" },
    }),
  });
  await page.goto("/fr/comptabilite");
  await expect(entries(page)).toHaveCount(3);
  await main(page).getByRole("button", { name: "Afficher plus" }).click();
  await expect(entries(page)).toHaveCount(3 + OLDER.length);
  expect(reads.at(-1)).toContain("cursor=page2");
  for (const text of [
    "Avoir AV-2026-0000001 sur FAC-2026-0000012 · Maison Rim",
    "Annulation du règlement VIR-12 de FAC-2026-0000012 · Maison Rim",
    "Remboursement RB-4 de l'avoir AV-2026-0000001 · Maison Rim",
    "COD reçu, commande FG-2P8X4T",
    "Comptage de caisse RC-000031",
    "Reversement COD VIR-90 · Atelier Nour",
  ])
    await expect(main(page)).toContainText(text);
  await expect(main(page).locator('dl[aria-label="Totaux de la période"]')).toContainText(
    "2 046,500",
  );
});

test("GES-05 an empty period and an empty account say so", async ({ page }) => {
  await signIn(page, "accountant", undefined, {
    journal: () => ({
      status: 200,
      body: { items: [], totals: { debit_millimes: 0, credit_millimes: 0 }, next_cursor: null },
    }),
    ledger: () => ({ status: 200, body: { ...LEDGER, items: [] } }),
  });
  await page.goto("/fr/comptabilite");
  await expect(main(page)).toContainText("Aucune écriture sur cette période.");
  await tab(page, "Grand livre").click();
  await expect(main(page)).toContainText("Aucun mouvement sur ce compte pour cette période.");
  await expect(main(page)).toContainText("Solde de clôture");
});

for (const [view, path] of [
  ["journal", "/fr/comptabilite"],
  ["ledger", "/fr/comptabilite?onglet=grand-livre"],
] as const) {
  test(`GES-05 the ${view}: a 500 shows an error and Réessayer reads again`, async ({ page }) => {
    let fail = true;
    const answer =
      (body: unknown): Answer =>
      () =>
        fail ? (apiError(500, "X") as { status: number }) : { status: 200, body };
    await signIn(page, "admin", undefined, {
      journal: answer(JOURNAL),
      ledger: answer(LEDGER),
    });
    await page.goto(path);
    await expect(main(page).getByRole("alert")).toContainText(
      "Impossible de charger les écritures.",
    );
    fail = false;
    await main(page).getByRole("button", { name: "Réessayer" }).click();
    await expect(main(page).getByRole("table")).toBeVisible();
  });
}

test("GES-05 a period refused here is never sent, and a 400 of the API is said", async ({
  page,
}) => {
  const { reads } = await signIn(page, "accountant", undefined, {
    journal: () => apiError(400, "VALIDATION_FAILED") as { status: number },
  });
  await page.goto("/fr/comptabilite?du=2026-01-01&au=2027-01-02");
  const to = days(page).getByLabel("Au", { exact: true });
  await expect(to).toHaveAccessibleDescription("La période ne peut pas dépasser 366 jours.");
  await expect(main(page).getByRole("table")).toHaveCount(0);
  expect(reads).toEqual([]);
  await page.goto("/fr/comptabilite?du=2026-02-02&au=2026-02-01");
  await expect(to).toHaveAccessibleDescription(
    "La date de fin doit être égale ou postérieure à la date de début.",
  );
  expect(reads).toEqual([]);
  await page.goto("/fr/comptabilite");
  await expect(main(page).getByRole("alert")).toHaveText(
    "La demande a été refusée. Vérifiez la période.",
  );
  await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
});

test("FIN-09 DR02: agent, logistics, customer service and cashier get no access, and the export is never asked", async ({
  page,
}) => {
  for (const role of ["agent", "logistics", "customer_service", "cashier"] as const) {
    const { asked } = await signIn(page, role);
    await page.goto("/fr/comptabilite");
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    await expect(
      page
        .getByRole("navigation", { name: "Back-office" })
        .getByRole("link", { name: "Comptabilité" }),
    ).toHaveCount(0);
    expect(asked).toEqual([]);
    await page.unroute("**/v1/**");
    await page.unroute(`**${PATH}**`);
  }
});

for (const [view, query] of [
  ["journal", ""],
  ["ledger", "?onglet=grand-livre"],
] as const) {
  for (const locale of LOCALES.filter((l) => l.code !== "en")) {
    for (const viewport of VIEWPORTS) {
      test(`GES-05 A24 ${view} in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
        browser,
        baseURL,
      }) => {
        const context = await browser.newContext({ baseURL, viewport, deviceScaleFactor: 2 });
        const page = await context.newPage();
        const { fake } = await signIn(page, "accountant");
        await page.goto(`/${locale.code}/comptabilite${query}`);
        await expect(page.locator('input[type="date"]')).toHaveCount(4);
        await expect(page.locator("main table")).toBeVisible();
        await checkPage(page, locale);
        // Every column is in view: the table never scrolls sideways.
        const hidden = await page
          .locator("main table")
          .evaluate((el) => el.parentElement!.scrollWidth - el.parentElement!.clientWidth);
        expect(hidden).toBeLessThanOrEqual(0);
        const shots = process.env.SHOTS_DIR ?? "test-results/shots";
        const phone = viewport.width < 600 ? "-phone" : "";
        await page.screenshot({
          path: `${shots}/${view}${phone}-${locale.code}.png`,
          fullPage: true,
        });
        expect(fake.unexpected).toEqual([]);
        await context.close();
      });
    }
  }
}
