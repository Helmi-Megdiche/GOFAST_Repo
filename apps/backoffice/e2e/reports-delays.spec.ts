import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { parseCsv } from "./csv";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me, type Call } from "./helpers";
import { expectLinesHeld, threeFiles, type PdfBody } from "./report-files";
import { delaysReport, emptyDelaysReport } from "./reports-delays-fixtures";

// XB3 BO-17 DR32 T31 (A29 Rapports, the delays report), against a faked /v1.

type Role = Parameters<typeof me>[0] & string;
type Reply = { status: number; body?: unknown };
const PATH = "/v1/reports/delays";
const PERIOD = "?from=2026-12-01&to=2026-12-15";

/** Signs a role in; the report answers the period asked, or `answer`. `asked` holds every period sent to it. */
async function signIn(
  page: Page,
  role: Role,
  answer: (from: string, to: string) => Reply = (from, to) => ({
    status: 200,
    body: delaysReport(from, to),
  }),
) {
  await page.clock.setFixedTime(new Date("2026-12-22T10:00:00+01:00"));
  const asked: { from: string; to: string }[] = [];
  const fake = await fakeApi(page, {
    me: me(role),
    handlers: [
      (call: Call) => {
        if (call.method !== "GET" || call.path !== PATH) return undefined;
        const q = new URLSearchParams(call.search);
        const period = { from: q.get("from")!, to: q.get("to")! };
        asked.push(period);
        return answer(period.from, period.to);
      },
    ],
  });
  return { fake, asked };
}

const main = (page: Page) => page.locator("main");
const byService = (page: Page) => page.getByRole("table", { name: "Par offre" });
const byZone = (page: Page) => page.getByRole("table", { name: "Par zone de livraison" });
const exportButton = (page: Page) => page.getByRole("button", { name: "Exporter en CSV" });
const tile = async (page: Page, id: string) =>
  (await main(page).locator(`[data-tile="${id}"] > div > span`).nth(1).textContent())!;

/** The lines of a card as [group, label, orders, on time, rate, late, awaited]. */
const cardLines = (table: ReturnType<typeof byService>, group: string) =>
  table.locator("tbody tr").evaluateAll(
    (rows, g) =>
      rows.map((row) => {
        const [orders, onTime, late, awaited] = [...row.querySelectorAll("[data-count]")].map(
          (e) => e.textContent!,
        );
        return [
          g,
          row.querySelector("[data-line]")!.textContent!,
          orders!,
          onTime!,
          row.querySelector("[data-rate]")!.textContent!,
          late!,
          awaited!,
        ];
      }),
    group,
  );

// The file has plain digits and an empty cell; the screen groups the counts and shows "–".
const plain = (v: string) => (v === "–" ? "" : v.replace(/\s/g, ""));

for (const role of ["management", "operations", "accountant", "admin"] as const) {
  test(`T31 DR32: ${role} gets the file, and it gives the figures of the screen`, async ({
    page,
  }) => {
    const { fake, asked } = await signIn(page, role);
    await page.goto(`/fr/rapports/delais${PERIOD}`);
    await expect(byZone(page)).toBeVisible();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      exportButton(page).click(),
    ]);
    expect(download.suggestedFilename()).toBe("gofast-rapport-delais-2026-12-01-2026-12-15.csv");
    const text = await readFile(await download.path(), "utf8");
    expect(text.startsWith("\uFEFF")).toBe(true);
    const [header, total, ...lines] = parseCsv(text);
    expect(header).toEqual([
      "Du",
      "Au",
      "Regroupement",
      "Ligne",
      "Commandes",
      "À l'heure",
      "Ponctualité",
      "Livrées en retard",
      "Pas encore livrées",
    ]);
    for (const line of [total!, ...lines])
      expect(line.slice(0, 2)).toEqual(["2026-12-01", "2026-12-15"]);

    const tiles = await Promise.all(
      ["orders", "onTime", "late", "awaited"].map((id) => tile(page, id)),
    );
    const [, , , , orders, onTime, rate, late, awaited] = total!;
    expect(tiles.map(plain)).toEqual([orders, rate, late, awaited].map((v) => plain(v!)));
    expect(plain((await main(page).locator('[data-tile="onTime"]').textContent())!)).toContain(
      `Àl'heure:${onTime}sur${orders}`,
    );
    const screen = [
      ...(await cardLines(byService(page), "offre")),
      ...(await cardLines(byZone(page), "zone de livraison")),
    ];
    expect(screen.map(([g, label, ...figures]) => [g, label, ...figures.map(plain)])).toEqual(
      lines.map((l) => [...l.slice(2, 4), ...l.slice(4).map(plain)]),
    );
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
  await page.goto(`/fr/rapports/delais${PERIOD}`);
  await expect(page.locator("main").getByRole("table").first()).toBeVisible();
  const files = await threeFiles(page, () => sent);
  expectLinesHeld(files.csv, files.pdf);
});

for (const role of ["agent", "logistics", "customer_service"] as const) {
  test(`BO-17 DR32: ${role} sees the report without the export button`, async ({ page }) => {
    await signIn(page, role);
    await page.goto(`/fr/rapports/delais${PERIOD}`);
    await expect(byService(page)).toBeVisible();
    await expect(exportButton(page)).toHaveCount(0);
  });
}

test("BO-17 DR32: the cashier gets no access, and the report is never asked", async ({ page }) => {
  const { asked } = await signIn(page, "cashier");
  await page.goto("/fr/rapports/delais");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
  expect(asked).toEqual([]);
});

test("BO-17: an empty period says so, with no table and no rate", async ({ page }) => {
  await signIn(page, "management", (f, t) => ({ status: 200, body: emptyDelaysReport(f, t) }));
  await page.goto(`/fr/rapports/delais${PERIOD}`);
  await expect(main(page).getByText("Aucune commande attendue sur cette période.")).toBeVisible();
  await expect(main(page).getByRole("table")).toHaveCount(0);
  expect(await tile(page, "onTime")).toBe("–");
});

test("BO-17: the period is kept when changing report", async ({ page }) => {
  await signIn(page, "management");
  await page.goto(`/fr/rapports/delais${PERIOD}`);
  await expect(byService(page)).toBeVisible();
  const links = page.getByRole("navigation", { name: "Rapports disponibles" });
  await expect(links.getByRole("link", { name: "Délais" })).toHaveAttribute("aria-current", "page");
  await links.getByRole("link", { name: "Livreurs" }).click();
  await expect(page).toHaveURL(/\/fr\/rapports\/livreurs\?from=2026-12-01&to=2026-12-15$/);
});

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
  for (const viewport of VIEWPORTS) {
    test(`BO-17 A29 delays in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { fake } = await signIn(page, "management");
      await page.goto(`/${locale.code}/rapports/delais${PERIOD}`);
      await expect(main(page).getByRole("table")).toHaveCount(2);
      await checkPage(page, locale);
      // No table scrolls inside its card either.
      const scrolls = await main(page)
        .getByRole("region")
        .evaluateAll((els) => els.map((e) => e.scrollWidth - e.clientWidth));
      expect(Math.max(...scrolls)).toBeLessThanOrEqual(0);
      const shots = process.env.SHOTS_DIR ?? "test-results/shots";
      await page.screenshot({
        path: `${shots}/delays-${locale.code}-${viewport.width}.png`,
        fullPage: true,
      });
      expect(fake.unexpected).toEqual([]);
    });
  }
}
