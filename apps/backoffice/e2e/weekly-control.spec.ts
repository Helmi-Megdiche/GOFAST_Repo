import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, apiError, checkPage, fakeApi, me, type Call } from "./helpers";
import { breakdown, indicators } from "./indicators-fixtures";
import {
  EMPTY,
  MARK,
  GAPS,
  OPEN_GAPS,
  OTHER_MARK,
  recentWeeks,
  weeklyControl,
  type WeeklyControl,
} from "./weekly-control-fixtures";

// R706 T46 DR02: the weekly control of management and its banner on A30, against a faked /v1.

type Role = Parameters<typeof me>[0] & string;
type Reply = { status: number; body?: unknown } | "abort";
const ROUTE = /^\/v1\/weekly-controls\/([^/]+)(\/check)?$/;
// The page's clock is fixed (RV-08): Tuesday 22 December 2026, so the last ended week is that of 14 December.
const NOW = new Date("2026-12-22T10:00:00Z");
const PAGE = "/fr/direction/controle-hebdomadaire";

type Options = {
  /** Over the fixture of any week read. */
  over?: Partial<WeeklyControl>;
  /** Instead of the control, per read (0 is the first). */
  read?: (week: string, n: number) => Reply | undefined;
  /** Instead of recording a mark, per POST (0 is the first). */
  write?: (week: string, n: number) => Reply | undefined;
  /** The mark the server answers: its own, or that of someone who came first. */
  mark?: typeof MARK;
};

/** Signs a role in against a fake that keeps the marks, as the server does. `asked` holds every call of the route. */
async function signIn(page: Page, role: Role, options: Options = {}) {
  await page.clock.setFixedTime(NOW);
  const marks: Record<string, typeof MARK> = {};
  const asked: { method: string; week: string; body: unknown }[] = [];
  const count = (method: string) => asked.filter((c) => c.method === method).length;
  const fake = await fakeApi(page, {
    me: me(role),
    handlers: [
      (call: Call) => {
        if (call.method === "GET" && call.path === "/v1/indicators") {
          const month = new URLSearchParams(call.search).get("month")!;
          return { status: 200, body: indicators(month) };
        }
        // QB1: the page reads the month by zone and by offer too (indicators-breakdown.spec.ts covers it).
        if (call.method === "GET" && call.path === "/v1/indicators/breakdown") {
          const month = new URLSearchParams(call.search).get("month")!;
          return { status: 200, body: breakdown(month) };
        }
        const match = ROUTE.exec(call.path);
        if (!match) return undefined;
        const [, week, check] = match as unknown as [string, string, string | undefined];
        asked.push({ method: call.method, week, body: call.body });
        if (call.method === "POST" && check) {
          const other = options.write?.(week, count("POST") - 1);
          if (other) return other;
          marks[week] = options.mark ?? MARK;
          return { status: 200, body: marks[week] };
        }
        if (call.method !== "GET" || check) return undefined;
        const other = options.read?.(week, count("GET") - 1);
        if (other) return other;
        const control = weeklyControl(week, {
          recent_weeks: recentWeeks(marks),
          ...options.over,
        });
        return {
          status: 200,
          body: { ...control, check: marks[week] ?? control.check },
        };
      },
    ],
  });
  return { fake, asked };
}

const main = (page: Page) => page.locator("main");
const select = (page: Page) => page.getByLabel("Semaine", { exact: true });
const card = (page: Page, name: string) => page.getByRole("region", { name, exact: true }).first();
const status = (page: Page) => card(page, "État du contrôle");
const loaded = (page: Page) => expect(status(page)).toBeVisible();
const markButton = (page: Page) =>
  status(page).getByRole("button", { name: "Marquer comme contrôlée" });
const dialog = (page: Page) => page.getByRole("dialog");
const confirm = (page: Page) =>
  dialog(page).getByRole("button", { name: "Marquer comme contrôlée" });
const tile = (page: Page, label: string) =>
  main(page)
    .locator("div.rounded-xl")
    .filter({ has: page.locator("span.text-xs", { hasText: new RegExp(`^${label}$`) }) });
const plain = (text: string) => text.replace(/\s+/g, " ").trim();
/** The cells of every row of the table of a card, as read on screen. */
const rows = async (page: Page, name: string) => {
  const trs = await card(page, name).locator("tbody tr").all();
  return Promise.all(
    trs.map(async (tr) => (await tr.locator("td").allInnerTexts()).map((text) => plain(text))),
  );
};

test("T46 R706: the three lists and the totals are exactly those of the answer", async ({
  page,
}) => {
  const { fake, asked } = await signIn(page, "management");
  await page.goto(PAGE);
  await loaded(page);
  await expect(page.locator("main h1")).toHaveText("Contrôle hebdomadaire");
  await expect(main(page)).toContainText(
    "Semaine du lundi 14 décembre 2026 au dimanche 20 décembre 2026",
  );

  expect(await rows(page, "Écarts de caisse")).toEqual([
    [
      "Ali R.",
      "15 décembre 2026 18 h 05 Par Hana M.",
      "1 510,000 TND",
      "1 495,000 TND",
      "-15,000 TND",
      "Motif du comptage : Billet de 20 manquant, monnaie rendue en trop",
      "Clôturée Transmis par Sami K. Motif : Aucune pièce fournie Justifié par Nadia B. Motif : Reçu retrouvé",
    ],
    [
      "Youssef A.",
      "18 décembre 2026 17 h 40 Par Hana M.",
      "295,000 TND",
      "297,500 TND",
      "+2,500 TND",
      "Motif du comptage : Pourboire mélangé à la remise",
      "Clôturée Justifié par Sami K. Motif : Pourboire rendu au livreur",
    ],
    [
      "Mehdi S.",
      "19 décembre 2026 18 h 00 Par Hana M.",
      "180,000 TND",
      "180,000 TND",
      "0,000 TND",
      "Motif du livreur : J'ai remis 200 dinars, pas 180",
      "Clôturée Non justifié, décidé par Nadia B. Motif : Reçu signé de 180 dinars",
    ],
  ]);
  expect(await rows(page, "Règlements annulés")).toEqual([
    [
      "FAC-2026-0000041",
      "1 638,000 TND",
      "Virement VIR-88231",
      "10 décembre 2026 Sami K.",
      "15 décembre 2026 09 h 20 Sami K.",
      "Virement saisi deux fois",
    ],
    [
      "FAC-2026-0000057",
      "48,500 TND",
      "Espèces Sans référence",
      "16 décembre 2026 La plateforme",
      "16 décembre 2026 15 h 00 La plateforme",
      "Espèces du livreur corrigées : un nouveau règlement remplace celui-ci.",
    ],
  ]);
  expect(await rows(page, "Avoirs émis")).toEqual([
    [
      "AV-2026-0000007",
      "FAC-2026-0000033",
      "120,500 TND",
      "Colis endommagé, remise accordée",
      "Leïla T.",
      "Walid H.",
      "Sami K. 19 décembre 2026 12 h 30",
    ],
  ]);

  await expect(tile(page, "Écarts de caisse")).toContainText(
    /3\s*Manquant : 15,000\sTND, excédent : 2,500\sTND/,
  );
  await expect(
    card(page, "Écarts de caisse").locator('tr[data-session="cs-3"] td').nth(4),
  ).not.toHaveClass(/text-danger/);
  await expect(tile(page, "Règlements annulés")).toContainText(/2\s*Total : 1\s686,500\sTND/);
  await expect(tile(page, "Avoirs émis")).toContainText(/1\s*Total : 120,500\sTND/);

  await expect(
    card(page, "Règlements annulés").getByRole("link", { name: "FAC-2026-0000041" }),
  ).toHaveAttribute("href", "/fr/factures/inv-41");
  await expect(
    card(page, "Avoirs émis").getByRole("link", { name: "FAC-2026-0000033" }),
  ).toHaveAttribute("href", "/fr/factures/inv-33");
  await expect(
    card(page, "Écarts de caisse").getByRole("link", { name: "Voir les caisses" }),
  ).toHaveAttribute("href", "/fr/caisses");
  // The sidebar item Direction stays on, and no other item was added.
  await expect(page.locator('a[href="/fr/direction"][aria-current="page"]')).toHaveCount(1);
  await expect(page.locator('nav a[href*="controle"]')).toHaveCount(0);
  expect(asked).toEqual([{ method: "GET", week: "2026-12-14", body: null }]);
  expect(fake.unexpected).toEqual([]);
});

test("R702 R704 DR29 T27: a gap settled without the driver is marked in its status cell", async ({
  page,
}) => {
  const [first, second, third] = GAPS;
  const silent = {
    ...second!,
    settled_without_driver: true,
    driver_agreed: null,
    driver_confirmed_at: null,
  };
  await signIn(page, "management", { over: { cash_gaps: [first!, silent, third!] } });
  await page.goto(PAGE);
  const gaps = card(page, "Écarts de caisse");
  await expect(gaps.locator('tr[data-session="cs-2"] td').last()).toContainText(
    "Décidé sans la réponse du livreur",
  );
  await expect(gaps.getByText("Décidé sans la réponse du livreur")).toHaveCount(1);
});

test("R706: the list of weeks says which to check, and the address follows it", async ({
  page,
}) => {
  const { asked } = await signIn(page, "management");
  await page.goto(PAGE);
  await loaded(page);
  const options = select(page).locator("option");
  await expect(options).toHaveCount(27);
  await expect(options.nth(0)).toHaveText("Du 21 décembre 2026 au 27 décembre 2026 (en cours)");
  await expect(options.nth(1)).toHaveText("Du 14 décembre 2026 au 20 décembre 2026 (à contrôler)");
  await expect(options.nth(2)).toHaveText("Du 7 décembre 2026 au 13 décembre 2026 (contrôlée)");
  await expect(options.nth(4)).toHaveText("Du 23 novembre 2026 au 29 novembre 2026");
  await select(page).selectOption("2026-11-30");
  await expect(page).toHaveURL(/\?week=2026-11-30$/);
  await expect(main(page)).toContainText("Semaine du lundi 30 novembre 2026");
  await loaded(page);
  await page.goBack();
  await expect(select(page)).toHaveValue("2026-12-14");
  // The address and the list change before the read is sent.
  await expect
    .poll(() => asked.map((c) => c.week))
    .toEqual(["2026-12-14", "2026-11-30", "2026-12-14"]);
});

test("T46 R706: management marks the week, once, and its name and the date show", async ({
  page,
}) => {
  const { fake, asked } = await signIn(page, "management");
  await page.goto(PAGE);
  await loaded(page);
  await expect(status(page)).toContainText("À contrôler");
  await markButton(page).click();
  await expect(dialog(page)).toContainText(
    "La marque porte votre nom et la date. Elle est définitive.",
  );
  expect(asked.filter((c) => c.method === "POST")).toEqual([]);
  await confirm(page).dblclick();
  await expect(status(page)).toContainText("Contrôlée par Nadia B. le 22 décembre 2026 à 11 h 00.");
  await expect(dialog(page)).toHaveCount(0);
  await expect(markButton(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "État du contrôle" })).toBeFocused();
  await expect(status(page).getByRole("status")).toHaveText(
    "Le contrôle de la semaine est enregistré.",
  );
  await expect(select(page).locator("option:checked")).toContainText("(contrôlée)");
  expect(asked.map((c) => [c.method, c.week])).toEqual([
    ["GET", "2026-12-14"],
    ["POST", "2026-12-14"],
    ["GET", "2026-12-14"],
  ]);
  expect(asked[1]!.body).toBeNull();
  expect(fake.unexpected).toEqual([]);
});

test("T46 R706: with gaps still to decide there is no mark, a sentence and a link to the desks", async ({
  page,
}) => {
  const { asked } = await signIn(page, "management", { over: { cash_gaps: OPEN_GAPS } });
  await page.goto(PAGE);
  await loaded(page);
  await expect(status(page)).toContainText("À contrôler");
  await expect(status(page)).toContainText(
    "2 écarts de caisse attendent encore la réponse du livreur ou une décision : la semaine ne peut pas être marquée avant.",
  );
  await expect(status(page).getByRole("link", { name: "Voir les caisses" })).toHaveAttribute(
    "href",
    "/fr/caisses",
  );
  await expect(status(page).getByRole("button")).toHaveCount(0);
  expect(asked.map((c) => c.method)).toEqual(["GET"]);
});

const OPEN_GAPS_REFUSAL: Reply = {
  status: 422,
  body: {
    error: {
      code: "RULE_REFUSED",
      message: "SERVER TEXT, never shown",
      fields: [{ name: "week", reason: "openGaps" }],
      trace_id: "tr-e2e",
    },
  },
};

test("T46 R706: an openGaps refusal says why, and the page reads again when the dialog closes", async ({
  page,
}) => {
  const { asked } = await signIn(page, "management", {
    write: () => OPEN_GAPS_REFUSAL,
    read: (week, n) =>
      n === 0 ? undefined : { status: 200, body: weeklyControl(week, { cash_gaps: OPEN_GAPS }) },
  });
  await page.goto(PAGE);
  await markButton(page).click();
  await confirm(page).click();
  await expect(dialog(page).getByRole("alert")).toHaveText(
    "Des écarts de caisse de cette semaine attendent la réponse du livreur ou une décision. Fermez cette fenêtre pour les voir.",
  );
  expect(asked.map((c) => c.method)).toEqual(["GET", "POST"]);
  await dialog(page).getByRole("button", { name: "Pas encore" }).click();
  await expect(status(page)).toContainText(
    "2 écarts de caisse attendent encore la réponse du livreur ou une décision",
  );
  await expect(markButton(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "État du contrôle" })).toBeFocused();
  expect(asked.map((c) => c.method)).toEqual(["GET", "POST", "GET"]);
});

test("R706: closing the dialog marks nothing", async ({ page }) => {
  const { asked } = await signIn(page, "management");
  await page.goto(PAGE);
  await markButton(page).click();
  await dialog(page).getByRole("button", { name: "Pas encore" }).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(asked.map((c) => c.method)).toEqual(["GET"]);
});

test("R706: a week someone else marked first shows their name", async ({ page }) => {
  await signIn(page, "management", { mark: OTHER_MARK });
  await page.goto(PAGE);
  await markButton(page).click();
  await confirm(page).click();
  await expect(status(page)).toContainText("Contrôlée par Karim Z. le 22 décembre 2026 à 09 h 15.");
});

for (const [name, reply, message] of [
  ["a 500", apiError(500, "INTERNAL_ERROR") as Reply, "Le service ne répond pas. Réessayez."],
  ["a cut", "abort" as Reply, "Le service ne répond pas. Réessayez."],
  [
    "a 403",
    apiError(403, "ACCESS_DENIED") as Reply,
    "Votre rôle n'a pas le droit d'effectuer cette action.",
  ],
] as const) {
  test(`R706: after ${name} on the mark the dialog says so and a retry works`, async ({ page }) => {
    const { asked } = await signIn(page, "management", {
      write: (_week, n) => (n === 0 ? reply : undefined),
    });
    await page.goto(PAGE);
    await markButton(page).click();
    await confirm(page).click();
    await expect(dialog(page).getByRole("alert")).toHaveText(message);
    await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
    await confirm(page).click();
    await expect(status(page)).toContainText("Contrôlée par Nadia B.");
    expect(asked.filter((c) => c.method === "POST")).toHaveLength(2);
  });
}

test("R706: the running week cannot be marked", async ({ page }) => {
  await signIn(page, "management");
  await page.goto(`${PAGE}?week=2026-12-21`);
  await loaded(page);
  await expect(status(page)).toContainText(
    "La semaine n'est pas finie, le contrôle se fera à partir du lundi 28 décembre 2026.",
  );
  await expect(status(page).getByRole("button")).toHaveCount(0);
});

test("R706: with two accountants the control is not required, and can still be done", async ({
  page,
}) => {
  await signIn(page, "management", { over: { active_accountants: 2, required: false } });
  await page.goto(PAGE);
  await expect(status(page)).toContainText(
    "Il y a 2 comptables actifs : le contrôle hebdomadaire n'est pas demandé.",
  );
  await expect(markButton(page)).toBeVisible();
  await expect(select(page).locator("option:checked")).not.toContainText("à contrôler");
});

test("R706: an empty week says so in each of the three lists", async ({ page }) => {
  await signIn(page, "management", { over: EMPTY });
  await page.goto(PAGE);
  await loaded(page);
  await expect(card(page, "Écarts de caisse")).toContainText(
    "Aucun écart de caisse cette semaine.",
  );
  await expect(card(page, "Règlements annulés")).toContainText(
    "Aucun règlement annulé cette semaine.",
  );
  await expect(card(page, "Avoirs émis")).toContainText("Aucun avoir émis cette semaine.");
  await expect(main(page).getByRole("table")).toHaveCount(0);
  await expect(tile(page, "Écarts de caisse")).not.toHaveClass(/bg-danger-tint/);
});

for (const [query, message] of [
  ["?week=abc", "Choisissez une semaine dans la liste."],
  ["?week=", "Choisissez une semaine dans la liste."],
  ["?week=2026-02-30", "Choisissez une semaine dans la liste."],
  ["?week=2026-12-15", "Une semaine commence un lundi. Choisissez-la dans la liste."],
  ["?week=2026-12-28", "Cette semaine n'a pas encore commencé."],
] as const) {
  test(`R706: the address ${query} is refused at the list, with no call`, async ({ page }) => {
    const { asked } = await signIn(page, "management");
    await page.goto(`${PAGE}${query}`);
    await expect(select(page)).toHaveAttribute("aria-invalid", "true");
    await expect(select(page)).toHaveAccessibleDescription(message);
    await expect(select(page)).toBeFocused();
    await expect(main(page).getByRole("region")).toHaveCount(0);
    expect(asked).toEqual([]);
    await select(page).selectOption("2026-12-14");
    await loaded(page);
    expect(asked.map((c) => c.week)).toEqual(["2026-12-14"]);
  });
}

for (const role of [
  "operations",
  "agent",
  "logistics",
  "customer_service",
  "accountant",
  "cashier",
  "admin",
] as const) {
  test(`DR02 R706: ${role} has no access to the weekly control, and nothing is asked`, async ({
    page,
  }) => {
    const { asked } = await signIn(page, role);
    await page.goto(PAGE);
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    expect(asked).toEqual([]);
  });
}

test("T46 R706: Direction receives the weeks to check, with a link to the oldest one", async ({
  page,
}) => {
  const { fake, asked } = await signIn(page, "management");
  await page.goto("/fr/direction");
  const link = main(page).getByRole("link", { name: "2 semaines à contrôler" });
  await expect(link).toHaveAttribute("href", "/fr/direction/controle-hebdomadaire?week=2026-11-30");
  expect(asked.map((c) => [c.method, c.week])).toEqual([["GET", "2026-12-14"]]);
  await link.click();
  await expect(select(page)).toHaveValue("2026-11-30");
  expect(fake.unexpected).toEqual([]);
});

for (const [name, over] of [
  ["nothing waits", { recent_weeks: recentWeeks({ "2026-12-14": MARK, "2026-11-30": MARK }) }],
  ["the control is not required", { active_accountants: 2, required: false }],
] as const) {
  test(`R706: when ${name}, Direction has only the quiet link`, async ({ page }) => {
    await signIn(page, "management", { over });
    const answered = page.waitForResponse(/weekly-controls/);
    await page.goto("/fr/direction");
    await answered;
    await expect(main(page).getByRole("link", { name: "Contrôle hebdomadaire" })).toHaveAttribute(
      "href",
      "/fr/direction/controle-hebdomadaire",
    );
    await expect(main(page)).not.toContainText("à contrôler");
  });
}

test("R706: a failed read of the control leaves the indicators and the quiet link", async ({
  page,
}) => {
  await signIn(page, "management", { read: () => apiError(500, "INTERNAL_ERROR") as Reply });
  await page.goto("/fr/direction");
  await expect(card(page, "Volumes")).toBeVisible();
  await expect(main(page).getByRole("link", { name: "Contrôle hebdomadaire" })).toBeVisible();
  await expect(main(page).getByRole("alert")).toHaveCount(0);
});

for (const role of ["operations", "accountant", "admin"] as const) {
  test(`DR02 R706: ${role} sees neither the banner nor the link, and nothing is asked`, async ({
    page,
  }) => {
    const { asked } = await signIn(page, role);
    await page.goto("/fr/direction");
    await expect(card(page, "Volumes")).toBeVisible();
    await expect(main(page).locator('a[href*="controle"]')).toHaveCount(0);
    expect(asked).toEqual([]);
  });
}

test("R706: a cut shows an error, and retry reads again", async ({ page }) => {
  const { asked } = await signIn(page, "management", {
    read: (_week, n) => (n === 0 ? "abort" : undefined),
  });
  await page.goto(PAGE);
  await expect(main(page).getByRole("alert")).toContainText(
    "Impossible de charger le contrôle de la semaine.",
  );
  await expect(main(page).getByRole("region")).toHaveCount(0);
  await page.getByRole("button", { name: "Réessayer" }).click();
  await loaded(page);
  expect(asked).toHaveLength(2);
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`T46 R706 in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { fake } = await signIn(page, "management");
      await page.goto(`/${locale.code}/direction/controle-hebdomadaire`);
      await expect(main(page).getByRole("table")).toHaveCount(3);
      await checkPage(page, locale);
      // The dialog too.
      await main(page).locator("[data-state=toCheck] > button").click();
      await expect(dialog(page)).toBeVisible();
      await checkPage(page, locale);
      expect(fake.unexpected).toEqual([]);
    });
  }

  test(`T46 R706: the open-gap card in ${locale.code} passes the page checks at 360px`, async ({
    page,
  }) => {
    await page.setViewportSize(VIEWPORTS[1]);
    await signIn(page, "management", { over: { cash_gaps: OPEN_GAPS } });
    await page.goto(`/${locale.code}/direction/controle-hebdomadaire`);
    await expect(main(page).locator("[data-state=toCheck] a")).toBeVisible();
    await checkPage(page, locale);
  });

  test(`T46 R706: the banner of Direction in ${locale.code} passes the page checks`, async ({
    page,
  }) => {
    await page.setViewportSize(VIEWPORTS[1]);
    await signIn(page, "management");
    await page.goto(`/${locale.code}/direction`);
    await expect(main(page).locator('a[href*="?week=2026-11-30"]')).toBeVisible();
    await expect(main(page).getByRole("region")).toHaveCount(8);
    await checkPage(page, locale);
  });
}
