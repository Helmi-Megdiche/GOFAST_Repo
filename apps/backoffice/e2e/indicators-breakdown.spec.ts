import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, apiError, checkPage, fakeApi, me, type Call } from "./helpers";
import { breakdown, indicators, type Breakdown } from "./indicators-fixtures";

// GES-08 DR02 (A30 Direction, the month by delivery zone and by offer), against a faked /v1.

type Reply = { status: number; body?: unknown };
const PATH = "/v1/indicators/breakdown";
const ZONES = "Résultats par zone de livraison";
const OFFERS = "Résultats par offre";

/** `answer` is that of the breakdown; `asked` holds every month it was asked. */
async function signIn(
  page: Page,
  answer: (month: string, n: number) => Reply = (month) => ({
    status: 200,
    body: breakdown(month),
  }),
  role: Parameters<typeof me>[0] & string = "operations",
) {
  await page.clock.setFixedTime(new Date("2026-12-22T10:00:00Z"));
  const asked: string[] = [];
  const fake = await fakeApi(page, {
    me: me(role),
    handlers: [
      (call: Call) => {
        if (call.method !== "GET") return undefined;
        const month = new URLSearchParams(call.search).get("month")!;
        if (call.path === "/v1/indicators") return { status: 200, body: indicators(month) };
        if (call.path !== PATH) return undefined;
        asked.push(month);
        return answer(month, asked.length - 1);
      },
    ],
  });
  return { fake, asked };
}

const main = (page: Page) => page.locator("main");
const section = (page: Page, name: string) =>
  main(page).locator("section", {
    has: page.getByRole("heading", { level: 2, name, exact: true }),
  });
/** The cells of the lines of a section as written (the name first), spaces made plain, column names left out. */
const cells = (page: Page, name: string) =>
  section(page, name)
    .locator("tbody tr")
    .evaluateAll((rows) =>
      rows.map((row) =>
        [...row.querySelectorAll("td")].map((td) => {
          const copy = td.cloneNode(true) as HTMLElement;
          copy.querySelectorAll("[aria-hidden]").forEach((e) => e.remove());
          const of = copy.querySelector("[data-of]");
          const text = of
            ? `${copy.querySelector("[data-rate]")!.textContent}|${of.textContent}`
            : copy.textContent;
          return text!.replace(/\s/g, " ");
        }),
      ),
    );
const number = (text: string) => Number(text.replace(/[^\d-]/g, "") || 0);

test("GES-08: every figure is that of the answer, and the columns add up to the total", async ({
  page,
}) => {
  const { fake, asked } = await signIn(page);
  await page.goto("/fr/direction?month=2026-11");
  expect(
    await (async () => {
      await expect(section(page, ZONES).getByRole("table")).toBeVisible();
      return cells(page, ZONES);
    })(),
  ).toEqual([
    ["Tunis Centre", "520", "468", "21 300,000 TND", "95 %|460 sur 482", "91 %|430 sur 472"],
    ["La Marsa", "340", "301", "14 250,500 TND", "94 %|295 sur 313", "88 %|270 sur 305"],
    ["Ariana", "260", "231", "9 640,250 TND", "94 %|226 sur 238", "87 %|205 sur 235"],
    ["Ben Arous", "150", "131", "3 800,750 TND", "93 %|127 sur 136", "86 %|115 sur 133"],
    ["Zone non renseignée", "14", "0", "-250,500 TND", "–", "–"],
    ["Avoirs sans commande précise", "–", "–", "-120,500 TND", "–", "–"],
    ["Total", "1 284", "1 131", "48 620,500 TND", "94 %|1 108 sur 1 169", "89 %|1 020 sur 1 145"],
  ]);
  const offers = await cells(page, OFFERS);
  expect(offers.map((row) => row[0])).toEqual([
    "Express",
    "Standard",
    "Programmée",
    "Avoirs sans commande précise",
    "Total",
  ]);
  for (const rows of [await cells(page, ZONES), offers]) {
    for (const column of [1, 2, 3]) {
      const sum = rows.slice(0, -1).reduce((all, row) => all + number(row[column]!), 0);
      expect(sum, `column ${column}`).toBe(number(rows.at(-1)![column]!));
    }
  }
  await expect(
    section(page, ZONES).locator("tr", { hasText: "Zone non renseignée" }).locator("[data-amount]"),
  ).toHaveClass(/text-danger/);
  await expect(section(page, ZONES)).toContainText("avant TVA et timbre");
  await expect(section(page, ZONES)).toContainText("Ce ne sont pas les mêmes");
  await expect(main(page)).not.toContainText(/coût|marge|NaN|Infinity/i);
  await expect(
    main(page).getByRole("link", { name: "Voir le rapport des délais" }),
  ).toHaveAttribute("href", "/fr/rapports/delais?from=2026-11-01&to=2026-11-30");
  await expect(main(page).getByRole("link", { name: "Voir réussite et échecs" })).toHaveAttribute(
    "href",
    "/fr/rapports/reussite?from=2026-11-01&to=2026-11-30",
  );
  expect(asked).toEqual(["2026-11"]);
  expect(fake.unexpected).toEqual([]);
});

test("GES-08: with every credit note placed there is no line for the others", async ({ page }) => {
  await signIn(page, (month) => ({
    status: 200,
    body: breakdown(month, { unassigned_credit_notes_millimes: 0 }),
  }));
  await page.goto("/fr/direction?month=2026-11");
  await expect(section(page, ZONES).getByRole("table")).toBeVisible();
  await expect(main(page)).not.toContainText("Avoirs sans commande précise");
});

test("GES-08: a month with nothing says so under both titles", async ({ page }) => {
  await signIn(page, (month) => ({
    status: 200,
    body: breakdown(month, { unassigned_credit_notes_millimes: 0, by_zone: [], by_service: [] }),
  }));
  await page.goto("/fr/direction?month=2026-11");
  for (const name of [ZONES, OFFERS]) {
    await expect(section(page, name)).toContainText("Rien ce mois-ci.");
    await expect(section(page, name).getByRole("table")).toHaveCount(0);
  }
});

test("GES-08: a slow answer never shows the old month's lines under the new title", async ({
  page,
}) => {
  await signIn(page, (month) => ({
    status: 200,
    body: breakdown(
      month,
      month === "2026-10"
        ? { by_zone: [{ ...breakdown(month).by_zone[0]!, name: "Zone d'octobre" }] }
        : {},
    ),
  }));
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**${PATH}?month=2026-10`, async (route) => {
    await held;
    await route.fallback();
  });
  await page.goto("/fr/direction?month=2026-11");
  await expect(section(page, ZONES)).toContainText("La Marsa");
  await page.getByLabel("Mois", { exact: true }).selectOption("2026-10");
  // The tiles do not wait for the breakdown.
  await expect(main(page)).toContainText("Mois affiché : octobre 2026");
  await expect(main(page).getByRole("region", { name: "Volumes", exact: true })).toBeVisible();
  await expect(main(page)).toContainText("Chargement des résultats par zone et par offre");
  await expect(main(page)).not.toContainText("La Marsa");
  release();
  await expect(section(page, ZONES)).toContainText("Zone d'octobre");
});

test("GES-08: a failed breakdown leaves the tiles, and retry reads it alone", async ({ page }) => {
  const { fake, asked } = await signIn(page, (month, n) =>
    n === 0 ? (apiError(500, "INTERNAL_ERROR") as Reply) : { status: 200, body: breakdown(month) },
  );
  await page.goto("/fr/direction?month=2026-11");
  await expect(main(page).getByRole("alert")).toContainText(
    "Impossible de charger les résultats par zone et par offre.",
  );
  await expect(main(page).getByRole("region", { name: "Volumes", exact: true })).toBeVisible();
  await expect(main(page).getByRole("heading", { name: ZONES })).toHaveCount(0);
  const mainReads = () => fake.calls.filter((c) => c.path === "/v1/indicators").length;
  const before = mainReads();
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(section(page, ZONES).getByRole("table")).toBeVisible();
  expect(asked).toEqual(["2026-11", "2026-11"]);
  expect(mainReads()).toBe(before);
});

test("GES-08: ten lines are shown, then all of them, and the total stays the answer's", async ({
  page,
}) => {
  const many: Breakdown["by_zone"] = Array.from({ length: 13 }, (_, i) => ({
    ...breakdown("2026-11").by_zone[0]!,
    zone_id: `00000000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`,
    name: `Zone ${i + 1}`,
  }));
  await signIn(page, (month) => ({ status: 200, body: breakdown(month, { by_zone: many }) }));
  await page.goto("/fr/direction?month=2026-11");
  const lines = section(page, ZONES).locator("tbody tr");
  // 10 zones, the unassigned credit notes and the total.
  await expect(lines).toHaveCount(12);
  await section(page, ZONES).getByRole("button", { name: "Tout afficher" }).click();
  await expect(lines).toHaveCount(15);
  await expect(lines.last()).toContainText("Total");
});

test("DR02: a 403 of the breakdown is the no-access page", async ({ page }) => {
  await signIn(page, () => apiError(403, "ACCESS_DENIED") as Reply);
  await page.goto("/fr/direction");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
});

test("GES-08: in Arabic the zones and the offers are named in Arabic", async ({ page }) => {
  await signIn(page);
  await page.goto("/ar/direction?month=2026-11");
  const zones = section(page, "النتائج حسب منطقة التسليم");
  await expect(zones).toContainText("المرسى");
  await expect(zones).toContainText("منطقة غير مسجّلة");
  await expect(section(page, "النتائج حسب العرض")).toContainText("مجدول");
});

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
  for (const viewport of VIEWPORTS) {
    test(`GES-08 A30 in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { fake } = await signIn(page);
      await page.goto(`/${locale.code}/direction?month=2026-11`);
      await expect(main(page).locator("tbody tr[data-total]")).toHaveCount(2);
      await checkPage(page, locale);
      expect(fake.unexpected).toEqual([]);
    });
  }
}

for (const width of [768, 1024]) {
  test(`GES-08: nothing scrolls sideways at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await signIn(page);
    await page.goto("/fr/direction?month=2026-11");
    await expect(main(page).locator("tbody tr[data-total]")).toHaveCount(2);
    const wide = await page.evaluate(() =>
      [document.documentElement, ...document.querySelectorAll("main [role=region]")]
        .map((e) => e.scrollWidth - e.clientWidth)
        .filter((extra) => extra > 0),
    );
    expect(wide).toEqual([]);
  });
}
