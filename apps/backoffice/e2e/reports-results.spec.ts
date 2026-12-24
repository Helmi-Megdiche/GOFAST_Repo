import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { parseCsv } from "./csv";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me, type Call } from "./helpers";
import { expectLinesHeld, threeFiles, type PdfBody } from "./report-files";
import {
  emptyResultsReport,
  missionsOnlyReport,
  ordersOnlyReport,
  resultsReport,
} from "./reports-results-fixtures";

// XB12 BO-17 DR32 T31 (A29 Rapports, the successes and failures report), against a faked /v1.

type Role = Parameters<typeof me>[0] & string;
type Reply = { status: number; body?: unknown };
const PATH = "/v1/reports/results";
const PERIOD = "?from=2026-12-01&to=2026-12-15";

/** Signs a role in; the report answers the period asked, or `answer`. `asked` holds every period sent to it. */
async function signIn(
  page: Page,
  role: Role,
  answer: (from: string, to: string) => Reply = (from, to) => ({
    status: 200,
    body: resultsReport(from, to),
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
const table = (page: Page, name: string) => page.getByRole("table", { name, exact: true });
const byReason = (page: Page) => table(page, "Motifs d'échec");
const byZone = (page: Page) => table(page, "Par zone");
const byDriver = (page: Page) => table(page, "Par livreur");
const byDelivery = (page: Page) => table(page, "Commandes par zone de livraison");
const exportButton = (page: Page) => page.getByRole("button", { name: "Exporter en CSV" });
const REASONS = [
  "Absent",
  "Injoignable",
  "Colis refusé",
  "Adresse incorrecte",
  "Autre",
  "Colis perdu",
];
const tile = async (page: Page, id: string) =>
  (await main(page).locator(`[data-tile="${id}"] > div > span`).nth(1).textContent())!;
const tileText = async (page: Page, id: string) =>
  plain((await main(page).locator(`[data-tile="${id}"]`).textContent())!);

/** Each line of a card as [label, ...its figures in the order of the screen]. */
const cardLines = (card: ReturnType<typeof table>) =>
  card
    .locator("tbody tr")
    .evaluateAll((rows) =>
      rows.map((row) => [
        row.querySelector("[data-line]")!.textContent!,
        ...[...row.querySelectorAll("[data-count], [data-rate]")].map((e) => e.textContent!),
      ]),
    );

// The file has plain digits and an empty cell; the screen groups the counts and shows "–".
const plain = (v: string) => (v === "–" ? "" : v.replace(/\s/g, ""));
const figures = (lines: string[][]) => lines.map(([label, ...f]) => [label, ...f.map(plain)]);

for (const role of ["management", "operations", "accountant", "admin"] as const) {
  test(`T31 DR32: ${role} gets the file, and it gives the figures of the screen`, async ({
    page,
  }) => {
    const { fake, asked } = await signIn(page, role);
    await page.goto(`/fr/rapports/reussite${PERIOD}`);
    await expect(byDelivery(page)).toBeVisible();
    await page.getByRole("button", { name: "Tout afficher" }).click();
    await expect(byDriver(page).locator("tbody tr")).toHaveCount(12);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      exportButton(page).click(),
    ]);
    expect(download.suggestedFilename()).toBe("gofast-rapport-reussite-2026-12-01-2026-12-15.csv");
    const text = await readFile(await download.path(), "utf8");
    expect(text.startsWith("\uFEFF")).toBe(true);
    const [header, total, ...lines] = parseCsv(text);
    expect(header).toEqual([
      "Du",
      "Au",
      "Regroupement",
      "Ligne",
      "Courses",
      "Réussies",
      "Réussite",
      "Échouées",
      "Absent",
      "Injoignable",
      "Colis refusé",
      "Adresse incorrecte",
      "Autre",
      "Colis perdu",
      "Part des échecs",
      "Commandes",
      "Livrées",
      "Taux de commandes livrées",
      "Non livrées",
      "En cours",
    ]);
    for (const line of [total!, ...lines])
      expect(line.slice(0, 2)).toEqual(["2026-12-01", "2026-12-15"]);

    const [missions, succeeded, rate, failed] = total!.slice(4, 8);
    const [orders, delivered, deliveredRate, orderFailed, awaited] = total!.slice(15);
    expect(
      (
        await Promise.all(
          ["missions", "success", "failed", "orders", "delivered"].map((id) => tile(page, id)),
        )
      ).map(plain),
    ).toEqual([missions, rate, failed, orders, deliveredRate].map((v) => plain(v!)));
    expect(await tileText(page, "success")).toContain(`Réussies:${succeeded}sur${missions}`);
    expect(await tileText(page, "orders")).toContain(
      `Nonlivrées:${orderFailed},encours:${awaited}`,
    );
    expect(await tileText(page, "delivered")).toContain(
      `Livrées:${delivered}sur${Number(delivered) + Number(orderFailed)}terminées`,
    );

    const group = (name: string) => lines.filter((l) => l[2] === name);
    expect(figures(await cardLines(byReason(page)))).toEqual(
      group("motif").map((l) => [l[3], l[7], plain(l[14]!)]),
    );
    // Courses, Réussies and its rate, Échouées, the six reasons.
    const missionLine = (l: string[]) => [l[3], ...l.slice(4, 14).map(plain)];
    expect(figures(await cardLines(byZone(page)))).toEqual(group("zone").map(missionLine));
    expect(figures(await cardLines(byDriver(page)))).toEqual(group("livreur").map(missionLine));
    expect(figures(await cardLines(byDelivery(page)))).toEqual(
      group("zone de livraison").map((l) => [l[3], ...l.slice(15).map(plain)]),
    );
    expect(lines).toHaveLength(6 + 4 + 12 + 4);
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
  await page.goto(`/fr/rapports/reussite${PERIOD}`);
  await expect(page.locator("main").getByRole("table").first()).toBeVisible();
  const files = await threeFiles(page, () => sent);
  expectLinesHeld(
    files.csv,
    files.pdf,
    // The reasons of the total are the lines of their own table, not cells of the total line.
    (line, header) => line[2] === "Total" && Object.values(REASONS).includes(header),
  );
});

for (const role of ["agent", "logistics", "customer_service"] as const) {
  test(`BO-17 DR32: ${role} sees the report without the export button`, async ({ page }) => {
    await signIn(page, role);
    await page.goto(`/fr/rapports/reussite${PERIOD}`);
    await expect(byReason(page)).toBeVisible();
    await expect(exportButton(page)).toHaveCount(0);
  });
}

test("BO-17 DR32: the cashier gets no access, and the report is never asked", async ({ page }) => {
  const { asked } = await signIn(page, "cashier");
  await page.goto("/fr/rapports/reussite");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
  expect(asked).toEqual([]);
});

test("BO-17 DR19: a driver with no page has no link", async ({ page }) => {
  await signIn(page, "management");
  await page.goto(`/fr/rapports/reussite${PERIOD}`);
  await expect(byDriver(page).getByRole("link", { name: "Sami Ben Test" })).toBeVisible();
  await expect(byDriver(page).getByText("Karim Essai")).toBeVisible();
  await expect(byDriver(page).getByRole("link", { name: "Karim Essai" })).toHaveCount(0);
  await expect(byZone(page).getByRole("link")).toHaveCount(0);
});

test("BO-17: an empty period says so, with no table and no rate", async ({ page }) => {
  await signIn(page, "management", (f, t) => ({ status: 200, body: emptyResultsReport(f, t) }));
  await page.goto(`/fr/rapports/reussite${PERIOD}`);
  const empty = main(page).getByText("Aucune course ni commande sur cette période.");
  await expect(empty).toBeVisible();
  await expect(main(page).getByRole("table")).toHaveCount(0);
  expect(await tile(page, "success")).toBe("–");
  expect(await tile(page, "delivered")).toBe("–");
});

test("BO-17: a period with orders and no mission shows the orders only", async ({ page }) => {
  await signIn(page, "management", (f, t) => ({ status: 200, body: ordersOnlyReport(f, t) }));
  await page.goto(`/fr/rapports/reussite${PERIOD}`);
  await expect(byDelivery(page)).toBeVisible();
  await expect(main(page).getByRole("table")).toHaveCount(1);
  await expect(main(page).getByText("Aucune course ni commande")).toHaveCount(0);
  expect(await tile(page, "success")).toBe("–");
});

test("BO-17: a period with missions and no order shows the missions only", async ({ page }) => {
  await signIn(page, "management", (f, t) => ({ status: 200, body: missionsOnlyReport(f, t) }));
  await page.goto(`/fr/rapports/reussite${PERIOD}`);
  await expect(byReason(page)).toBeVisible();
  await expect(main(page).getByRole("table")).toHaveCount(3);
  await expect(byDelivery(page)).toHaveCount(0);
  expect(await tile(page, "delivered")).toBe("–");
});

test("BO-17: the period is kept when changing report", async ({ page }) => {
  await signIn(page, "management");
  await page.goto(`/fr/rapports/reussite${PERIOD}`);
  await expect(byReason(page)).toBeVisible();
  const links = page.getByRole("navigation", { name: "Rapports disponibles" });
  await expect(links.getByRole("link")).toHaveText([
    "Commandes",
    "Réussite et échecs",
    "Livreurs",
    "Délais",
    "Clients",
    "Satisfaction",
  ]);
  await expect(links.getByRole("link", { name: "Réussite et échecs" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await links.getByRole("link", { name: "Délais" }).click();
  await expect(page).toHaveURL(/\/fr\/rapports\/delais\?from=2026-12-01&to=2026-12-15$/);
});

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
  for (const viewport of VIEWPORTS) {
    test(`BO-17 A29 results in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { fake } = await signIn(page, "management");
      await page.goto(`/${locale.code}/rapports/reussite${PERIOD}`);
      await expect(main(page).getByRole("table")).toHaveCount(4);
      await checkPage(page, locale);
      // No table scrolls inside its card either.
      const scrolls = await main(page)
        .getByRole("region")
        .evaluateAll((els) => els.map((e) => e.scrollWidth - e.clientWidth));
      expect(Math.max(...scrolls)).toBeLessThanOrEqual(0);
      const shots = process.env.SHOTS_DIR ?? "test-results/shots";
      await page.screenshot({
        path: `${shots}/results-${locale.code}-${viewport.width}.png`,
        fullPage: true,
      });
      expect(fake.unexpected).toEqual([]);
    });
  }
}
