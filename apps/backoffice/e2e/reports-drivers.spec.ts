import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { parseCsv } from "./csv";
import { LOCALES, VIEWPORTS, apiError, checkPage, fakeApi, me, type Call } from "./helpers";
import { expectLinesHeld, threeFiles, type PdfBody } from "./report-files";
import { driversReport, emptyDriversReport } from "./reports-drivers-fixtures";

// XB3 BO-17 DR32 T31 (A29 Rapports, the drivers report), against a faked /v1.

type Role = Parameters<typeof me>[0] & string;
type Reply = { status: number; body?: unknown };
const PATH = "/v1/reports/drivers";
const PERIOD = "?from=2026-12-01&to=2026-12-15";

/** Signs a role in; the report answers the period asked, or `answer`. `asked` holds every period sent to it. */
async function signIn(
  page: Page,
  role: Role,
  answer: (from: string, to: string) => Reply = (from, to) => ({
    status: 200,
    body: driversReport(from, to),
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
const table = (page: Page) => page.getByRole("table", { name: "Par livreur" });
const exportButton = (page: Page) => page.getByRole("button", { name: "Exporter en CSV" });
const tile = async (page: Page, id: string) =>
  (await main(page).locator(`[data-tile="${id}"] > div > span`).nth(1).textContent())!;

/** The lines of the screen as the file writes them: total from the tiles, then the drivers from the table. */
async function screenLines(page: Page) {
  const tiles = await Promise.all(
    ["missions", "success", "onTime", "late", "claimed", "rating"].map((id) => tile(page, id)),
  );
  const drivers = await table(page)
    .locator("tbody tr")
    .evaluateAll((rows) =>
      rows.map((row) => ({
        name: row.querySelector("[data-line]")!.textContent!,
        counts: [...row.querySelectorAll("[data-count]")].map((e) => e.textContent!),
        rates: [...row.querySelectorAll("[data-rate]")].map((e) => e.textContent!),
      })),
    );
  return { tiles, drivers };
}

// The file has plain digits and an empty cell; the screen groups the counts and shows "–".
const plain = (v: string) => (v === "–" ? "" : v.replace(/\s/g, ""));

for (const role of ["management", "operations", "accountant", "admin"] as const) {
  test(`T31 DR32: ${role} gets the file, and it gives the figures of the screen`, async ({
    page,
  }) => {
    const { fake, asked } = await signIn(page, role);
    await page.goto(`/fr/rapports/livreurs${PERIOD}`);
    const rows = table(page).locator("tbody tr");
    // Only 10 drivers on screen, but the file has them all.
    await expect(rows).toHaveCount(10);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      exportButton(page).click(),
    ]);
    expect(download.suggestedFilename()).toBe("gofast-rapport-livreurs-2026-12-01-2026-12-15.csv");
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
      "Livraisons avec heure promise",
      "À l'heure",
      "Ponctualité",
      "En retard",
      "Livraisons",
      "Livraisons avec réclamation",
      "Notes",
      "Note moyenne",
    ]);
    for (const line of [total!, ...lines])
      expect(line.slice(0, 2)).toEqual(["2026-12-01", "2026-12-15"]);

    await page.getByRole("button", { name: "Tout afficher" }).click();
    await expect(rows).toHaveCount(14);
    const screen = await screenLines(page);
    const [, , , , missions, succeeded, success, timed, onTime, onTimeRate, late, ...rest] = total!;
    const [deliveries, claimed, ratings, average] = rest;
    expect(screen.tiles.map(plain)).toEqual(
      [missions, success, onTimeRate, late, claimed, `${average}/5`].map((v) => plain(v!)),
    );
    // The details of the tiles give the other counts of the total.
    const details = async (id: string) =>
      plain((await main(page).locator(`[data-tile="${id}"]`).textContent())!);
    expect(await details("success")).toContain(`Réussies:${succeeded}sur${missions}`);
    expect(await details("onTime")).toContain(`Àl'heure:${onTime}sur${timed}avec`);
    expect(await details("claimed")).toContain(`sur${deliveries}livraisons`);
    expect(await details("rating")).toContain(`${ratings}notes`);

    expect(screen.drivers).toHaveLength(lines.length);
    screen.drivers.forEach((driver, i) => {
      const [, , group, name, m, s, sRate, t, o, oRate, l, , c, n, a] = lines[i]!;
      expect(group).toBe("livreur");
      // The file guards a formula with an apostrophe.
      expect(name!.replace(/^'/, "")).toBe(driver.name);
      expect(driver.counts.map(plain)).toEqual([m, s, o, l, c, n]);
      expect(driver.rates.map(plain)).toEqual([sRate, oRate, a].map((v) => plain(v!)));
      // The timed deliveries of a line are those on time and those late.
      expect(Number(t)).toBe(Number(o) + Number(l));
    });
    // The deliveries of a line are not on screen: they are those of the answer, and sum to the total.
    const answered = driversReport("2026-12-01", "2026-12-15").by_driver;
    expect(lines.map((l) => Number(l[11]))).toEqual(answered.map((d) => d.deliveries));
    expect(answered.reduce((sum, d) => sum + d.deliveries, 0)).toBe(Number(deliveries));
    expect(lines.map((l) => l[3])).toContain("'=1+1");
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
  await page.goto(`/fr/rapports/livreurs${PERIOD}`);
  await expect(page.locator("main").getByRole("table").first()).toBeVisible();
  const files = await threeFiles(page, () => sent);
  expectLinesHeld(files.csv, files.pdf);
});

for (const role of ["agent", "logistics", "customer_service"] as const) {
  test(`BO-17 DR32: ${role} sees the report without the export button`, async ({ page }) => {
    await signIn(page, role);
    await page.goto(`/fr/rapports/livreurs${PERIOD}`);
    await expect(table(page)).toBeVisible();
    await expect(exportButton(page)).toHaveCount(0);
  });
}

test("BO-17 DR32: the cashier gets no access, and the report is never asked", async ({ page }) => {
  const { asked } = await signIn(page, "cashier");
  await page.goto("/fr/rapports/livreurs");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
  expect(asked).toEqual([]);
});

test("BO-17 DR19: a driver's name links to their page only for the roles that can open it", async ({
  page,
}) => {
  await signIn(page, "logistics");
  await page.goto(`/fr/rapports/livreurs${PERIOD}`);
  await expect(table(page).getByRole("link", { name: "Karim Mejri" })).toHaveAttribute(
    "href",
    "/fr/livreurs/00000000-0000-4000-8000-000000000001",
  );
  // A closed account, for example: no page, so no link, with a name or without.
  for (const name of ["Hatem Louati", "Nom non renseigné"]) {
    await expect(table(page)).toContainText(name);
    await expect(table(page).getByRole("link", { name })).toHaveCount(0);
  }
});

test("BO-17 DR19: an accountant reads the names without links", async ({ page }) => {
  await signIn(page, "accountant");
  await page.goto(`/fr/rapports/livreurs${PERIOD}`);
  await expect(table(page)).toContainText("Karim Mejri");
  await expect(table(page).getByRole("link")).toHaveCount(0);
});

test("BO-17: an empty period says so, with no table and no rate", async ({ page }) => {
  await signIn(page, "management", (f, t) => ({ status: 200, body: emptyDriversReport(f, t) }));
  await page.goto(`/fr/rapports/livreurs${PERIOD}`);
  await expect(main(page).getByText("Aucune course sur cette période.")).toBeVisible();
  await expect(main(page).getByRole("table")).toHaveCount(0);
  expect(await tile(page, "success")).toBe("–");
});

test("BO-17: the period is kept when changing report, and the current one is marked", async ({
  page,
}) => {
  const { asked } = await signIn(page, "management");
  await page.goto("/fr/rapports/livreurs");
  await expect(table(page)).toBeVisible();
  // The default period: the current month, not written in the address.
  expect(asked).toEqual([{ from: "2026-12-01", to: "2026-12-22" }]);
  const links = page.getByRole("navigation", { name: "Rapports disponibles" });
  await expect(links.getByRole("link", { name: "Commandes" })).toHaveAttribute(
    "href",
    "/fr/rapports",
  );
  await expect(links.getByRole("link", { name: "Livreurs" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  // The menu entry stays active on a sub-page.
  await expect(page.getByRole("link", { name: "Rapports", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );

  await page.getByLabel("Du", { exact: true }).fill("2026-10-01");
  await page.getByLabel("Au", { exact: true }).fill("2026-10-31");
  await page.getByRole("button", { name: "Afficher", exact: true }).click();
  await expect(page).toHaveURL(/\/fr\/rapports\/livreurs\?from=2026-10-01&to=2026-10-31$/);
  await expect(main(page).locator("h3")).toHaveText("Du 1 octobre 2026 au 31 octobre 2026");
  await links.getByRole("link", { name: "Délais" }).click();
  await expect(page).toHaveURL(/\/fr\/rapports\/delais\?from=2026-10-01&to=2026-10-31$/);
});

test("BO-17: a failed read shows an error, and retry reads again", async ({ page }) => {
  let failed = false;
  await signIn(page, "operations", (f, t) => {
    if (failed) return { status: 200, body: driversReport(f, t) };
    failed = true;
    return apiError(500, "INTERNAL_ERROR") as Reply;
  });
  await page.goto("/fr/rapports/livreurs");
  await expect(main(page).getByRole("alert")).toContainText("Impossible de charger le rapport.");
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(table(page)).toBeVisible();
});

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
  for (const viewport of VIEWPORTS) {
    test(`BO-17 A29 drivers in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { fake } = await signIn(page, "management");
      await page.goto(`/${locale.code}/rapports/livreurs${PERIOD}`);
      await expect(main(page).getByRole("table")).toHaveCount(1);
      await checkPage(page, locale);
      // No table scrolls inside its card either.
      const scrolls = await main(page)
        .getByRole("region")
        .evaluateAll((els) => els.map((e) => e.scrollWidth - e.clientWidth));
      expect(Math.max(...scrolls)).toBeLessThanOrEqual(0);
      const shots = process.env.SHOTS_DIR ?? "test-results/shots";
      await page.screenshot({
        path: `${shots}/drivers-${locale.code}-${viewport.width}.png`,
        fullPage: true,
      });
      expect(fake.unexpected).toEqual([]);
    });
  }
}
