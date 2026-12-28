import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import {
  BALANCE,
  CLEAN,
  ENTRIES,
  INVOICE_ID,
  JOURNAL,
  LEDGER,
  MONTHS,
  OLDER,
  REOPENED_MONTHS,
  closing,
} from "./accounting-fixtures";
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
import { downloadsOf, hold } from "./held";
import { TODAY, TODAY_AT, onToday } from "./today";

// GES-05 INV9 FIN-09 DR02 DR26 (A24 Comptabilité), against a faked /v1: the journals, the ledger, the trial balance, the month closing and
// the accountant export of INV6.

type Role = Parameters<typeof me>[0] & string;
type Answer = (query: URLSearchParams) => { status: number; body?: unknown };
type Reply = { status: number; body?: unknown } | "abort";
type Books = {
  journal?: Answer;
  ledger?: Answer;
  balance?: Answer;
  months?: () => Reply;
  /** POST close or reopen; `month` is the one of the path. */
  step?: (step: "close" | "reopen", month: string, body: unknown) => Reply;
};
const PATH = "/v1/accounting-export";

/** Signs a role in; the export answers a CSV, or the given refusal. `asked` holds every query sent to the export. */
async function signIn(
  page: Page,
  role: Role,
  refusal?: { status: number; body: unknown },
  books: Books = {},
) {
  await onToday(page);
  const reads: string[] = [];
  const steps: { path: string; body: unknown }[] = [];
  const handler = ({ method, path, search, body }: Call) => {
    const step = /^\/v1\/accounting-months\/([^/]+)\/(close|reopen)$/.exec(path);
    if (step && method === "POST") {
      steps.push({ path, body });
      return books.step?.(step[2] as "close" | "reopen", step[1]!, body);
    }
    if (path === "/v1/accounting-months") {
      reads.push(path);
      return books.months?.() ?? { status: 200, body: MONTHS };
    }
    const query = new URLSearchParams(search);
    const answer =
      path === "/v1/accounting-journal"
        ? (books.journal ?? (() => ({ status: 200, body: JOURNAL })))
        : path === "/v1/accounting-ledger"
          ? (books.ledger ?? (() => ({ status: 200, body: LEDGER })))
          : path === "/v1/accounting-balance"
            ? (books.balance ?? (() => ({ status: 200, body: BALANCE })))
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
  return { fake, asked, reads, steps };
}

/** The months read apart from the books, so `reads.at(-1)` stays the last read of a table. */
const books = (reads: string[]) => reads.filter((r) => !r.startsWith("/v1/accounting-months"));

const today = () => TODAY;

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
  await page.clock.install({ time: TODAY_AT });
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
  // The error is of the period asked: another period starts without it.
  await exportFrom(page).fill("2026-12-02");
  await expect(page.locator("main").getByRole("alert")).toHaveCount(0);
});

/** The page has other periods: this is the first day of the export card. */
const exportFrom = (page: Page) =>
  page.locator('section[aria-labelledby="export-title"]').getByLabel("Du", { exact: true });

/** The export answers a file that names its period; the first one is held until `release()`. */
async function openHeldExport(page: Page) {
  await signIn(page, "accountant");
  await page.route(`**${PATH}?*`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/csv",
      body: `from ${new URL(route.request().url()).searchParams.get("from")}`,
    }),
  );
  const release = await hold(page, (url) => url.pathname === PATH);
  await page.goto("/fr/comptabilite");
  const invoices = page.getByRole("button", { name: "Factures", exact: true });
  await invoices.click();
  await expect(invoices).toHaveAttribute("aria-busy", "true");
  const finish = async () => {
    const old = page.waitForResponse((r) => new URL(r.url()).pathname === PATH);
    release();
    await (await old).finished();
  };
  return { invoices, finish, downloads: downloadsOf(page) };
}

test("FIN-09: a period changed during the export: no file of the old period", async ({ page }) => {
  const { invoices, finish, downloads } = await openHeldExport(page);
  await exportFrom(page).fill("2026-12-02");
  await expect(invoices).toHaveAttribute("aria-busy", "false");
  await finish();
  const next = page.waitForEvent("download");
  await invoices.click();
  expect(readFileSync(await (await next).path(), "utf8")).toBe("from 2026-12-02");
  expect(downloads).toHaveLength(1);
});

test("FIN-09: leaving the page during the export: no file", async ({ page }) => {
  const { invoices, finish, downloads } = await openHeldExport(page);
  await page.getByRole("link", { name: "Factures", exact: true }).first().click();
  await expect(page.locator("main h1")).toHaveText("Factures");
  await finish();
  await page.goBack();
  // Another period, so that a late file of the left export is not taken for the new one.
  await exportFrom(page).fill("2026-12-02");
  const next = page.waitForEvent("download");
  await invoices.click();
  expect(readFileSync(await (await next).path(), "utf8")).toBe("from 2026-12-02");
  expect(downloads).toHaveLength(1);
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
    expect(books(reads)).toEqual([`/v1/accounting-journal?from=${monthStart()}&to=${today()}`]);
    await tab(page, "Grand livre").click();
    await expect(table(page, "Mouvements du compte").locator("tbody tr")).toHaveCount(2);
    expect(books(reads).at(-1)).toBe(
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

test("GES-05 on a phone a long customer name makes its cell taller, nothing is printed over it", async ({
  page,
}) => {
  const [sale, ...rest] = ENTRIES;
  const party = "Société Exemple de Distribution et de Services du Grand Tunis";
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page, "accountant", undefined, {
    journal: () => ({
      status: 200,
      body: { ...JOURNAL, items: [{ ...sale!, source: { ...sale!.source, party } }, ...rest] },
    }),
  });
  await page.goto("/fr/comptabilite");
  const cell = main(page).locator("td").filter({ hasText: party });
  await expect(cell).toBeVisible();
  expect(await cell.evaluate((td) => td.scrollHeight - td.clientHeight)).toBeLessThanOrEqual(1);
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
    .poll(() => books(reads).at(-1))
    .toBe("/v1/accounting-journal?from=2026-10-01&to=2026-10-31&journal=bank");
  await tab(page, "Grand livre").click();
  await expect(page).toHaveURL(/onglet=grand-livre/);
  await main(page)
    .getByLabel("Compte", { exact: true })
    .selectOption({ label: "[COMPTE] · Caisse" });
  await expect
    .poll(() => books(reads).at(-1))
    .toBe("/v1/accounting-ledger?from=2026-10-01&to=2026-10-31&account=cashDesk");
  await days(page).getByLabel("Du", { exact: true }).fill("2026-10-15");
  await expect
    .poll(() => books(reads).at(-1))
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
  expect(books(reads).at(-1)).toContain("cursor=page2");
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
  expect(books(reads)).toEqual([]);
  await page.goto("/fr/comptabilite?du=2026-02-02&au=2026-02-01");
  await expect(to).toHaveAccessibleDescription(
    "La date de fin doit être égale ou postérieure à la date de début.",
  );
  expect(books(reads)).toEqual([]);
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
  for (const locale of LOCALES) {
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

// ---- XA10: the trial balance and the month closing --------------------------------------------------------------------------------------

const NOW = new Date("2026-11-18T09:00:00Z");
const closeCard = (page: Page) => page.getByRole("region", { name: "Avant la clôture" });
const closedList = (page: Page) => page.getByRole("region", { name: "Derniers mois clôturés" });
const closeButton = (page: Page) =>
  closeCard(page).getByRole("button", { name: "Clôturer le mois" });
const dialog = (page: Page) => page.getByRole("dialog");

async function open(page: Page, role: Role, api: Books = {}, path = "/fr/comptabilite") {
  const signed = await signIn(page, role, undefined, api);
  await page.clock.setFixedTime(NOW);
  await page.goto(path);
  return signed;
}

test("GES-05 the balance shows every account, the totals of each side and a link to its ledger", async ({
  page,
}) => {
  const { reads } = await open(page, "operations");
  await tab(page, "Balance").click();
  await expect(page).toHaveURL(/onglet=balance/);
  const rows = table(page, "Balance des comptes").locator("tbody").first().locator("tr");
  await expect(rows).toHaveCount(10);
  expect(books(reads).at(-1)).toBe("/v1/accounting-balance?from=2026-11-01&to=2026-11-18");
  await expect(rows.first()).toContainText(/411.*Clients.*12\s450,000.*13\s688,000/);
  await expect(rows.nth(5)).toContainText("[COMPTE]");
  const totals = table(page, "Balance des comptes").locator("tbody").last();
  await expect(totals).toContainText("Total");
  await expect(totals).toContainText(/3\s849,000/);
  await rows.first().getByRole("link", { name: "Clients" }).click();
  await expect(page).toHaveURL(/onglet=grand-livre/);
  await expect(tab(page, "Grand livre")).toHaveAttribute("aria-selected", "true");
});

test("GES-05 T: the accountant closes October, the page is read again and says so", async ({
  page,
}) => {
  let closed = false;
  const { reads, steps } = await open(page, "accountant", {
    months: () => ({
      status: 200,
      body: closed
        ? {
            closed_through: "2026-10-31",
            next: { month: "2026-11", ended: false, checks: CLEAN },
            closings: [closing("2026-10"), ...MONTHS.closings],
          }
        : MONTHS,
    }),
    step: () => {
      closed = true;
      return { status: 200, body: closing("2026-10") };
    },
  });
  await expect(main(page)).toContainText("Octobre 2026, en cours de clôture");
  await expect(closeCard(page)).toContainText("2 factures ou avoirs attendent TTN");
  await expect(closeCard(page)).toContainText("Toutes les caisses sont comptées");
  await expect(closeButton(page)).toBeDisabled();
  await expect(closeButton(page)).toHaveAccessibleDescription(
    "Cochez « Banque pointée » pour clôturer.",
  );
  await closeCard(page).getByRole("checkbox", { name: "Banque pointée" }).check();
  await closeButton(page).click();
  await expect(dialog(page)).toContainText("Seule la Direction peut le rouvrir.");
  const before = books(reads).length;
  await dialog(page).getByRole("button", { name: "Clôturer le mois" }).click();
  await expect(main(page).getByRole("status").filter({ hasText: "est clôturé" })).toHaveText(
    "Octobre 2026 est clôturé.",
  );
  expect(steps).toEqual([
    { path: "/v1/accounting-months/2026-10/close", body: { bank_checked: true } },
  ]);
  await expect.poll(() => books(reads).length).toBe(before + 1);
  await expect(main(page)).toContainText("Novembre 2026, mois en cours");
  await expect(closeButton(page)).toBeDisabled();
  await expect(closeButton(page)).toHaveAccessibleDescription(/à partir du 1er décembre 2026/);
  await expect(closedList(page)).toContainText("Octobre 2026");
});

test("GES-05 open cash is shown, linked to the cash desks and must be accepted", async ({
  page,
}) => {
  const { steps } = await open(page, "accountant", {
    months: () => ({
      status: 200,
      body: {
        ...MONTHS,
        next: {
          month: "2026-10",
          ended: true,
          checks: {
            open_cash_sessions: 3,
            undecided_counts: 1,
            ttn_pending: 0,
            expenses_without_receipt: 0,
          },
        },
      },
    }),
    step: () => ({ status: 200, body: closing("2026-10") }),
  });
  await expect(closeCard(page)).toContainText("3 caisses pas encore comptées");
  await expect(closeCard(page)).toContainText("1 comptage à régler");
  await closeCard(page).getByRole("checkbox", { name: "Banque pointée" }).check();
  await expect(closeButton(page)).toBeDisabled();
  await closeCard(page)
    .getByRole("checkbox", { name: /espèces non comptées/ })
    .check();
  await closeButton(page).click();
  await dialog(page).getByRole("button", { name: "Clôturer le mois" }).click();
  await expect.poll(() => steps.length).toBe(1);
  expect(steps[0]!.body).toEqual({ bank_checked: true, open_cash_accepted: true });
});

for (const [status, code, reason, text] of [
  [422, "RULE_REFUSED", "running", "Le mois n'est pas fini : il ne peut pas encore être clôturé."],
  [422, "RULE_REFUSED", "notNext", "Ce mois n'est pas le prochain à clôturer."],
  [422, "RULE_REFUSED", "openCash", "Des caisses ne sont pas encore comptées."],
  [409, "STATE_CONFLICT", "busy", "Redemandez dans un instant."],
  [403, "ACCESS_DENIED", "", "Votre rôle n'a pas le droit d'effectuer cette action."],
  [400, "VALIDATION_FAILED", "invalid", "La demande a été refusée."],
  [0, "", "", "Le service ne répond pas. Réessayez."],
] as const) {
  test(`GES-05 closing refused: ${reason || status || "network"}`, async ({ page }) => {
    const { reads } = await open(page, "accountant", {
      step: () =>
        status === 0
          ? "abort"
          : {
              status,
              body: {
                error: {
                  code,
                  message: "SERVER TEXT",
                  fields: [{ name: "month", reason }],
                  trace_id: "tr-e2e",
                },
              },
            },
    });
    await closeCard(page).getByRole("checkbox", { name: "Banque pointée" }).check();
    await closeButton(page).click();
    await dialog(page).getByRole("button", { name: "Clôturer le mois" }).click();
    await expect(dialog(page).getByRole("alert")).toContainText(text);
    await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
    const months = () => reads.filter((r) => r === "/v1/accounting-months").length;
    const before = months();
    await dialog(page).getByRole("button", { name: "Annuler" }).click();
    // A refusal that shows the page is out of date reads it again.
    const stale = ["running", "notNext", "openCash", "invalid"].includes(reason);
    await expect.poll(months).toBe(before + (stale ? 1 : 0));
  });
}

test("GES-05 management reopens the newest closed month, with a reason", async ({ page }) => {
  const { steps } = await open(page, "management", {
    months: () => ({ status: 200, body: REOPENED_MONTHS }),
    step: () => ({ status: 200, body: closing("2026-09") }),
  });
  await expect(closedList(page)).toContainText("Rouvert par Leila M.");
  await expect(closedList(page)).toContainText("Motif : Avoir oublié");
  await expect(closeButton(page)).toHaveCount(0);
  await expect(closeCard(page).getByRole("checkbox")).toHaveCount(0);
  const reopen = closedList(page).getByRole("button", { name: "Rouvrir" });
  await expect(reopen).toHaveCount(1);
  await expect(
    closedList(page)
      .locator("li")
      .filter({ has: page.getByRole("button", { name: "Rouvrir" }) }),
  ).toContainText("Septembre 2026");
  await reopen.click();
  await dialog(page).getByRole("button", { name: "Rouvrir" }).click();
  const reason = dialog(page).getByLabel("Motif");
  await expect(reason).toHaveAccessibleDescription("Le motif est obligatoire.");
  await expect(reason).toHaveAttribute("maxlength", "500");
  expect(steps).toEqual([]);
  await reason.fill("  Facture à corriger  ");
  await dialog(page).getByRole("button", { name: "Rouvrir" }).click();
  await expect(main(page)).toContainText("Septembre 2026 est rouvert.");
  expect(steps).toEqual([
    { path: "/v1/accounting-months/2026-09/reopen", body: { reason: "Facture à corriger" } },
  ]);
});

for (const [reason, text] of [
  ["notClosed", "Ce mois n'est pas clôturé."],
  ["notLast", "seul le dernier peut être rouvert"],
  ["busy", "Redemandez dans un instant."],
] as const) {
  test(`GES-05 reopening refused: ${reason}`, async ({ page }) => {
    await open(page, "management", {
      step: () => ({
        status: 409,
        body: {
          error: {
            code: "STATE_CONFLICT",
            message: "SERVER TEXT",
            fields: [{ name: "month", reason }],
            trace_id: "tr-e2e",
          },
        },
      }),
    });
    await closedList(page).getByRole("button", { name: "Rouvrir" }).click();
    await dialog(page).getByLabel("Motif").fill("Correction");
    await dialog(page).getByRole("button", { name: "Rouvrir" }).click();
    await expect(dialog(page).getByRole("alert")).toContainText(text);
  });
}

for (const role of ["operations", "admin"] as const) {
  test(`DR02 GES-05: ${role} sees the checklist, with no box and no button`, async ({ page }) => {
    await open(page, role);
    await expect(closeCard(page)).toContainText("2 factures ou avoirs attendent TTN");
    await expect(closeCard(page)).not.toContainText("Banque pointée");
    await expect(closeCard(page).getByRole("button")).toHaveCount(0);
    await expect(closedList(page)).toContainText("Septembre 2026");
    await expect(main(page).getByRole("button", { name: "Rouvrir" })).toHaveCount(0);
  });
}

test("GES-05 a period inside closed months is badged; six closings, then all; nothing to close", async ({
  page,
}) => {
  const closings = ["09", "08", "07", "06", "05", "04", "03"].map((m) => closing(`2026-${m}`));
  let next = true;
  await open(
    page,
    "accountant",
    {
      months: () => ({
        status: 200,
        body: { ...MONTHS, closings, next: next ? MONTHS.next : null },
      }),
    },
    "/fr/comptabilite?du=2026-09-01&au=2026-09-30",
  );
  const badge = main(page).getByText("Clôturé", { exact: true });
  // The badge of the period, then one for each of the six months shown.
  await expect(badge).toHaveCount(7);
  await closedList(page)
    .getByRole("button", { name: /Tout afficher/ })
    .click();
  await expect(closedList(page).locator("li")).toHaveCount(7);
  await days(page).getByLabel("Au", { exact: true }).fill("2026-10-01");
  await expect(badge).toHaveCount(7);
  next = false;
  await page.reload();
  await expect(closeCard(page)).toContainText("Aucun mois à clôturer");
});

test("GES-05 the months that cannot be read say so and are asked again", async ({ page }) => {
  let fail = true;
  await open(page, "accountant", {
    months: () =>
      fail ? (apiError(500, "X") as { status: number }) : { status: 200, body: MONTHS },
  });
  await expect(closeCard(page).getByRole("alert")).toContainText(
    "Impossible de charger la clôture.",
  );
  fail = false;
  await closeCard(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(closeCard(page)).toContainText("Octobre 2026");
});

const OPEN_CASH = {
  ...MONTHS,
  next: {
    month: "2026-10",
    ended: true,
    checks: {
      open_cash_sessions: 3,
      undecided_counts: 2,
      ttn_pending: 2,
      expenses_without_receipt: 3,
    },
  },
};
const SHOTS = process.env.SHOTS_DIR ?? "test-results/shots";

for (const [name, role, months, locales, widths] of [
  ["balance", "accountant", MONTHS, ["fr", "ar", "en"], [1440, 360]],
  ["open-cash", "accountant", OPEN_CASH, ["fr"], [1440, 360]],
  ["management", "management", REOPENED_MONTHS, ["fr", "ar", "en"], [1440, 360]],
] as const) {
  for (const locale of LOCALES.filter((l) => (locales as readonly string[]).includes(l.code))) {
    for (const viewport of VIEWPORTS.filter((v) =>
      (widths as readonly number[]).includes(v.width),
    )) {
      test(`GES-05 A24 ${name} in ${locale.code} at ${viewport.width}px: closing, no horizontal scroll, axe`, async ({
        browser,
        baseURL,
      }) => {
        const context = await browser.newContext({ baseURL, viewport, deviceScaleFactor: 2 });
        const page = await context.newPage();
        const path = `/${locale.code}/comptabilite${name === "balance" ? "?onglet=balance" : ""}`;
        const { fake } = await open(
          page,
          role,
          { months: () => ({ status: 200, body: months }) },
          path,
        );
        await expect(page.locator("main table")).toBeVisible();
        await expect(page.locator("#closing-title")).toBeVisible();
        await expect(page.locator("#closed-months-title")).toBeVisible();
        await checkPage(page, locale);
        const phone = viewport.width < 600 ? "-phone" : "";
        await page.screenshot({
          path: `${SHOTS}/${name}${phone}-${locale.code}.png`,
          fullPage: true,
        });
        if (role === "accountant" && name === "balance") {
          await page.getByRole("checkbox").check();
          await page.locator("section[aria-labelledby=closing-title]").getByRole("button").click();
          await expect(dialog(page)).toBeVisible();
          await checkPage(page, locale);
          await page.screenshot({ path: `${SHOTS}/dialog${phone}-${locale.code}.png` });
        }
        expect(fake.unexpected).toEqual([]);
        await context.close();
      });
    }
  }
}
