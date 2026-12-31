import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { formatMillimes } from "@fastgo/i18n";
import type { DashboardMoney } from "./dashboard-fixtures";
import { hold } from "./held";
import { LOCALES, VIEWPORTS, alertOf, apiError, checkPage, fakeApi, me } from "./helpers";
import {
  BIG,
  FULL,
  MONEY,
  MONEY_ZERO,
  REVENUE_NEGATIVE,
  RISK_ID_A,
  RISK_ID_B,
  QUIET,
  MIXED,
  ONE,
  SPARSE,
  WEEK,
} from "./dashboard-fixtures";

// 26d BO-01, DR01, DR02 (A01): the dashboard, read only, against a faked /v1. The fake answers are typed on the contract.

const DR01_ROLES = [
  "management",
  "operations",
  "agent",
  "logistics",
  "customer_service",
  "admin",
] as const;
const NO_ACCESS = ["accountant", "cashier"] as const;
const answer = (query: URLSearchParams) =>
  query.get("period") === "7d" ? { status: 200, body: WEEK } : { status: 200, body: FULL };

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO-01 A01 in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await fakeApi(page, {
        me: me("management"),
        dashboard: answer,
        dashboardMoney: { status: 200, body: MONEY },
      });
      await page.goto(`/${locale.code}/tableau-de-bord`);
      await expect(page.locator("main h1")).toBeVisible();
      await expect(page.getByText("FG-R9XT-4MLA").first()).toBeVisible();
      await expect(page.locator("#money-title")).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

for (const role of DR01_ROLES) {
  test(`DR01 the ${role} opens the dashboard`, async ({ page }) => {
    await fakeApi(page, { me: me(role), dashboard: answer });
    await page.goto("/fr/tableau-de-bord");
    await expect(page.locator("main h1")).toHaveText("Tableau de bord");
    await expect(page.getByText("FG-R9XT-4MLA")).toBeVisible();
  });
}

for (const role of NO_ACCESS) {
  test(`DR01 the ${role} gets no access, and no dashboard is requested`, async ({ page }) => {
    const api = await fakeApi(page, { me: me(role), dashboard: answer });
    await page.goto("/fr/tableau-de-bord");
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    expect(api.calls.filter((c) => c.path.startsWith("/v1/dashboard"))).toEqual([]);
  });
}

test("DR01 the API's 403 is the no-access page", async ({ page }) => {
  await fakeApi(page, { me: me("agent"), dashboard: apiError(403, "ACCESS_DENIED") });
  await page.goto("/fr/tableau-de-bord");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
});

test("BO-01 a failure offers a retry, and the retry reads again", async ({ page }) => {
  const api = await fakeApi(page, { me: me("agent"), dashboard: apiError(500, "INTERNAL_ERROR") });
  await page.goto("/fr/tableau-de-bord");
  await expect(alertOf(page)).toContainText("ne répond pas");
  api.dashboard = { status: 200, body: SPARSE };
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByRole("heading", { name: "Commandes à risque" })).toBeVisible();
});

test("BO-01 the period tabs set the address and the API query", async ({ page }) => {
  const api = await fakeApi(page, { me: me("management"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  await expect(page.getByRole("link", { name: "Aujourd'hui" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByRole("heading", { name: "Commandes par heure" })).toBeVisible();
  await page.getByRole("link", { name: "7 jours" }).click();
  await expect(page).toHaveURL(/\/fr\/tableau-de-bord\?period=7d$/);
  await expect(page.getByRole("link", { name: "7 jours" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "Commandes par heure" })).toHaveCount(0);
  expect(api.calls.filter((c) => c.path === "/v1/dashboard").map((c) => c.search)).toEqual([
    "?period=today",
    "?period=7d",
  ]);
  await page.goto("/fr/tableau-de-bord?period=bogus");
  await expect(page.getByRole("link", { name: "Aujourd'hui" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("BO-01 counters: percentages are worked out on screen, the comparison is a percent", async ({
  page,
}) => {
  await fakeApi(page, { me: me("management"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  const main = page.locator("main");
  await expect(main).toContainText("+12 %");
  await expect(main).toContainText("75 %");
  await expect(main).toContainText("88 %");
  await expect(main).not.toContainText("90 %");
  await expect(main).not.toContainText("95 %");
  await page.getByRole("link", { name: "7 jours" }).click();
  await expect(main).toContainText("Pas de comparaison");
});

test("BO-01 the hours chart has an accessible table with the same numbers", async ({ page }) => {
  await fakeApi(page, { me: me("management"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  await page.getByText("Voir les chiffres heure par heure").click();
  const table = page.getByRole("table", { name: /Commandes créées par heure/ });
  await expect(table.getByRole("row")).toHaveCount(25);
  await expect(table.getByRole("row", { name: /^09:00/ })).toContainText("6");
});

const MONEY_PATH = "/v1/dashboard/money";
const reads = (api: { calls: { path: string }[] }, path: string) =>
  api.calls.filter((c) => c.path === path).length;
const down = apiError(500, "INTERNAL_ERROR");
const withMoney = (dashboardMoney: DashboardMoney = MONEY) => ({
  me: me("management"),
  dashboard: answer,
  dashboardMoney: { status: 200, body: dashboardMoney },
});

test("DR02 the money shows in millimes formatted, with its time, and Refresh reads both again", async ({
  page,
}) => {
  const api = await fakeApi(page, withMoney());
  await page.goto("/fr/tableau-de-bord");
  await expect(moneyOf(page)).toContainText(formatMillimes(1250500, "fr"));
  await expect(moneyOf(page)).toContainText("Montants lus à 10\u00a0h\u00a019.");
  api.dashboardMoney = { status: 200, body: { ...MONEY, revenue_millimes: 2000 } };
  await page.getByRole("button", { name: "Actualiser" }).click();
  await expect(moneyOf(page)).toContainText(formatMillimes(2000, "fr"));
  expect(reads(api, "/v1/dashboard")).toBe(2);
  expect(reads(api, MONEY_PATH)).toBe(2);
});

test("DR02 a 403 on the money leaves the section out, and the counters stay", async ({ page }) => {
  await fakeApi(page, {
    me: me("management"),
    dashboard: answer,
    dashboardMoney: apiError(403, "ACCESS_DENIED"),
  });
  await page.goto("/fr/tableau-de-bord");
  await expect(page.getByText("FG-R9XT-4MLA")).toBeVisible();
  await expect(page.locator("#money-title")).toHaveCount(0);
});

test("DR02 agent: no money request", async ({ page }) => {
  const api = await fakeApi(page, { me: me("agent"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  await expect(page.getByText("FG-R9XT-4MLA")).toBeVisible();
  await expect(page.locator("#money-title")).toHaveCount(0);
  await page.getByRole("button", { name: "Actualiser" }).click();
  await expect(page.getByText("FG-R9XT-4MLA")).toBeVisible();
  expect(reads(api, MONEY_PATH)).toBe(0);
});

test("BO-01 the money read fails: the counters stay, the tiles say so, and Retry brings them back", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("management"),
    dashboard: answer,
    dashboardMoney: down,
  });
  await page.goto("/fr/tableau-de-bord");
  await expect(moneyOf(page)).toContainText(
    "Les montants n'ont pas pu être lus. Réessayez dans un instant.",
  );
  await expect(page.getByText("FG-R9XT-4MLA")).toBeVisible();
  api.dashboardMoney = { status: 200, body: MONEY };
  await moneyOf(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(tilesOf(page)).toHaveCount(3);
  expect(reads(api, "/v1/dashboard")).toBe(1);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`BO-01 money error in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await fakeApi(page, { me: me("management"), dashboard: answer, dashboardMoney: down });
      await page.goto(`/${locale.code}/tableau-de-bord`);
      await expect(moneyOf(page).getByRole("button")).toBeVisible();
      await checkPage(page, locale);
    });
  }
}

test("BO-01 money pending: the counters are already there", async ({ page }) => {
  await fakeApi(page, withMoney());
  const release = await hold(page, (url) => url.pathname === MONEY_PATH);
  await page.goto("/fr/tableau-de-bord");
  await expect(page.getByText("FG-R9XT-4MLA")).toBeVisible();
  await expect(moneyOf(page)).toContainText("Lecture des montants");
  release();
  await expect(tilesOf(page)).toHaveCount(3);
});

test("BO-01 GES-04 after the last event, the money is read once more when the API's minute is over", async ({
  page,
}) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => {
    sockets.push(ws);
  });
  const at = "2026-12-15T09:20:00Z";
  await page.clock.install({ time: new Date(at) });
  const api = await fakeApi(page, withMoney());
  await page.goto("/fr/tableau-de-bord");
  await expect(tilesOf(page)).toHaveCount(3);
  await expect.poll(() => sockets.length).toBe(1);
  // A long heartbeat: no reconnect in the minute, which would read again by itself.
  sockets[0]!.send(JSON.stringify({ type: "ready", at, heartbeat_seconds: 3600 }));
  const data = { order_id: RISK_ID_A, status: "delivered", from_status: "in_transit" };
  const event = { type: "event", id: RISK_ID_A, name: "order.status", at, data };
  sockets[0]!.send(JSON.stringify(event));
  await expect.poll(() => reads(api, MONEY_PATH)).toBe(2);
  api.dashboardMoney = { status: 200, body: { ...MONEY, cod_with_drivers_millimes: 7000 } };
  await page.clock.fastForward(61_000);
  await expect(tilesOf(page).nth(1)).toContainText(formatMillimes(7000, "fr"));
  expect(reads(api, MONEY_PATH)).toBe(3);
  expect(reads(api, "/v1/dashboard")).toBe(2);
});

test("BO-01 DR21 a claim event reads the counters again, not the money", async ({ page }) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => {
    sockets.push(ws);
  });
  const at = "2026-12-15T09:20:00Z";
  const api = await fakeApi(page, {
    ...withMoney(),
    dashboard: { status: 200, body: QUIET },
  });
  await page.goto("/fr/tableau-de-bord");
  await expect(tilesOf(page)).toHaveCount(3);
  await expect(handleOf(page).getByRole("listitem")).toHaveCount(0);
  await expect.poll(() => sockets.length).toBe(1);
  sockets[0]!.send(JSON.stringify({ type: "ready", at, heartbeat_seconds: 3600 }));
  api.dashboard = {
    status: 200,
    body: { ...QUIET, to_handle: { ...QUIET.to_handle, critical_claims: 1 } },
  };
  const data = { ticket_ref: "T-1001" };
  const event = { type: "event", id: RISK_ID_A, name: "claim.changed", at, data };
  sockets[0]!.send(JSON.stringify(event));
  await expect(handleOf(page).getByRole("listitem")).toHaveText(["1 réclamation critique"]);
  expect(reads(api, MONEY_PATH)).toBe(1);
});

test("BO-01 the money starts with the page, and the counters' failure does not hide it", async ({
  page,
}) => {
  const api = await fakeApi(page, withMoney());
  const release = await hold(page, (url) => url.pathname === "/v1/dashboard");
  await page.goto("/fr/tableau-de-bord");
  await expect(tilesOf(page)).toHaveCount(3);
  api.dashboard = down;
  release();
  await expect(alertOf(page)).toContainText("ne répond pas");
  await expect(tilesOf(page)).toHaveCount(3);
});

const moneyOf = (page: Page) => page.locator("section", { has: page.locator("#money-title") });
const tilesOf = (page: Page) => moneyOf(page).locator("[class*=grid-cols] > div");

test("DR02 zero amounts read 0,000 TND, never 'not available yet'", async ({ page }) => {
  await fakeApi(page, { ...withMoney(MONEY_ZERO), me: me("admin") });
  await page.goto("/fr/tableau-de-bord");
  await expect(tilesOf(page)).toHaveCount(3);
  for (const tile of await tilesOf(page).all())
    await expect(tile).toContainText(formatMillimes(0, "fr"));
  await expect(moneyOf(page)).not.toContainText("Pas encore disponible");
});

test("GES-04 a revenue below 0 is shown with its sign", async ({ page }) => {
  await fakeApi(page, { ...withMoney(REVENUE_NEGATIVE), me: me("admin") });
  await page.goto("/fr/tableau-de-bord");
  await expect(tilesOf(page).first().locator("span:nth-child(2)")).toHaveText(
    formatMillimes(-45500, "fr"),
  );
});

test("R708 the tiles say what each amount is, and that they do not follow the period", async ({
  page,
}) => {
  await fakeApi(page, withMoney());
  const wording = {
    fr: [
      ["Chiffre d'affaires, décembre 2026", "Avant TVA et timbre, sans le COD"],
      ["COD chez les livreurs", "Pas encore compté, pas dans le COD à reverser"],
      ["COD à reverser", "État actuel"],
      "ne suivent pas la période choisie",
    ],
    en: [
      ["Revenue, December 2026", "Before VAT and stamp duty, without the COD"],
      ["COD with drivers", "Not counted yet, not in the COD to pay out"],
      ["COD to pay out", "Current state"],
      "do not follow the period chosen",
    ],
    ar: [
      ["رقم المعاملات، ديسمبر 2026", "قبل الأداء على القيمة المضافة والطابع"],
      ["مبالغ الدفع عند الاستلام لدى السائقين", "لم تُعدّ بعد"],
      ["مبالغ الدفع عند الاستلام للتحويل", "الوضع الحالي"],
      "لا تتبع الفترة المختارة",
    ],
  } as const;
  for (const [code, [...expected]] of Object.entries(wording)) {
    await page.goto(`/${code}/tableau-de-bord`);
    await expect(tilesOf(page)).toHaveCount(3);
    for (const [i, lines] of expected.slice(0, 3).entries())
      for (const line of lines as readonly string[])
        await expect(tilesOf(page).nth(i)).toContainText(line);
    await expect(moneyOf(page)).toContainText(expected[3] as string);
  }
});

test("GES-04 the money block links to the Direction screen of its month", async ({ page }) => {
  await fakeApi(page, { ...withMoney(), me: me("operations") });
  await page.goto("/fr/tableau-de-bord");
  await expect(moneyOf(page).getByRole("link")).toHaveAttribute(
    "href",
    "/fr/direction?month=2026-12",
  );
});

test("GES-04 changing the period does not read the money again", async ({ page }) => {
  const api = await fakeApi(page, withMoney());
  await page.goto("/fr/tableau-de-bord");
  await expect(tilesOf(page)).toHaveCount(3);
  const today = await tilesOf(page).allTextContents();
  await page.getByRole("link", { name: "7 jours" }).click();
  await expect(page.locator("main")).toContainText("Pas de comparaison");
  await expect(tilesOf(page)).toHaveText(today);
  expect(reads(api, "/v1/dashboard")).toBe(2);
  expect(reads(api, MONEY_PATH)).toBe(1);
});

test("BO-01 nulls are labelled 'not available yet', never 0", async ({ page }) => {
  await fakeApi(page, { me: me("agent"), dashboard: { status: 200, body: SPARSE } });
  await page.goto("/fr/tableau-de-bord");
  const drivers = page.locator("section", { has: page.locator("#drivers-title") });
  await expect(drivers.getByText("Pas encore disponible")).toHaveCount(2);
  await expect(drivers).toContainText("2");
  const tiles = page.locator("section[aria-label='Activité']");
  await expect(tiles.getByText("Pas encore disponible")).toHaveCount(1);
  await expect(tiles.getByText("Aucune livraison terminée")).toBeVisible();
  await expect(page.getByText("Aucune commande à risque.")).toBeVisible();
});

test("BO-01 to-handle links go to existing screens, at-risk orders to the detail, and rows with no driver to dispatch", async ({
  page,
}) => {
  await fakeApi(page, { me: me("operations"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  const handle = page.locator("section", { has: page.locator("#handle-title") });
  await expect(handle.getByRole("link", { name: /sans livreur/ })).toHaveAttribute(
    "href",
    "/fr/dispatch",
  );
  await expect(handle.getByRole("link", { name: /incidents ouverts/ })).toHaveAttribute(
    "href",
    "/fr/incidents",
  );
  await expect(handle.getByRole("link", { name: /à confirmer/ })).toHaveAttribute(
    "href",
    "/fr/a-confirmer",
  );
  const row = page.getByRole("row", { name: /FG-R9XT-4MLA/ });
  await expect(row).toContainText("Sami K.");
  await expect(row).toContainText("Dépassé de 1\u00a0h\u00a020");
  await expect(page.getByRole("row", { name: /FG-2B8D-9WZQ/ })).toContainText(
    "Pas encore d'échéance",
  );
  await expect(page.getByRole("row", { name: /FG-7K4M-2QXP/ })).toContainText("Sans livreur");
  await expect(
    page
      .getByRole("row", { name: /FG-7K4M-2QXP/ })
      .getByRole("link", { name: "Affecter un livreur" }),
  ).toHaveAttribute("href", `/fr/dispatch?service=standard&order=${RISK_ID_B}`);
  await page.getByRole("link", { name: "FG-R9XT-4MLA", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/fr/commandes/${RISK_ID_A}$`));
});

test("DR03 DR04 DR06 a role that cannot open an order sees the tracking number as text,", async ({
  page,
}) => {
  await fakeApi(page, { me: me("management"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  const row = page.getByRole("row", { name: /FG-R9XT-4MLA/ });
  await expect(row).toBeVisible();
  await expect(row.getByRole("link")).toHaveCount(0);
});

test("BO-01 the update time is the Tunis time, in the house format", async ({ page }) => {
  await fakeApi(page, { me: me("management"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  await expect(page.locator("main")).toContainText("Mis à jour à 10\u00a0h\u00a020");
  await page.goto("/en/tableau-de-bord");
  await expect(page.locator("main")).toContainText("10:20");
});

test("BO-01 delays read in full in fr, en and ar (two digit minutes, unit outside the digits)", async ({
  page,
}) => {
  await fakeApi(page, { me: me("management"), dashboard: { status: 200, body: BIG } });
  const lines = {
    fr: ["Dépassé de 2\u00a0h\u00a000", "Reste 1\u00a0h\u00a005", "Dépassé de 8\u00a0min"],
    en: ["Over by 2\u00a0h\u00a000", "1\u00a0h\u00a005 left", "Over by 8\u00a0min"],
    ar: ["تجاوز بـ 2 س 00 د", "المتبقي 1 س 05 د", "تجاوز بـ 8 د"],
  };
  for (const [code, expected] of Object.entries(lines)) {
    await page.goto(`/${code}/tableau-de-bord?period=7d`);
    const table = page.locator("table").last();
    await expect(table).toBeVisible();
    for (const line of expected) await expect(table).toContainText(line);
    if (code === "ar") {
      // only the digits sit in left to right runs, the unit stays in the Arabic run
      const ltr = await table.locator("[dir=ltr]").allTextContents();
      expect(ltr.some((text) => /[\u0600-\u06FF]/.test(text))).toBe(false);
    }
  }
});

test("BO-01 the comparison with a non-zero previous period, and grouped counts", async ({
  page,
}) => {
  await fakeApi(page, { me: me("management"), dashboard: { status: 200, body: BIG } });
  const wording = {
    fr: ["+23 % par rapport à la période précédente", "1\u202f234"],
    en: ["+23 % compared with the previous period", "1,234"],
    ar: ["+23 % مقارنة بالفترة السابقة", "1234"],
  };
  for (const [code, [compare, grouped]] of Object.entries(wording)) {
    await page.goto(`/${code}/tableau-de-bord?period=7d`);
    await expect(page.locator("main")).toContainText(compare!);
    await expect(page.locator("main")).not.toContainText("Pas de comparaison");
    expect((await page.locator("main").innerText()).replace(/[\u00a0\u202f,٬ ]/g, "")).toContain(
      grouped!.replace(/[\u00a0\u202f,٬ ]/g, ""),
    );
  }
});

const SIX_DIGITS: DashboardMoney = {
  ...MONEY,
  revenue_millimes: 123456789,
  cod_with_drivers_millimes: 234567891,
  cod_to_pay_out_millimes: 345678912,
};

for (const locale of LOCALES) {
  for (const width of [900, 1024, 1440]) {
    test(`DR02 every amount fits its tile at ${width}px in ${locale.code}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await fakeApi(page, { ...withMoney(SIX_DIGITS), dashboard: { status: 200, body: BIG } });
      await page.goto(`/${locale.code}/tableau-de-bord?period=7d`);
      const money = page.locator("section", { has: page.locator("#money-title") });
      await expect(money).toBeVisible();
      const tiles = money.locator("[class*=grid-cols] > div");
      await expect(tiles).toHaveCount(3);
      const measured = await tiles.evaluateAll((els) =>
        els.map((tile) => {
          const value = tile.querySelector("span:nth-child(2)") as HTMLElement;
          return {
            text: value.textContent,
            value: [value.scrollWidth, value.clientWidth],
            tile: [tile.scrollWidth, tile.clientWidth],
          };
        }),
      );
      const expected = [
        SIX_DIGITS.revenue_millimes,
        SIX_DIGITS.cod_with_drivers_millimes,
        SIX_DIGITS.cod_to_pay_out_millimes,
      ].map((v) => formatMillimes(v, locale.code));
      expect(measured.map((x) => x.text)).toEqual(expected);
      for (const x of measured) {
        expect(x.value[0]).toBeLessThanOrEqual(x.value[1]!);
        expect(x.tile[0]).toBeLessThanOrEqual(x.tile[1]!);
      }
    });
  }
}

test("BO-01 future hours say so in words, and the chart keeps a fixed height", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await fakeApi(page, { me: me("management"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  await page.getByText("Voir les chiffres heure par heure").click();
  const table = page.getByRole("table", { name: /Commandes créées par heure/ });
  await expect(table.getByRole("row", { name: /^12:00/ })).toContainText("À venir");
  await expect(table).not.toContainText("–");
  const tall = (await page.getByTestId("hours-plot").boundingBox())!.height;
  await page.setViewportSize({ width: 360, height: 800 });
  const small = (await page.getByTestId("hours-plot").boundingBox())!.height;
  expect(tall).toBeLessThan(220);
  expect(small).toBe(tall);
  const size = await page
    .getByTestId("hours-plot")
    .locator("span")
    .first()
    .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(size).toBeGreaterThanOrEqual(12);
});

const handleOf = (page: Page) => page.locator("section", { has: page.locator("#handle-title") });
const oneOpenAlert = {
  handlers: [
    (call: { path: string }) =>
      call.path === "/v1/alerts"
        ? { status: 200, body: { items: [], next_cursor: null, open_count: 1 } }
        : undefined,
  ],
};

test("BO-01 A01 the band: every count is one link to its list, and the oldest wait is said", async ({
  page,
}) => {
  await fakeApi(page, { me: me("operations"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  const band = handleOf(page);
  await expect(band.getByRole("link")).toHaveText([
    "7 commandes sans livreurdepuis 2\u00a0h\u00a015",
    "5 incidents ouverts",
    "6 à confirmer depuis trop longtemps",
    "1 réclamation critique",
  ]);
  await expect(band.getByRole("link", { name: /réclamation critique/ })).toHaveAttribute(
    "href",
    "/fr/reclamations?priorite=critical",
  );
});

test("BO-01 A01 a count at 0 leaves the band, and one is in the singular", async ({ page }) => {
  await fakeApi(page, { me: me("operations"), dashboard: { status: 200, body: ONE } });
  await page.goto("/fr/tableau-de-bord");
  await expect(handleOf(page).getByRole("listitem")).toHaveText(["1 incident ouvert"]);
});

test("BO-01 A01 nothing to handle: one calm line, no band", async ({ page }) => {
  await fakeApi(page, { me: me("operations"), dashboard: { status: 200, body: QUIET } });
  await page.goto("/fr/tableau-de-bord");
  await expect(handleOf(page)).toContainText("Rien à traiter pour le moment.");
  await expect(handleOf(page).getByRole("listitem")).toHaveCount(0);
});

test("BO-01 A01 an open alert of the bell is a count of the band", async ({ page }) => {
  await fakeApi(page, {
    me: me("operations"),
    dashboard: { status: 200, body: QUIET },
    ...oneOpenAlert,
  });
  await page.goto("/fr/tableau-de-bord");
  await expect(handleOf(page).getByRole("link", { name: "1 alerte" })).toHaveAttribute(
    "href",
    "/fr/alertes",
  );
});

test("BO-01 A01 DR01 a role reads every count but is only offered the lists it may open", async ({
  page,
}) => {
  await fakeApi(page, { me: me("management"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  await expect(handleOf(page).getByRole("listitem")).toHaveCount(4);
  await expect(handleOf(page).getByRole("link", { name: /sans livreur/ })).toHaveCount(0);
  await expect(handleOf(page).getByRole("link", { name: /à confirmer/ })).toHaveCount(0);
});

test("BO-01 A01 while the counters are read, a slim skeleton holds the band's place, which only grows downwards", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await fakeApi(page, { me: me("operations"), dashboard: answer });
  const release = await hold(page, (url) => url.pathname === "/v1/dashboard");
  await page.goto("/fr/tableau-de-bord");
  const skeleton = (await page.getByTestId("handle-skeleton").boundingBox())!;
  release();
  await expect(handleOf(page).getByRole("listitem")).toHaveCount(4);
  const band = (await handleOf(page).boundingBox())!;
  expect([band.x, band.y, band.width]).toEqual([skeleton.x, skeleton.y, skeleton.width]);
  expect(band.height).toBeGreaterThan(skeleton.height);
});

test("BO-01 A01 the late figure is red only above 0", async ({ page }) => {
  const api = await fakeApi(page, { me: me("agent"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  const late = page.locator("section[aria-label='Activité'] > div", { hasText: "En retard" });
  await expect(late).toHaveClass(/danger/);
  api.dashboard = { status: 200, body: QUIET };
  await page.getByRole("button", { name: "Actualiser" }).click();
  await expect(late).not.toHaveClass(/danger/);
});

test("BO-01 A01 the chart marks the present Tunis hour, in words too", async ({ page }) => {
  await fakeApi(page, { me: me("agent"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  await expect(page.locator("main")).toContainText(/Heure en cours à Tunis : 10\s*h\s*00/);
  await expect(page.locator("[data-now]")).toHaveCount(1);
  await page.getByText("Voir les chiffres heure par heure").click();
  await expect(page.getByRole("row", { name: /^10:00/ })).toContainText("(heure en cours)");
  await page.goto("/en/tableau-de-bord");
  await expect(page.locator("main")).toContainText("Present hour in Tunis: 10:00");
  await page.goto("/ar/tableau-de-bord");
  await expect(page.locator("main")).toContainText("الساعة الحالية في تونس: 10:00");
});

test("BO-01 A01 no objective is known, so no rate has a bar or names one", async ({ page }) => {
  await fakeApi(page, { me: me("management"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  const tiles = page.locator("section[aria-label='Activité']");
  await expect(tiles).toContainText("75 %");
  await expect(tiles).not.toContainText("Objectif");
  await expect(tiles.getByRole("meter").or(tiles.getByRole("progressbar"))).toHaveCount(0);
});

// DR05 confirms, DR08 assigns (DR07 only views dispatch), DR03 opens an order. Per row: received, pickup_failed, confirmed.
const RISK_ACTIONS = [
  ["operations", ["Confirmer", "Ouvrir", "Affecter un livreur"], 0],
  ["admin", ["Confirmer", "Ouvrir", "Affecter un livreur"], 0],
  ["agent", ["Confirmer", "Ouvrir", "Ouvrir"], 0],
  ["logistics", ["Ouvrir", "Ouvrir", "Affecter un livreur"], 2],
  ["customer_service", ["Ouvrir", "Ouvrir", "Ouvrir"], null],
  ["management", [], null],
] as const;

for (const [role, actions, filled] of RISK_ACTIONS) {
  test(`BO-01 DR05 DR08 the ${role} gets on each risky order only what it may do`, async ({
    page,
  }) => {
    await fakeApi(page, { me: me(role), dashboard: { status: 200, body: MIXED } });
    await page.goto("/fr/tableau-de-bord");
    const rows = page.locator("section", { has: page.locator("#risk-title") }).locator("tbody tr");
    await expect(rows).toHaveCount(3);
    const found = rows.locator("td:nth-child(6) a");
    await expect(found).toHaveText([...actions]);
    for (const [i] of actions.entries())
      await expect(found.nth(i)).toHaveClass(i === filled ? /bg-orange/ : /bg-surface/);
  });
}

test("BO-01 DR08 each action goes where it is done, the dispatch queue filtered as the order's offer", async ({
  page,
}) => {
  await fakeApi(page, { me: me("operations"), dashboard: { status: 200, body: MIXED } });
  await page.goto("/fr/tableau-de-bord");
  await expect(
    page.getByRole("link", { name: "Confirmer la commande FG-R9XT-4MLA" }),
  ).toHaveAttribute("href", `/fr/commandes/${RISK_ID_A}`);
  await expect(page.getByRole("link", { name: "Affecter un livreur" })).toHaveAttribute(
    "href",
    `/fr/dispatch?service=standard&order=${RISK_ID_B}`,
  );
});

for (const width of [1440, 360]) {
  test(`BO-01 A01 at ${width} px nothing to handle is a slim line, and the skeleton is as slim`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await fakeApi(page, { me: me("operations"), dashboard: { status: 200, body: QUIET } });
    const release = await hold(page, (url) => url.pathname === "/v1/dashboard");
    await page.goto("/fr/tableau-de-bord");
    const skeleton = (await page.getByTestId("handle-skeleton").boundingBox())!;
    release();
    await expect(handleOf(page)).toContainText("Rien à traiter pour le moment.");
    const calm = (await handleOf(page).boundingBox())!;
    expect(calm).toEqual(skeleton);
    expect(calm.height).toBeLessThanOrEqual(width === 360 ? 48 : 32);
  });
}

test("BO-01 A01 at 360 px the band has one count per row, full width", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await fakeApi(page, { me: me("operations"), dashboard: answer });
  await page.goto("/fr/tableau-de-bord");
  const links = handleOf(page).getByRole("link");
  await expect(links).toHaveCount(4);
  const list = (await handleOf(page).getByRole("list").boundingBox())!;
  const boxes = await Promise.all((await links.all()).map((l) => l.boundingBox()));
  for (const [i, box] of boxes.entries()) {
    expect(box!.width).toBe(list.width);
    if (i) expect(box!.y).toBeGreaterThanOrEqual(boxes[i - 1]!.y + boxes[i - 1]!.height);
  }
});
