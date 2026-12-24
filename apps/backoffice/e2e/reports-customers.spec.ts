import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me, type Call } from "./helpers";
import { figure, holds, threeFiles, type PdfBody } from "./report-files";
import { customersReport, emptyCustomersReport } from "./reports-customers-fixtures";

// XB4 BO-17 DR32 DR02 T31 (A29 Rapports, the customers report), against a faked /v1.

type Role = Parameters<typeof me>[0] & string;
type Reply = { status: number; body?: unknown };
const PATH = "/v1/reports/customers";
const PDF = "/v1/reports/pdf";
const PERIOD = "?from=2026-12-01&to=2026-12-15";
const NO_MONEY: Role[] = ["agent", "logistics", "customer_service"];

async function signIn(
  page: Page,
  role: Role,
  answer: (from: string, to: string) => Reply = (from, to) => ({
    status: 200,
    body: customersReport(from, to, !NO_MONEY.includes(role)),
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
const table = (page: Page) => page.getByRole("table", { name: "Par client" });
const tile = async (page: Page, id: string) =>
  (await main(page).locator(`[data-tile="${id}"] > div > span`).nth(1).textContent())!;
const BUTTONS = ["Exporter en Excel", "Exporter en PDF", "Exporter en CSV"];

for (const role of ["management", "operations", "accountant", "admin"] as const) {
  test(`T31 DR32: ${role} gets the file, and it gives the figures of the screen`, async ({
    page,
  }) => {
    const { fake, asked, sent } = await signIn(page, role);
    await page.goto(`/fr/rapports/clients${PERIOD}`);
    const rows = table(page).locator("tbody tr");
    // Only 10 lines on screen, but the files have them all.
    await expect(rows).toHaveCount(10);
    const files = await threeFiles(page, () => sent);
    const name = "gofast-rapport-clients-2026-12-01-2026-12-15";
    expect([files.csv.name, files.excel.name, files.pdfFile.name]).toEqual(
      ["csv", "xlsx", "pdf"].map((extension) => `${name}.${extension}`),
    );
    expect(files.pdf).toMatchObject({
      report: "customers",
      lang: "fr",
      from: "2026-12-01",
      to: "2026-12-15",
      generated_at: "2026-12-22T09:30:00Z",
    });
    expect(files.sheets.map((s) => s.name)).toEqual(["Total", "Par client"]);
    expect(files.sheets[0]!.heading.slice(0, 2)).toEqual([
      "Clients",
      "Du 1 décembre 2026 au 15 décembre 2026",
    ]);

    await page.getByRole("button", { name: "Tout afficher" }).click();
    await expect(rows).toHaveCount(15);
    const screen = await rows.evaluateAll((lines) =>
      lines.map((line) => ({
        name: line.querySelector("[data-line]")!.textContent!,
        figures: [...line.querySelectorAll("[data-count], [data-rate], [data-money]")].map(
          (e) => e.textContent!,
        ),
      })),
    );
    expect(files.pdf.tables[1]!.rows.map((r) => r[0])).toEqual(screen.map((l) => l.name));
    for (const line of screen) {
      expect(line.figures).toHaveLength(5);
      expect(
        holds(
          files.pdf,
          line.name,
          line.figures.map((f) => figure(f)!),
        ),
        line.name,
      ).toBe(true);
    }
    // The tiles are the total line of the files.
    const tiles = await Promise.all(
      ["customers", "orders", "revenue", "returned"].map((id) => tile(page, id)),
    );
    expect(
      holds(
        files.pdf,
        "Total",
        tiles.map((v) => figure(v)!),
      ),
    ).toBe(true);

    // The CSV: the same lines, the amount in millimes and as written.
    expect(files.csv.header).toEqual([
      "Du",
      "Au",
      "Regroupement",
      "Ligne",
      "Type",
      "Clients",
      "Commandes",
      "Annulées",
      "Retours",
      "Taux de retour",
      "Chiffre d'affaires (millimes)",
      "Chiffre d'affaires",
    ]);
    const [total, ...lines] = files.csv.lines;
    expect(figure(total![10]!)).toBe(figure(tiles[2]!));
    expect(lines).toHaveLength(screen.length);
    lines.forEach((line, i) => {
      expect(line[3]!.replace(/^'/, "")).toBe(screen[i]!.name);
      expect([line[6], line[7], line[8], line[9], line[11]].map((v) => figure(v!))).toEqual(
        screen[i]!.figures.map((v) => figure(v)),
      );
    });
    expect(lines.map((l) => l[3])).toContain("'=1+1");
    // Built from the report on screen: no second read.
    expect(asked).toHaveLength(1);
    expect(fake.unexpected).toEqual([]);
  });
}

for (const role of NO_MONEY) {
  test(`BO-17 DR32 DR02: ${role} sees no file button and no revenue`, async ({ page }) => {
    await signIn(page, role);
    await page.goto(`/fr/rapports/clients${PERIOD}`);
    await expect(table(page)).toBeVisible();
    for (const name of BUTTONS) await expect(page.getByRole("button", { name })).toHaveCount(0);
    await expect(main(page).locator('[data-tile="revenue"]')).toHaveCount(0);
    await expect(table(page).locator("thead th")).toHaveCount(4);
    await expect(main(page)).not.toContainText("TND");
    await expect(main(page)).not.toContainText("Chiffre d'affaires");
  });
}

test("BO-17 DR32: the cashier gets no access, and the report is never asked", async ({ page }) => {
  const { asked } = await signIn(page, "cashier");
  await page.goto("/fr/rapports/clients");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
  expect(asked).toEqual([]);
});

test("BO-17 DR12: a named customer links to their page for the roles that can open it", async ({
  page,
}) => {
  await signIn(page, "management");
  await page.goto(`/fr/rapports/clients${PERIOD}`);
  await expect(table(page).getByRole("link", { name: "Boutique Yasmine" })).toHaveAttribute(
    "href",
    "/fr/clients/00000000-0000-4000-8000-000000000001",
  );
  await expect(table(page)).toContainText("Nom non renseigné");
  await expect(table(page).getByRole("link", { name: "Nom non renseigné" })).toHaveCount(0);
});

test("BO-17: an empty period says so, with no table and no rate", async ({ page }) => {
  await signIn(page, "management", (f, t) => ({ status: 200, body: emptyCustomersReport(f, t) }));
  await page.goto(`/fr/rapports/clients${PERIOD}`);
  await expect(main(page).getByText("Aucune commande sur cette période.")).toBeVisible();
  await expect(main(page).getByRole("table")).toHaveCount(0);
  expect(await tile(page, "returned")).toBe("0");
  await expect(main(page).locator('[data-tile="returned"]')).not.toContainText("%");
});

test("T31: a failed PDF shows the message, and the next try can succeed", async ({ page }) => {
  const reply: Reply = { status: 500, body: {} };
  const { sent } = await signIn(page, "management", undefined, reply);
  await page.goto(`/fr/rapports/clients${PERIOD}`);
  await page.getByRole("button", { name: "Exporter en PDF" }).click();
  await expect(main(page).getByRole("alert")).toHaveText(
    "Le fichier n'a pas pu être créé. Réessayez.",
  );
  reply.status = 200;
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Exporter en PDF" }).click(),
  ]);
  expect(download.suggestedFilename()).toContain(".pdf");
  await expect(main(page).getByRole("alert")).toHaveCount(0);
  expect(sent).toHaveLength(2);
});

test("T31: a session that ended sends the person to sign-in, with no file", async ({ page }) => {
  const { fake } = await signIn(page, "management");
  let downloads = 0;
  page.on("download", () => downloads++);
  await page.route(`**${PDF}`, (route) => {
    fake.me = null; // GET /v1/me says 401 from now on
    return route.fulfill({ status: 401, contentType: "application/json", body: "{}" });
  });
  await page.goto(`/fr/rapports/clients${PERIOD}`);
  await page.getByRole("button", { name: "Exporter en PDF" }).click();
  await expect(page).toHaveURL(/\/fr\/connexion/);
  expect(downloads).toBe(0);
});

test("T31: a double click sends one PDF request, and the button says it is busy", async ({
  page,
}) => {
  await signIn(page, "management");
  let requests = 0;
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route(`**${PDF}`, async (route) => {
    requests++;
    await held;
    await route.fulfill({ status: 200, contentType: "application/pdf", body: "%PDF" });
  });
  await page.goto(`/fr/rapports/clients${PERIOD}`);
  const button = page.getByRole("button", { name: "Exporter en PDF" });
  await button.dblclick();
  await expect(button).toHaveAttribute("aria-busy", "true");
  const download = page.waitForEvent("download");
  answer();
  await download;
  await expect(button).toHaveAttribute("aria-busy", "false");
  expect(requests).toBe(1);
});

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
  for (const viewport of VIEWPORTS) {
    test(`BO-17 A29 customers in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { fake } = await signIn(page, "management");
      await page.goto(`/${locale.code}/rapports/clients${PERIOD}`);
      await expect(main(page).getByRole("table")).toHaveCount(1);
      await checkPage(page, locale);
      // No tile is wider than its box, as a long amount could be.
      const cut = await main(page)
        .locator("[data-tile] span")
        .evaluateAll((els) => els.map((e) => e.scrollWidth - e.parentElement!.clientWidth));
      expect(Math.max(...cut)).toBeLessThanOrEqual(0);
      const scrolls = await main(page)
        .getByRole("region")
        .evaluateAll((els) => els.map((e) => e.scrollWidth - e.clientWidth));
      expect(Math.max(...scrolls)).toBeLessThanOrEqual(0);
      const shots = process.env.SHOTS_DIR ?? "test-results/shots";
      await page.screenshot({
        path: `${shots}/customers-${locale.code}-${viewport.width}.png`,
        fullPage: true,
      });
      expect(fake.unexpected).toEqual([]);
    });
  }
}
