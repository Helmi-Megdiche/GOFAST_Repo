import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, apiError, checkPage, fakeApi, me, type Call } from "./helpers";
import { breakdown, indicators, type Indicators } from "./indicators-fixtures";
import { EMPTY, weeklyControl } from "./weekly-control-fixtures";

// BOR10 GES-04 DR02 R708 (A30 Direction, the indicators of a month), against a faked /v1.

type Role = Parameters<typeof me>[0] & string;
type Reply = { status: number; body?: unknown };
const PATH = "/v1/indicators";
// The page's clock is fixed (RV-08): December 2026 is the running month.
const NOW = new Date("2026-12-22T10:00:00Z");

/** Signs a role in; the indicators answer the month asked, or `answer`. `asked` holds every month asked. */
async function signIn(
  page: Page,
  role: Role,
  answer: (month: string, n: number) => Reply = (month) => ({
    status: 200,
    body: indicators(month),
  }),
) {
  await page.clock.setFixedTime(NOW);
  const asked: string[] = [];
  const fake = await fakeApi(page, {
    me: me(role),
    handlers: [
      // R706: management's page also reads the weekly control, here with nothing waiting (weekly-control.spec.ts covers it).
      (call: Call) => {
        const week = /^\/v1\/weekly-controls\/([^/]+)$/.exec(call.path)?.[1];
        if (call.method !== "GET" || !week) return undefined;
        return { status: 200, body: weeklyControl(week, { ...EMPTY, recent_weeks: [] }) };
      },
      // GES-08: the sections under the cards (indicators-breakdown.spec.ts covers them).
      (call: Call) => {
        if (call.method !== "GET" || call.path !== `${PATH}/breakdown`) return undefined;
        const month = new URLSearchParams(call.search).get("month")!;
        return { status: 200, body: breakdown(month) };
      },
      (call: Call) => {
        if (call.method !== "GET" || call.path !== PATH) return undefined;
        const month = new URLSearchParams(call.search).get("month")!;
        asked.push(month);
        return answer(month, asked.length - 1);
      },
    ],
  });
  return { fake, asked };
}

const main = (page: Page) => page.locator("main");
const select = (page: Page) => page.getByLabel("Mois", { exact: true });
const card = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
/** A tile: the box holding its label. */
const tile = (page: Page, label: string) =>
  main(page)
    .locator("div.rounded-xl")
    .filter({ has: page.locator("span.text-xs", { hasText: new RegExp(`^${label}$`) }) });
/** The text of the figure of a line, as written, spaces made plain. */
const line = async (page: Page, cardName: string, label: string) => {
  const dd = card(page, cardName)
    .locator("dt", { hasText: new RegExp(`^${label}$`) })
    .locator("xpath=following-sibling::dd[1]")
    .locator("[data-amount]");
  return (await dd.textContent())!.replace(/\s/g, " ");
};
/** "-1 234,500 TND" as millimes. */
const millimes = (text: string) => Number(text.replace(/[^\d-]/g, ""));
const loaded = (page: Page) => expect(card(page, "Volumes")).toBeVisible();
const tileValue = (page: Page, label: string) => tile(page, label).locator("span.text-2xl");

test("GES-04 R708: every amount and count on screen is that of the answer, and the parts add up", async ({
  page,
}) => {
  const { fake, asked } = await signIn(page, "management");
  await page.goto("/fr/direction?month=2026-11");
  await loaded(page);
  await expect(page.locator("main h1")).toHaveText("Direction");
  await expect(main(page)).toContainText("Mois affiché : novembre 2026");
  await expect(tileValue(page, "Chiffre d'affaires")).toHaveText("48 620,500 TND");
  await expect(tileValue(page, "Commandes créées")).toHaveText("1 284");
  await expect(tileValue(page, "Créances")).toHaveText("12 870,400 TND");
  await expect(tileValue(page, "COD à reverser")).toHaveText("27 455,300 TND");

  expect(await line(page, "Volumes", "Commandes créées, annulées comprises")).toBe("1 284");
  expect(await line(page, "Volumes", "Commandes livrées, en entier ou en partie")).toBe("1 131");

  const revenue = [
    await line(page, "Chiffre d'affaires", "Factures à la commande"),
    await line(
      page,
      "Chiffre d'affaires",
      "Facturation mensuelle des marchands, brouillons pas encore émis compris",
    ),
    await line(page, "Chiffre d'affaires", "Avoirs, en moins"),
    await line(page, "Chiffre d'affaires", "Total"),
  ];
  expect(revenue).toEqual(["31 240,250 TND", "18 100,750 TND", "-720,500 TND", "48 620,500 TND"]);
  expect(millimes(revenue[0]!) + millimes(revenue[1]!) + millimes(revenue[2]!)).toBe(
    millimes(revenue[3]!),
  );
  await expect(card(page, "Chiffre d'affaires")).toContainText("Le COD n'en fait jamais partie.");

  expect(await line(page, "Créances", "Total à encaisser")).toBe("12 870,400 TND");
  expect(await line(page, "Créances", "dont en retard")).toBe("3 420,150 TND");
  await expect(card(page, "Créances")).toContainText("23 factures");
  await expect(card(page, "Créances")).toContainText("7 factures");
  await expect(card(page, "Créances")).toContainText("Seules les factures mensuelles");
  await expect(card(page, "Créances")).toContainText("lue le 22 décembre 2026 à 10 h 30");

  const cod = [
    await line(page, "COD à reverser", "À préparer"),
    await line(page, "COD à reverser", "À virer"),
    await line(page, "COD à reverser", "Total à reverser"),
  ];
  expect(cod).toEqual(["19 205,100 TND", "8 250,200 TND", "27 455,300 TND"]);
  expect(millimes(cod[0]!) + millimes(cod[1]!)).toBe(millimes(cod[2]!));
  expect(await line(page, "COD à reverser", "Chez les livreurs, pas encore compté")).toBe(
    "2 310,700 TND",
  );
  await expect(card(page, "COD à reverser")).toContainText("n'est pas dans le total");
  await expect(card(page, "COD à reverser")).toContainText("lue le 22 décembre 2026 à 10 h 30");

  expect(asked).toEqual(["2026-11"]);
  expect(fake.unexpected).toEqual([]);
});

test("GES-04: each card links to its detail, the orders report over the month shown", async ({
  page,
}) => {
  await signIn(page, "admin");
  await page.goto("/fr/direction?month=2026-11");
  await loaded(page);
  const href = (name: string) => card(page, name).getByRole("link");
  await expect(href("Volumes")).toHaveAttribute(
    "href",
    "/fr/rapports?from=2026-11-01&to=2026-11-30",
  );
  await expect(href("Chiffre d'affaires")).toHaveAttribute("href", "/fr/factures");
  await expect(href("Créances")).toHaveAttribute("href", "/fr/factures");
  await expect(href("COD à reverser")).toHaveAttribute("href", "/fr/reversements");
  await select(page).selectOption("2026-12");
  await expect(href("Volumes")).toHaveAttribute(
    "href",
    "/fr/rapports?from=2026-12-01&to=2026-12-22",
  );
});

test("GES-04: a month that is over shows the change in percent", async ({ page }) => {
  await signIn(page, "management");
  await page.goto("/fr/direction?month=2026-11");
  await loaded(page);
  await expect(tile(page, "Chiffre d'affaires")).toContainText(
    /\+14\s% par rapport à octobre 2026/,
  );
  await expect(tile(page, "Commandes créées")).toContainText(/\+7\s% par rapport à octobre 2026/);
});

test("GES-04: the running month shows the whole month before, no percentage", async ({ page }) => {
  await signIn(page, "management");
  await page.goto("/fr/direction");
  await loaded(page);
  await expect(main(page)).toContainText("Mois en cours : décembre 2026");
  await expect(tile(page, "Chiffre d'affaires")).toContainText(
    /Novembre 2026 en entier : 42\s650,000\sTND/,
  );
  await expect(tile(page, "Commandes créées")).toContainText(/Novembre 2026 en entier : 1\s200/);
  await expect(main(page)).not.toContainText("par rapport à");
});

test("GES-04: a month before at 0 shows its figure, no percentage", async ({ page }) => {
  await signIn(page, "management", (month) => ({
    status: 200,
    body: indicators(month, {
      previous: { month: "2026-10", orders_created: 0, orders_delivered: 0, revenue_millimes: 0 },
    }),
  }));
  await page.goto("/fr/direction?month=2026-11");
  await loaded(page);
  await expect(tile(page, "Chiffre d'affaires")).toContainText(/Octobre 2026 : 0,000\sTND/);
  await expect(tile(page, "Commandes créées")).toContainText("Octobre 2026 : 0");
  // The tiles only: the breakdown under the cards has its own rates.
  for (const label of ["Chiffre d'affaires", "Commandes créées"])
    await expect(tile(page, label)).not.toContainText(/%|Infinity|NaN/);
});

test("GES-04: a month with no credit note shows a plain 0", async ({ page }) => {
  await signIn(page, "accountant", (month) => ({
    status: 200,
    body: indicators(month, {
      revenue: {
        total_millimes: 100_000,
        order_invoices_millimes: 100_000,
        monthly_billing_millimes: 0,
        credit_notes_millimes: 0,
      },
    }),
  }));
  await page.goto("/fr/direction?month=2026-11");
  await loaded(page);
  expect(await line(page, "Chiffre d'affaires", "Avoirs, en moins")).toBe("0,000 TND");
});

test("GES-04: a month whose credit notes pass its billing has a revenue below 0", async ({
  page,
}) => {
  await signIn(page, "accountant", (month) => ({
    status: 200,
    body: indicators(month, {
      revenue: {
        total_millimes: -250_500,
        order_invoices_millimes: 100_000,
        monthly_billing_millimes: 0,
        credit_notes_millimes: 350_500,
      },
    }),
  }));
  await page.goto("/fr/direction?month=2026-11");
  await loaded(page);
  await expect(tileValue(page, "Chiffre d'affaires")).toHaveText("-250,500 TND");
  expect(await line(page, "Chiffre d'affaires", "Total")).toBe("-250,500 TND");
  expect(await line(page, "Chiffre d'affaires", "Avoirs, en moins")).toBe("-350,500 TND");
  await expect(tile(page, "Chiffre d'affaires")).toContainText(/-101\s% par rapport à/);
});

test("GES-04: overdue invoices raise the alert on the receivables tile", async ({ page }) => {
  await signIn(page, "management");
  await page.goto("/fr/direction?month=2026-11");
  await loaded(page);
  await expect(tile(page, "Créances")).toContainText(/dont 3\s420,150\sTND en retard, 7 factures/);
  await expect(tile(page, "Créances")).toHaveClass(/bg-danger-tint/);
});

test("GES-04: with nothing overdue the receivables tile is calm", async ({ page }) => {
  await signIn(page, "management", (month) => ({
    status: 200,
    body: indicators(month, {
      receivables: {
        total_millimes: 1_000,
        invoices: 1,
        overdue_millimes: 0,
        overdue_invoices: 0,
      },
    }),
  }));
  await page.goto("/fr/direction?month=2026-11");
  await loaded(page);
  await expect(tile(page, "Créances")).toContainText("Aucune facture en retard");
  await expect(tile(page, "Créances")).not.toHaveClass(/bg-danger-tint/);
  await expect(card(page, "Créances")).toContainText("1 facture");
});

test("GES-04: the month lives in the address, the list asks for it, and back works", async ({
  page,
}) => {
  const { asked } = await signIn(page, "operations");
  await page.goto("/fr/direction");
  await loaded(page);
  await expect(select(page)).toHaveValue("2026-12");
  await expect(select(page).locator("option")).toHaveCount(24);
  await expect(select(page).locator("option").first()).toHaveText("Décembre 2026");
  await expect(select(page).locator("option").last()).toHaveText("Janvier 2025");
  await select(page).selectOption("2026-09");
  await expect(page).toHaveURL(/\/fr\/direction\?month=2026-09$/);
  await expect(main(page)).toContainText("Mois affiché : septembre 2026");
  await expect(tile(page, "Chiffre d'affaires")).toContainText("par rapport à août 2026");
  expect(asked).toEqual(["2026-12", "2026-09"]);
  await page.goBack();
  await expect(select(page)).toHaveValue("2026-12");
  await expect(main(page)).toContainText("Mois en cours : décembre 2026");
});

test("GES-04: an older month of the address is in the list", async ({ page }) => {
  await signIn(page, "operations");
  await page.goto("/fr/direction?month=2024-03");
  await loaded(page);
  await expect(select(page)).toHaveValue("2024-03");
  await expect(select(page).locator("option")).toHaveCount(25);
});

for (const [query, message] of [
  ["?month=2026-13", "Choisissez un mois dans la liste."],
  ["?month=abc", "Choisissez un mois dans la liste."],
  ["?month=", "Choisissez un mois dans la liste."],
  ["?month=2027-01", "Ce mois n'a pas encore commencé."],
] as const) {
  test(`GES-04: the address ${query} is refused at the list, with no call`, async ({ page }) => {
    const { asked } = await signIn(page, "operations");
    await page.goto(`/fr/direction${query}`);
    await expect(select(page)).toHaveAttribute("aria-invalid", "true");
    await expect(select(page)).toHaveAccessibleDescription(message);
    await expect(select(page)).toBeFocused();
    await expect(main(page).getByRole("region")).toHaveCount(0);
    expect(asked).toEqual([]);
    // Choosing a month puts it right.
    await select(page).selectOption("2026-11");
    await loaded(page);
    expect(asked).toEqual(["2026-11"]);
  });
}

test("GES-04: a month the API refuses as not started is said at the list", async ({ page }) => {
  await signIn(page, "operations", () => ({
    status: 400,
    body: {
      error: {
        code: "VALIDATION_FAILED",
        message: "SERVER TEXT, never shown",
        fields: [{ name: "month", reason: "future" }],
        trace_id: "tr-e2e",
      },
    },
  }));
  await page.goto("/fr/direction");
  await expect(select(page)).toHaveAccessibleDescription("Ce mois n'a pas encore commencé.");
  await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
});

for (const role of ["management", "operations", "accountant", "admin"] as const) {
  test(`DR02: ${role} sees the indicators and the item of the sidebar`, async ({ page }) => {
    await signIn(page, role);
    await page.goto("/fr/direction");
    await loaded(page);
    await expect(page.locator('a[href="/fr/direction"]').first()).toBeAttached();
  });
}

for (const role of ["agent", "logistics", "customer_service", "cashier"] as const) {
  test(`DR02: ${role} gets no access, the route is never asked, the item is hidden`, async ({
    page,
  }) => {
    const { asked } = await signIn(page, role);
    await page.goto("/fr/direction");
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    await expect(page.locator('a[href="/fr/direction"]')).toHaveCount(0);
    expect(asked).toEqual([]);
  });
}

test("DR02: a 403 of the API is the no-access page", async ({ page }) => {
  await signIn(page, "management", () => apiError(403, "ACCESS_DENIED") as Reply);
  await page.goto("/fr/direction");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
});

test("GES-04: a 500 shows an error, and retry reads again", async ({ page }) => {
  const { asked } = await signIn(page, "operations", (month, n) =>
    n === 0 ? (apiError(500, "INTERNAL_ERROR") as Reply) : { status: 200, body: indicators(month) },
  );
  await page.goto("/fr/direction");
  await expect(main(page).getByRole("alert")).toContainText(
    "Impossible de charger les indicateurs.",
  );
  await expect(main(page).getByRole("region")).toHaveCount(0);
  await page.getByRole("button", { name: "Réessayer" }).click();
  await loaded(page);
  expect(asked).toHaveLength(2);
});

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
  for (const viewport of VIEWPORTS) {
    test(`GES-04 A30 in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { fake } = await signIn(page, "management");
      await page.goto(`/${locale.code}/direction?month=2026-11`);
      // The four cards, then each of the two breakdowns and its table.
      await expect(main(page).getByRole("region")).toHaveCount(8);
      await checkPage(page, locale);
      expect(fake.unexpected).toEqual([]);
    });
  }
}

const LARGE: Partial<Indicators> = {
  revenue: {
    total_millimes: -9_999_999_999,
    order_invoices_millimes: 0,
    monthly_billing_millimes: 0,
    credit_notes_millimes: 9_999_999_999,
  },
  receivables: {
    total_millimes: 9_999_999_999,
    invoices: 12_345,
    overdue_millimes: 9_999_999_999,
    overdue_invoices: 12_345,
  },
  cod: {
    to_pay_out_millimes: 9_999_999_999,
    to_prepare_millimes: 9_999_999_999,
    to_transfer_millimes: 0,
    with_drivers_millimes: 9_999_999_999,
  },
};

for (const width of [900, 1024, 1440]) {
  test(`GES-04 R708: large amounts are not clipped at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await signIn(page, "management", (month) => ({
      status: 200,
      body: indicators(month, LARGE),
    }));
    await page.goto("/fr/direction?month=2026-11");
    await loaded(page);
    // Every figure stays on one line, inside its tile or its card.
    const outside = await main(page)
      .locator("span[dir=ltr]")
      .evaluateAll((spans) =>
        spans
          .filter((span) => {
            const box = span.closest("div.rounded-xl, section.rounded-xl")!;
            const inner = box.getBoundingClientRect();
            const own = span.getBoundingClientRect();
            return (
              span.getClientRects().length > 1 ||
              own.left < inner.left + 1 ||
              own.right > inner.right - 1
            );
          })
          .map((span) => span.textContent),
      );
    expect(outside).toEqual([]);
  });
}
