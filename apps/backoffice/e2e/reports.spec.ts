import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { parseCsv } from "./csv";
import { downloadsOf, hold } from "./held";
import { LOCALES, VIEWPORTS, apiError, checkPage, fakeApi, me, type Call } from "./helpers";
import { expectLinesHeld, threeFiles, type PdfBody } from "./report-files";
import { emptyReport, report } from "./reports-fixtures";
import { TODAY, onToday } from "./today";

// BOR9 BO-17 DR32 T31 (A29 Rapports, the orders report), against a faked /v1.

type Role = Parameters<typeof me>[0] & string;
type Reply = { status: number; body?: unknown };
const PATH = "/v1/reports/orders";
const PERIOD = "?from=2026-12-01&to=2026-12-15";

/** Signs a role in; the report answers the period asked, or `answer`. `asked` holds every query sent to it. */
async function signIn(
  page: Page,
  role: Role,
  answer: (from: string, to: string, n: number) => Reply = (from, to) => ({
    status: 200,
    body: report(from, to),
  }),
) {
  await onToday(page);
  const asked: { from: string; to: string }[] = [];
  const fake = await fakeApi(page, {
    me: me(role),
    handlers: [
      (call: Call) => {
        if (call.method !== "GET" || call.path !== PATH) return undefined;
        const q = new URLSearchParams(call.search);
        const period = { from: q.get("from")!, to: q.get("to")! };
        asked.push(period);
        return answer(period.from, period.to, asked.length - 1);
      },
    ],
  });
  return { fake, asked };
}

const today = () => TODAY;

const main = (page: Page) => page.locator("main");
const from = (page: Page) => page.getByLabel("Du", { exact: true });
const to = (page: Page) => page.getByLabel("Au", { exact: true });
const show = (page: Page) => page.getByRole("button", { name: "Afficher", exact: true });
const exportButton = (page: Page) => page.getByRole("button", { name: "Exporter en CSV" });
const heading = (page: Page) => main(page).locator("h3");
const loaded = (page: Page) =>
  expect(page.getByRole("table", { name: "Par statut" })).toBeVisible();

/** The lines of the screen as [group, label, count, share], from the text of the tile and the tables. */
async function screenLines(page: Page): Promise<string[][]> {
  const total = await main(page)
    .getByText("Commandes sur la période", { exact: true })
    .locator("xpath=following-sibling::span[1]")
    .textContent();
  const list = (name: string, group: string) =>
    page
      .getByRole("table", { name })
      .locator("tbody tr")
      .evaluateAll(
        (rows, g) =>
          rows.map((row) => {
            const cells = row.querySelectorAll("td");
            return [
              g,
              cells[0]!.querySelector("[data-line]")!.textContent!,
              cells[1]!.textContent!,
              cells[2]!.textContent!,
            ];
          }),
        group,
      );
  const zones = (side: number, group: string) =>
    page
      .getByRole("table", { name: "Par zone" })
      .locator("tbody tr")
      .evaluateAll(
        (rows, [s, g]) =>
          rows.map((row) => [
            g as string,
            row.querySelector("[data-line]")!.textContent!,
            row.querySelectorAll("[data-count]")[s as number]!.textContent!,
            row.querySelectorAll("[data-share]")[s as number]!.textContent!,
          ]),
        [side, group] as const,
      );
  return [
    ["Total", "Total", total!, "100,0"],
    ...(await list("Par statut", "statut")),
    ...(await list("Par offre", "offre")),
    ...(await zones(0, "zone de collecte")),
    ...(await zones(1, "zone de livraison")),
    ...(await list("Par client", "client")),
  ];
}

for (const role of ["management", "operations", "accountant", "admin"] as const) {
  test(`T31 DR32: ${role} gets the file, and it gives the figures of the screen`, async ({
    page,
  }) => {
    const { fake, asked } = await signIn(page, role);
    await page.goto(`/fr/rapports${PERIOD}`);
    await loaded(page);
    // Only 10 customers on screen, but the file has them all.
    const customers = page.getByRole("table", { name: "Par client" }).locator("tbody tr");
    await expect(customers).toHaveCount(10);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      exportButton(page).click(),
    ]);
    expect(download.suggestedFilename()).toBe(
      "apex-delivery-rapport-commandes-2026-12-01-2026-12-15.csv",
    );
    const text = await readFile(await download.path(), "utf8");
    expect(text.startsWith("\uFEFF")).toBe(true);
    const [header, ...rows] = parseCsv(text);
    expect(header).toEqual(["Du", "Au", "Regroupement", "Ligne", "Commandes", "Part"]);
    for (const row of rows) expect(row.slice(0, 2)).toEqual(["2026-12-01", "2026-12-15"]);

    await page.getByRole("button", { name: "Tout afficher" }).click();
    await expect(customers).toHaveCount(15);
    const screen = await screenLines(page);
    // The file guards a formula with an apostrophe; the total's share is not on screen.
    const file = rows.map((r) => r.slice(2).map((v, i) => (i === 1 ? v.replace(/^'/, "") : v)));
    screen[0]![3] = file[0]![3]!;
    expect(file[0]![3]).toMatch(/^100,0\s%$/);
    expect(file).toEqual(screen);
    expect(rows.map((r) => r[3])).toContain("'=1+1");
    // Built from the report on screen: no second read.
    expect(asked).toHaveLength(1);
    expect(fake.unexpected).toEqual([]);
  });
}

test("T31 DR32: the Excel file and the PDF hold the lines of the CSV", async ({ page }) => {
  await signIn(page, "management");
  const sent: PdfBody[] = [];
  await page.route("**/v1/reports/pdf", (route) => {
    sent.push(route.request().postDataJSON() as PdfBody);
    return route.fulfill({ status: 200, contentType: "application/pdf", body: "%PDF" });
  });
  await page.goto(`/fr/rapports${PERIOD}`);
  await expect(page.locator("main").getByRole("table").first()).toBeVisible();
  const files = await threeFiles(page, () => sent);
  expectLinesHeld(files.csv, files.pdf);
});

for (const role of ["agent", "logistics", "customer_service"] as const) {
  test(`BO-17 DR32: ${role} sees the report without the export button`, async ({ page }) => {
    await signIn(page, role);
    await page.goto("/fr/rapports");
    await loaded(page);
    await expect(page.locator("main h1")).toHaveText("Rapports");
    await expect(exportButton(page)).toHaveCount(0);
  });
}

test("BO-17 DR32: the cashier gets no access, and the report is never asked", async ({ page }) => {
  const { asked } = await signIn(page, "cashier");
  await page.goto("/fr/rapports");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
  expect(asked).toEqual([]);
});

test("BO-17: the figures, the zone and the customer without a name are shown", async ({ page }) => {
  await signIn(page, "operations");
  await page.goto(`/fr/rapports${PERIOD}`);
  await loaded(page);
  await expect(heading(page)).toHaveText("Du 1er décembre 2026 au 15 décembre 2026");
  await expect(main(page).getByText("Chiffres lus le")).toContainText("10 h 30");
  await expect(page.getByRole("table", { name: "Par statut" }).locator("tbody tr")).toHaveCount(11);
  await expect(page.getByRole("table", { name: "Par zone" })).toContainText("Zone non renseignée");
  await expect(page.getByRole("table", { name: "Par client" })).toContainText("Nom non renseigné");
  await page.getByRole("button", { name: "Tout afficher" }).click();
  await expect(page.getByRole("table", { name: "Par client" })).toContainText("Autres clients (2)");
  await expect(page.getByRole("button", { name: "Tout afficher" })).toHaveCount(0);
});

test("BO-17: an empty period says so, with no table", async ({ page }) => {
  await signIn(page, "management", (f, t) => ({ status: 200, body: emptyReport(f, t) }));
  await page.goto(`/fr/rapports${PERIOD}`);
  await expect(main(page).getByText("Aucune commande sur cette période.")).toBeVisible();
  await expect(main(page).getByRole("table")).toHaveCount(0);
});

test("BO-17: the default is the current month, the period lives in the address", async ({
  page,
}) => {
  const { asked } = await signIn(page, "operations");
  await page.goto("/fr/rapports");
  await loaded(page);
  const first = `${today().slice(0, 8)}01`;
  await expect(from(page)).toHaveValue(first);
  await expect(to(page)).toHaveValue(today());
  expect(asked).toEqual([{ from: first, to: today() }]);

  // Typing alone changes neither the report nor its heading.
  const before = await heading(page).textContent();
  await from(page).fill("2026-10-01");
  await to(page).fill("2026-10-31");
  await expect(heading(page)).toHaveText(before!);
  expect(asked).toHaveLength(1);

  await show(page).click();
  await expect(page).toHaveURL(/\/fr\/rapports\?from=2026-10-01&to=2026-10-31$/);
  await expect(heading(page)).toHaveText("Du 1er octobre 2026 au 31 octobre 2026");
  expect(asked.at(-1)).toEqual({ from: "2026-10-01", to: "2026-10-31" });

  // The same period again reads again.
  await show(page).click();
  await expect.poll(() => asked.length).toBe(3);

  await page.goBack();
  await expect(from(page)).toHaveValue(first);
  await expect(heading(page)).toHaveText(before!);
});

test("BO-17: a bad period is refused on the field at fault, with no call", async ({ page }) => {
  const { asked } = await signIn(page, "operations");
  await page.goto(`/fr/rapports${PERIOD}`);
  await loaded(page);
  await from(page).fill("");
  await show(page).click();
  await expect(from(page)).toHaveAttribute("aria-invalid", "true");
  await expect(from(page)).toHaveAccessibleDescription("Choisissez deux dates valides.");
  await expect(from(page)).toBeFocused();
  await from(page).fill("2026-12-20");
  await expect(from(page)).not.toHaveAttribute("aria-invalid", "true");
  await show(page).click();
  await expect(to(page)).toHaveAccessibleDescription(
    "La date de fin doit être égale ou postérieure à la date de début.",
  );
  await expect(to(page)).toBeFocused();
  await from(page).fill("2025-01-01");
  await show(page).click();
  await expect(to(page)).toHaveAccessibleDescription("La période ne peut pas dépasser 366 jours.");
  expect(asked).toHaveLength(1);
  // The report on screen stays.
  await expect(heading(page)).toHaveText("Du 1er décembre 2026 au 15 décembre 2026");
});

test("BO-17: another period shown while the Excel file is made: no file of the left one", async ({
  page,
}) => {
  await signIn(page, "management");
  await page.goto(`/fr/rapports${PERIOD}`);
  await loaded(page);
  const downloads = downloadsOf(page);
  const excel = page.getByRole("button", { name: "Exporter en Excel" });
  // The code that writes the file is loaded at the first click: that is what is held.
  const chunk = (url: URL) =>
    url.pathname.startsWith("/_next/static/") && url.pathname.endsWith(".js");
  const release = await hold(page, chunk);
  const loadedLate = page.waitForResponse((r) => chunk(new URL(r.url())));
  await excel.click();
  await expect(excel).toHaveAttribute("aria-busy", "true");
  await from(page).fill("2026-10-01");
  await to(page).fill("2026-10-31");
  await show(page).click();
  await expect(heading(page)).toHaveText("Du 1er octobre 2026 au 31 octobre 2026");
  release();
  await (await loadedLate).finished();
  const next = page.waitForEvent("download");
  await excel.click();
  expect((await next).suggestedFilename()).toBe(
    "apex-delivery-rapport-commandes-2026-10-01-2026-10-31.xlsx",
  );
  expect(downloads).toHaveLength(1);
});

test("BO-17: another period shown while the PDF is made: no file of the left one", async ({
  page,
}) => {
  await signIn(page, "management");
  await page.route("**/v1/reports/pdf", (route) => {
    const body = route.request().postDataJSON() as PdfBody;
    return route.fulfill({
      status: 200,
      contentType: "application/pdf",
      body: `%PDF ${body.from}`,
    });
  });
  const release = await hold(page, (url) => url.pathname === "/v1/reports/pdf");
  await page.goto(`/fr/rapports${PERIOD}`);
  await loaded(page);
  const downloads = downloadsOf(page);
  const pdf = page.getByRole("button", { name: "Exporter en PDF" });
  await pdf.click();
  await expect(pdf).toHaveAttribute("aria-busy", "true");
  await from(page).fill("2026-10-01");
  await to(page).fill("2026-10-31");
  await show(page).click();
  await expect(heading(page)).toHaveText("Du 1er octobre 2026 au 31 octobre 2026");
  const old = page.waitForResponse((r) => r.url().endsWith("/v1/reports/pdf"));
  release();
  await (await old).finished();
  const next = page.waitForEvent("download");
  await pdf.click();
  expect(await readFile((await (await next).path())!, "utf8")).toBe("%PDF 2026-10-01");
  expect(downloads).toHaveLength(1);
});

for (const [query, field, message] of [
  ["?from=2026-13-01&to=2026-12-15", "Du", "Choisissez deux dates valides."],
  [
    "?from=2026-02-02&to=2026-02-01",
    "Au",
    "La date de fin doit être égale ou postérieure à la date de début.",
  ],
  ["?from=2025-01-01&to=2026-12-15", "Au", "La période ne peut pas dépasser 366 jours."],
] as const) {
  test(`BO-17: a bad address ${query} shows the error and asks nothing`, async ({ page }) => {
    const { asked } = await signIn(page, "operations");
    await page.goto(`/fr/rapports${query}`);
    const input = page.getByLabel(field, { exact: true });
    await expect(input).toHaveAccessibleDescription(message);
    await expect(input).toBeFocused();
    await expect(main(page).getByRole("table")).toHaveCount(0);
    expect(asked).toEqual([]);
  });
}

test("BO-17: a 400 tooLong of the API is shown on the Au field", async ({ page }) => {
  await signIn(page, "operations", () => ({
    status: 400,
    body: {
      error: {
        code: "VALIDATION_FAILED",
        message: "SERVER TEXT, never shown",
        fields: [{ name: "to", reason: "tooLong" }],
        trace_id: "tr-e2e",
      },
    },
  }));
  await page.goto(`/fr/rapports${PERIOD}`);
  await expect(to(page)).toHaveAccessibleDescription("La période ne peut pas dépasser 366 jours.");
  await expect(to(page)).toBeFocused();
  await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
});

test("BO-17: a slow old answer does not replace a newer one", async ({ page }) => {
  await signIn(page, "operations");
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let oldDone = false;
  await page.route(`**${PATH}?from=2026-09-01**`, async (route) => {
    await held;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(report("2026-09-01", "2026-09-30")),
    });
    oldDone = true;
  });
  await page.goto("/fr/rapports?from=2026-09-01&to=2026-09-30");
  await expect(main(page).getByText("Chargement du rapport…")).toBeVisible();
  await from(page).fill("2026-10-01");
  await to(page).fill("2026-10-31");
  await show(page).click();
  await expect(heading(page)).toHaveText("Du 1er octobre 2026 au 31 octobre 2026");
  release();
  await expect.poll(() => oldDone).toBe(true);
  await page.waitForTimeout(300);
  await expect(heading(page)).toHaveText("Du 1er octobre 2026 au 31 octobre 2026");
});

test("BO-17: a failed read shows an error, and retry reads again", async ({ page }) => {
  await signIn(page, "operations", (f, t, n) =>
    n === 0 ? (apiError(500, "INTERNAL_ERROR") as Reply) : { status: 200, body: report(f, t) },
  );
  await page.goto("/fr/rapports");
  await expect(main(page).getByRole("alert")).toContainText("Impossible de charger le rapport.");
  await expect(main(page).getByRole("table")).toHaveCount(0);
  await page.getByRole("button", { name: "Réessayer" }).click();
  await loaded(page);
});

test("BO-17: a 401 sends the person to sign in", async ({ page }) => {
  const { fake } = await signIn(page, "operations", () => {
    fake.me = null;
    return apiError(401, "AUTH_REQUIRED") as Reply;
  });
  await page.goto("/fr/rapports");
  await expect(page).toHaveURL(/\/fr\/connexion/);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO-17 A29 in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { fake } = await signIn(page, "accountant");
      await page.goto(`/${locale.code}/rapports${PERIOD}`);
      await expect(main(page).getByRole("table")).toHaveCount(4);
      await checkPage(page, locale);
      // No table scrolls inside its card either.
      const scrolls = await main(page)
        .getByRole("region")
        .evaluateAll((els) => els.map((e) => e.scrollWidth - e.clientWidth));
      expect(Math.max(...scrolls)).toBeLessThanOrEqual(0);
      const shots = process.env.SHOTS_DIR ?? "test-results/shots";
      await page.screenshot({
        path: `${shots}/A29-${locale.code}-${viewport.width}.png`,
        fullPage: true,
      });
      expect(fake.unexpected).toEqual([]);
    });
  }
}
