import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me, type Call } from "./helpers";
import { figure, threeFiles, type PdfBody } from "./report-files";
import { emptySatisfactionReport, satisfactionReport } from "./reports-satisfaction-fixtures";

// XB4 BO-17 DR32 T31 (A29 Rapports, the satisfaction report), against a faked /v1.

type Role = Parameters<typeof me>[0] & string;
type Reply = { status: number; body?: unknown };
const PATH = "/v1/reports/satisfaction";
const PDF = "/v1/reports/pdf";
const PERIOD = "?from=2026-12-01&to=2026-12-15";

async function signIn(
  page: Page,
  role: Role,
  answer: (from: string, to: string) => Reply = (from, to) => ({
    status: 200,
    body: satisfactionReport(from, to),
  }),
  pdf: Reply = { status: 200, body: {} },
) {
  await page.clock.setFixedTime(new Date("2026-12-22T10:00:00+01:00"));
  const asked: string[] = [];
  const sent: PdfBody[] = [];
  const fake = await fakeApi(page, {
    me: me(role),
    handlers: [
      (call: Call) => {
        if (call.method === "POST" && call.path === PDF) {
          sent.push(call.body as PdfBody);
          return pdf;
        }
        if (call.method !== "GET" || call.path !== PATH) return undefined;
        const q = new URLSearchParams(call.search);
        asked.push(call.search);
        return answer(q.get("from")!, q.get("to")!);
      },
    ],
  });
  return { fake, asked, sent };
}

const main = (page: Page) => page.locator("main");
const tile = async (page: Page, id: string) =>
  (await main(page).locator(`[data-tile="${id}"] > div > span`).nth(1).textContent())!;
const BUTTONS = ["Exporter en Excel", "Exporter en PDF", "Exporter en CSV"];
const TABLES = [
  "Par semaine",
  "Par note",
  "Par mot",
  "Réclamations par motif",
  "Notes par livreur",
];

/** The lines of one table of the screen: the label and every figure. */
const screenLines = (page: Page, name: string) =>
  page
    .getByRole("table", { name, exact: true })
    .locator("tbody tr")
    .evaluateAll((rows) =>
      rows.map((row) => ({
        name: row.querySelector("[data-line]")!.textContent!,
        figures: [...row.querySelectorAll("[data-count], [data-rate]")].map((e) => e.textContent!),
      })),
    );

for (const role of ["management", "operations", "accountant", "admin"] as const) {
  test(`T31 DR32: ${role} gets the file, and it gives the figures of the screen`, async ({
    page,
  }) => {
    const { fake, asked, sent } = await signIn(page, role);
    await page.goto(`/fr/rapports/satisfaction${PERIOD}`);
    await expect(main(page).getByRole("table")).toHaveCount(5);
    const files = await threeFiles(page, () => sent);
    const name = "gofast-rapport-satisfaction-2026-12-01-2026-12-15";
    expect([files.csv.name, files.excel.name, files.pdfFile.name]).toEqual(
      ["csv", "xlsx", "pdf"].map((extension) => `${name}.${extension}`),
    );
    expect(files.pdf.report).toBe("satisfaction");
    expect(files.sheets.map((s) => s.name)).toEqual(["Total", ...TABLES]);

    await page.getByRole("button", { name: "Tout afficher" }).click();
    await expect(
      page.getByRole("table", { name: "Notes par livreur" }).locator("tbody tr"),
    ).toHaveCount(12);
    for (const [i, title] of TABLES.entries()) {
      const screen = await screenLines(page, title);
      const table = files.pdf.tables[i + 1]!;
      expect(table.title).toBe(title);
      expect(table.rows).toHaveLength(screen.length);
      screen.forEach((line, r) => {
        const row = table.rows[r]!;
        // A week is two dates in the files and one label on screen.
        if (i > 0) expect(row[0]).toBe(line.name);
        expect(row.slice(i === 0 ? 2 : 1).map(figure)).toEqual(line.figures.map(figure));
      });
    }
    // The tiles are the total of the files.
    const [average, ratings, claims] = await Promise.all(
      ["average", "ratings", "claims"].map((id) => tile(page, id)),
    );
    const total = files.pdf.tables[0]!.rows[0]!;
    expect([total[4], total[1], total[5]].map((v) => figure(v!))).toEqual(
      [average!.split("/")[0]!, ratings!, claims!].map(figure),
    );
    await expect(main(page).locator('[data-tile="ratings"]')).toContainText(
      `Clients : ${total[2]}, destinataires : ${total[3]}`,
    );

    // The CSV: one line per line of the screen, after the total.
    const [header, lines] = [files.csv.header, files.csv.lines];
    expect(header).toEqual([
      "Du",
      "Au",
      "Regroupement",
      "Ligne",
      "Notes",
      "Notes des clients",
      "Notes des destinataires",
      "Note moyenne",
      "Réclamations",
      "Part",
    ]);
    const shown = (await Promise.all(TABLES.map((t) => screenLines(page, t)))).flat();
    expect(lines).toHaveLength(1 + shown.length);
    expect(lines.slice(1).map((l) => l[3]!.replace(/^'/, ""))).toEqual(shown.map((l) => l.name));
    lines.slice(1).forEach((line, i) => {
      expect(
        line
          .slice(4)
          .filter((v) => v !== "")
          .map(figure),
      ).toEqual(shown[i]!.figures.map(figure).filter((v) => v !== null));
    });
    expect(lines.map((l) => l[3])).toContain("'=1+1");
    expect(asked).toHaveLength(1);
    expect(fake.unexpected).toEqual([]);
  });
}

for (const role of ["agent", "logistics", "customer_service"] as const) {
  test(`BO-17 DR32: ${role} sees the report without the file buttons`, async ({ page }) => {
    await signIn(page, role);
    await page.goto(`/fr/rapports/satisfaction${PERIOD}`);
    await expect(main(page).getByRole("table")).toHaveCount(5);
    for (const name of BUTTONS) await expect(page.getByRole("button", { name })).toHaveCount(0);
    await expect(main(page)).not.toContainText("TND");
  });
}

test("BO-17 DR32: the cashier gets no access, and the report is never asked", async ({ page }) => {
  const { asked } = await signIn(page, "cashier");
  await page.goto("/fr/rapports/satisfaction");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
  expect(asked).toEqual([]);
});

test("BO-17 DR19: a driver's name links to their page only for the roles that can open it", async ({
  page,
}) => {
  await signIn(page, "logistics");
  await page.goto(`/fr/rapports/satisfaction${PERIOD}`);
  const table = page.getByRole("table", { name: "Notes par livreur" });
  await expect(table.getByRole("link", { name: "Karim Mejri" })).toHaveAttribute(
    "href",
    "/fr/livreurs/00000000-0000-4000-8000-000000000001",
  );
  await expect(table).toContainText("Hatem Louati");
  await expect(table.getByRole("link", { name: "Hatem Louati" })).toHaveCount(0);
});

test("BO-17: an empty period says so, with no table and no average", async ({ page }) => {
  await signIn(page, "management", (f, t) => ({
    status: 200,
    body: emptySatisfactionReport(f, t),
  }));
  await page.goto(`/fr/rapports/satisfaction${PERIOD}`);
  await expect(main(page).getByText("Aucune note ni réclamation sur cette période.")).toBeVisible();
  await expect(main(page).getByRole("table")).toHaveCount(0);
  expect(await tile(page, "average")).toBe("–");
});

test("T31: a failed PDF shows the message", async ({ page }) => {
  await signIn(page, "management", undefined, { status: 500, body: {} });
  await page.goto(`/fr/rapports/satisfaction${PERIOD}`);
  await page.getByRole("button", { name: "Exporter en PDF" }).click();
  await expect(main(page).getByRole("alert")).toHaveText(
    "Le fichier n'a pas pu être créé. Réessayez.",
  );
});

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
  for (const viewport of VIEWPORTS) {
    test(`BO-17 A29 satisfaction in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { fake } = await signIn(page, "management");
      await page.goto(`/${locale.code}/rapports/satisfaction${PERIOD}`);
      await expect(main(page).getByRole("table")).toHaveCount(5);
      await checkPage(page, locale);
      const scrolls = await main(page)
        .getByRole("region")
        .evaluateAll((els) => els.map((e) => e.scrollWidth - e.clientWidth));
      expect(Math.max(...scrolls)).toBeLessThanOrEqual(0);
      const shots = process.env.SHOTS_DIR ?? "test-results/shots";
      await page.screenshot({
        path: `${shots}/satisfaction-${locale.code}-${viewport.width}.png`,
        fullPage: true,
      });
      expect(fake.unexpected).toEqual([]);
    });
  }
}
