import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, alertOf, apiError, checkPage, fakeApi, me } from "./helpers";
import {
  CASH_CLOSED,
  CASH_DECLARED,
  CASH_ESCALATED,
  CASH_GAP,
  CASH_OPEN,
  COUNTER,
  ITEMS,
  cashSession,
} from "./cash-fixtures";
import { parseCsv } from "./csv";
import { messages } from "@fastgo/i18n";
import { onToday } from "./today";

// GH-234 C4 FIN-06, T27, DR27 DR28 DR29, CC2 (A22 Caisses du jour), against a faked /v1. The answers are typed on the contract (cash-fixtures.ts).

const DR27_ROLES = ["management", "operations", "logistics", "accountant", "cashier"] as const;
const NO_ACCESS_ROLES = ["agent", "customer_service", "admin"] as const;

const list = { status: 200, body: { items: ITEMS, next_cursor: "cur-1" } };
const pages = (query: URLSearchParams) =>
  query.get("cursor") === "cur-1"
    ? {
        status: 200,
        body: {
          items: [
            cashSession({
              id: "9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d09",
              driver: { id: "7c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e09", name: "Maya Z." },
            }),
          ],
          next_cursor: null,
        },
      }
    : list;

const open = (page: Page, name: string) =>
  page.getByRole("button", { name: `Ouvrir la caisse de ${name}` }).click();

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`T27 DR27 A22 in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe, with the panel open`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = await fakeApi(page, { me: me("accountant"), cash: pages });
      await page.goto(`/${locale.code}/caisses?caisse=${CASH_GAP}`);
      await expect(page.locator("main h1")).toBeVisible();
      await expect(page.getByText("Walid M.").first()).toBeVisible();
      await expect(page.locator("main aside h2")).toBeVisible();
      await checkPage(page, locale);
      expect(api.unexpected).toEqual([]);
    });
  }
}

test("T27 A22 in ar: tile numbers are separate LTR islands, driver names are isolated", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await fakeApi(page, { me: me("accountant"), cash: pages });
  await page.goto(`/ar/caisses?caisse=${CASH_GAP}`);
  const closed = page.locator("main").getByText("الصناديق المغلقة").locator("xpath=..");
  await expect(closed).toContainText("من");
  // Each number is its own dir="ltr" element; the sentence itself is not forced LTR.
  await expect(closed.locator('bdi[dir="ltr"]').filter({ hasText: /^\d+$/ })).toHaveCount(2);
  expect(await closed.locator('bdi[dir="ltr"]').allTextContents()).toEqual(
    expect.arrayContaining(["1", "5"]),
  );
  await expect(closed.locator('[dir="ltr"]').filter({ hasText: "من" })).toHaveCount(0);
  // The pager line: the count and the page number are islands too.
  await expect(
    page.locator("main p").filter({ hasText: "الصفحة" }).last().locator('bdi[dir="ltr"]'),
  ).toHaveText(["5", "1"]);
  // The driver name in the panel heading is isolated.
  await expect(page.locator("main aside h2 bdi")).toHaveText("Walid M.");
});

test("DR27 A22 screenshots at 1440 px in fr and ar", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await fakeApi(page, { me: me("accountant"), cash: pages });
  for (const code of ["fr", "ar"]) {
    await page.goto(`/${code}/caisses?caisse=${CASH_GAP}`);
    await expect(page.locator("main aside h2")).toBeVisible();
    await expect(page.locator("main button[aria-disabled=false]")).toBeVisible();
    await page.screenshot({
      path: `${process.env.SHOTS_DIR ?? "test-results/shots"}/a22-${code}.png`,
      fullPage: true,
      animations: "disabled", // the button fades in from its disabled colours
    });
  }
});

for (const role of DR27_ROLES) {
  test(`DR27 the ${role} opens A22 and the sidebar offers Caisses`, async ({ page }) => {
    await fakeApi(page, { me: me(role), cash: pages });
    await page.goto("/fr/caisses");
    await expect(page.locator("main h1")).toHaveText("Caisses du jour");
    await expect(
      page.getByRole("navigation", { name: "Back-office" }).getByRole("link", { name: "Caisses" }),
    ).toBeVisible();
  });
}

for (const role of NO_ACCESS_ROLES) {
  test(`DR27 the ${role} gets no access, and no cash session is requested`, async ({ page }) => {
    const api = await fakeApi(page, { me: me(role), cash: pages });
    await page.goto("/fr/caisses");
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    expect(api.calls.filter((c) => c.path.startsWith("/v1/cash-sessions"))).toEqual([]);
  });
}

test("DR27 a 403 of the API on the list is the no-access page", async ({ page }) => {
  await fakeApi(page, { me: me("cashier"), cash: apiError(403, "ACCESS_DENIED") });
  await page.goto("/fr/caisses");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
});

test("T27 the four tiles and the table: expected, counted, gap to handle, closed x of n, late flag from the API", async ({
  page,
}) => {
  await fakeApi(page, { me: me("accountant"), cash: pages });
  await page.goto("/fr/caisses");
  const tiles = page.locator("main").getByText("Écart à traiter").locator("..");
  await expect(page.getByText("Attendu").first()).toBeVisible();
  await expect(page.getByText("325,000 TND").first()).toBeVisible(); // 5 x 65,000
  await expect(page.getByText("195,000 TND").first()).toBeVisible(); // 60 + 70 + 65
  await expect(tiles).toContainText("10,000 TND"); // |-5| + |+5|
  await expect(tiles).toContainText("2 caisses sur cette page");
  await expect(tiles).toContainText("Walid M., Hela K.");
  await expect(page.getByText("sur cette page").first()).toBeVisible();
  await expect(page.getByText("1 sur 5")).toBeVisible();
  const late = page.getByRole("row", { name: /Karim T\./ });
  await expect(late).toContainText("Remise en retard, COD bloqué");
  const declared = page.getByRole("row", { name: /Sami R\./ });
  await expect(declared).toContainText("Remise déclarée, à compter");
  await expect(declared).not.toContainText("COD bloqué");
  await expect(page.getByRole("row", { name: /Walid M\./ })).toContainText("-5,000 TND");
  await expect(page.getByRole("row", { name: /Yosr L\./ })).toContainText("Clôturée");
  await expect(page.getByRole("button", { name: "Exporter" })).toBeEnabled();
});

test("T27 filters: status and late go to the address and to the API; a new filter closes the panel and goes back to page 1", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("accountant"), cash: pages });
  await page.goto(`/fr/caisses?cursor=cur-1&caisse=${CASH_GAP}`);
  await expect(page.getByRole("button", { name: "Ouvrir la caisse de Maya Z." })).toBeVisible();
  await page.getByRole("button", { name: "Clôturée", exact: true }).click();
  await expect(page).toHaveURL(/\/fr\/caisses\?status=closed$/);
  await page.getByRole("button", { name: "En retard", exact: true }).click();
  await expect(page).toHaveURL(/\/fr\/caisses\?status=closed&late=true$/);
  await expect
    .poll(() => api.calls.filter((c) => c.path === "/v1/cash-sessions").at(-1)?.search)
    .toBe("?status=closed&late=true");
  await expect(page.getByRole("button", { name: "En retard", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.getByRole("button", { name: "Réinitialiser" }).click();
  await expect(page).toHaveURL(/\/fr\/caisses$/);
});

test("T27 next and previous walk the cursors kept in the address", async ({ page }) => {
  await fakeApi(page, { me: me("accountant"), cash: pages });
  await page.goto("/fr/caisses");
  await page.getByRole("button", { name: "Suivant" }).click();
  await expect(page).toHaveURL(/\/fr\/caisses\?cursor=cur-1$/);
  await expect(page.getByRole("button", { name: "Ouvrir la caisse de Maya Z." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Suivant" })).toBeDisabled();
  await page.getByRole("button", { name: "Précédent" }).click();
  await expect(page).toHaveURL(/\/fr\/caisses$/);
});

test("T27 an unreachable API shows the error and Réessayer reads again", async ({ page }) => {
  let n = 0;
  await fakeApi(page, { me: me("accountant"), cash: () => (n++ === 0 ? "abort" : list) });
  await page.goto("/fr/caisses");
  await expect(alertOf(page)).toContainText("Impossible de charger les caisses.");
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByRole("button", { name: "Ouvrir la caisse de Walid M." })).toBeVisible();
});

test("T27 the panel shows freight, COD, expected, who counted and the gap; opening it asks the API for nothing", async ({
  page,
}) => {
  const api = await fakeApi(page, { me: me("accountant"), cash: pages });
  await page.goto("/fr/caisses");
  await expect(page.getByRole("button", { name: "Ouvrir la caisse de Walid M." })).toBeVisible();
  // The shell reads the alerts for its bell (RA7) and, each time the live channel cannot connect, the session (/v1/me), whenever that
  // happens: not the panel's doing.
  const shell = ["/v1/alerts", "/v1/me"];
  const asked = () => api.calls.filter((c) => !shell.includes(c.path)).length;
  const before = asked();
  await open(page, "Walid M.");
  const panel = page.locator("main aside");
  await expect(panel.getByRole("heading", { name: "Caisse de Walid M." })).toBeFocused();
  await expect(panel).toContainText("Frais de port");
  await expect(panel).toContainText("16,500 TND");
  await expect(panel).toContainText("COD");
  await expect(panel).toContainText("48,500 TND");
  await expect(
    panel.locator("dt", { hasText: /^Attendu$/ }).locator("xpath=following-sibling::dd[1]"),
  ).toContainText("65,000 TND");
  await expect(panel).toContainText("Compté par Nadia B.");
  await expect(panel).toContainText("-5,000 TND");
  await expect(panel).toContainText("Billet manquant");
  await expect(page).toHaveURL(new RegExp(`caisse=${CASH_GAP}$`));
  expect(asked()).toBe(before);
});

const receipts = [
  { number: "RC-2026-0001", party: "driver" as const, issued_at: "2026-12-10T16:30:00Z" },
  { number: "RC-2026-0002", party: "cashier" as const, issued_at: "2026-12-10T16:30:00Z" },
];
const ceilingState = (held: number, state: "ok" | "warn" | "reached") => ({
  held_millimes: held,
  ceiling_millimes: 500000,
  state,
});

test("T27 R702 the panel shows both receipts after the driver confirms (number, whose, time in Tunis)", async ({
  page,
}) => {
  const session = cashSession({
    id: "9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d20",
    driver: { id: "7c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e20", name: "Rim S." },
    status: "gapPending",
    declared_millimes: 65000,
    counted_millimes: 60000,
    counted_at: "2026-12-10T16:00:00Z",
    counted_by: COUNTER,
    gap_millimes: -5000,
    driver_confirmed_at: "2026-12-10T16:30:00Z",
    driver_agreed: true,
    receipts,
  });
  await fakeApi(page, {
    me: me("accountant"),
    cash: { status: 200, body: { items: [session, ...ITEMS], next_cursor: null } },
  });
  await page.goto("/fr/caisses");
  await open(page, "Rim S.");
  const box = page.locator("main aside").getByRole("region", { name: "Reçus" });
  await expect(box.getByRole("listitem")).toHaveCount(2);
  await expect(box).toContainText("Reçu du livreur");
  await expect(box).toContainText("RC-2026-0001");
  await expect(box).toContainText("Reçu du caissier");
  await expect(box).toContainText("RC-2026-0002");
  // 16:30 UTC is 17 h 30 in Africa/Tunis (UTC+1).
  await expect(box).toContainText("17 h 30");
  // A session without receipts shows no such section.
  await open(page, "Walid M.");
  await expect(page.locator("main aside").getByRole("region", { name: "Reçus" })).toHaveCount(0);
});

test("T27 R304 an open session at its ceiling shows the blocked state, one below shows ok", async ({
  page,
}) => {
  const open1 = (id: string, name: string, b2b: ReturnType<typeof ceilingState>) =>
    cashSession({
      id,
      driver: { id: `7c1d7c1e-0a52-4c0e-9b6a-${id.slice(-12)}`, name },
      ceilings: { b2b, b2c: ceilingState(10000, "ok") },
    });
  await fakeApi(page, {
    me: me("operations"),
    cash: {
      status: 200,
      body: {
        items: [
          open1("9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d30", "Anis F.", ceilingState(500000, "reached")),
          open1("9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d31", "Lina D.", ceilingState(100000, "ok")),
          ...ITEMS.filter((item) => item.status !== "open"),
        ],
        next_cursor: null,
      },
    },
  });
  await page.goto("/fr/caisses");
  await open(page, "Anis F.");
  let box = page.locator("main aside").getByRole("region", { name: /plafond/i });
  await expect(box.locator('li[data-state="reached"]')).toContainText("Plafond atteint");
  await expect(box.locator('li[data-state="reached"]')).toContainText("500,000 TND / 500,000 TND");
  await expect(box).toContainText("ne reçoit plus de mission avec espèces");
  await open(page, "Lina D.");
  box = page.locator("main aside").getByRole("region", { name: /plafond/i });
  await expect(box.locator('li[data-state="ok"]')).toHaveCount(2);
  await expect(box.locator('li[data-state="reached"]')).toHaveCount(0);
  await expect(box).not.toContainText("ne reçoit plus");
  // A session that is not open carries no ceilings.
  await open(page, "Walid M.");
  await expect(page.locator("main aside").getByRole("region", { name: /plafond/i })).toHaveCount(0);
});

test("T45 R701 logistics sees which drivers are near or at their ceiling on the A22 list", async ({
  page,
}) => {
  const open1 = (
    id: string,
    name: string,
    b2b: ReturnType<typeof ceilingState>,
    b2c = ceilingState(10000, "ok"),
  ) =>
    cashSession({
      id,
      driver: { id: `7c1d7c1e-0a52-4c0e-9b6a-${id.slice(-12)}`, name },
      ceilings: { b2b, b2c },
    });
  await fakeApi(page, {
    me: me("logistics"),
    cash: {
      status: 200,
      body: {
        items: [
          open1("9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d40", "Anis F.", ceilingState(400000, "warn")),
          open1(
            "9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d41",
            "Lina D.",
            ceilingState(400000, "warn"),
            ceilingState(500000, "reached"),
          ),
          open1("9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d42", "Sami K.", ceilingState(100000, "ok")),
          ...ITEMS.filter((item) => item.status !== "open"),
        ],
        next_cursor: null,
      },
    },
  });
  await page.goto("/fr/caisses");
  const row = (name: string) =>
    page
      .getByRole("row")
      .filter({ has: page.getByRole("button", { name: `Ouvrir la caisse de ${name}` }) });
  await expect(row("Anis F.").locator('[data-ceiling="warn"]')).toHaveText("Proche du plafond");
  // reached wins over warn on the other segment
  await expect(row("Lina D.").locator("[data-ceiling]")).toHaveCount(1);
  await expect(row("Lina D.").locator('[data-ceiling="reached"]')).toHaveText("Plafond atteint");
  await expect(row("Sami K.").locator("[data-ceiling]")).toHaveCount(0);
  await expect(page.locator("main [data-ceiling]")).toHaveCount(2);
  await checkPage(page, LOCALES[0]!);
});

test("DR29 the accountant resolves a gap: the reason is mandatory, then the decision is sent and the list read again", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("accountant", { user_id: "acc-other-accountant" }),
    cash: pages,
    cashStep: { status: 200, body: { ...ITEMS[2], status: "closed" } },
  });
  await page.goto(`/fr/caisses?caisse=${CASH_GAP}`);
  const panel = page.locator("main aside");
  await panel.getByRole("button", { name: "Valider et clôturer" }).click();
  await expect(panel).toContainText("Indiquez le motif de votre décision.");
  expect(api.calls.filter((c) => c.method === "POST")).toEqual([]);
  await panel
    .getByRole("textbox", { name: "Motif (obligatoire)", exact: true })
    .fill("Erreur de caisse");
  await panel.getByRole("button", { name: "Valider et clôturer" }).click();
  await expect(
    page.locator("main").getByRole("status").filter({ hasText: "La décision est enregistrée." }),
  ).toBeVisible();
  const post = api.calls.filter((c) => c.method === "POST");
  expect(post).toHaveLength(1);
  expect(post[0]!.path).toBe(`/v1/cash-sessions/${CASH_GAP}/resolve`);
  expect(post[0]!.body).toEqual({ decision: "justified", reason: "Erreur de caisse" });
  // The list is read again after the success message shows: wait for it, do not race it.
  await expect.poll(() => api.calls.filter((c) => c.path === "/v1/cash-sessions").length).toBe(2);
});

test("DR29 the accountant who declares the gap unjustified sends it to management", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("accountant", { user_id: "acc-other-accountant" }),
    cash: pages,
    cashStep: { status: 200, body: { ...ITEMS[2], status: "escalated" } },
  });
  await page.goto(`/fr/caisses?caisse=${CASH_GAP}`);
  const panel = page.locator("main aside");
  await panel.getByText("Écart non justifié", { exact: true }).click();
  await panel
    .getByRole("textbox", { name: "Motif (obligatoire)", exact: true })
    .fill("Pas de preuve");
  await panel.getByRole("button", { name: "Transmettre à la direction" }).click();
  await expect.poll(() => api.calls.filter((c) => c.method === "POST").length).toBe(1);
  expect(api.calls.find((c) => c.method === "POST")!.body).toEqual({
    decision: "unjustified",
    reason: "Pas de preuve",
  });
});

test("DR29 management sees the escalation and the form to decide an escalated session", async ({
  page,
}) => {
  await fakeApi(page, { me: me("management"), cash: pages });
  await page.goto(`/fr/caisses?caisse=${CASH_ESCALATED}`);
  const panel = page.locator("main aside");
  await expect(panel).toContainText("Transmis par Nadia B.");
  await expect(panel).toContainText("Aucun justificatif");
  await expect(panel.getByRole("button", { name: "Valider et clôturer" })).toBeVisible();
});

test("DR29 the accountant has no form on an escalated session", async ({ page }) => {
  await fakeApi(page, { me: me("accountant", { user_id: "acc-other" }), cash: pages });
  await page.goto(`/fr/caisses?caisse=${CASH_ESCALATED}`);
  await expect(page.locator("main aside h2")).toBeVisible();
  await expect(page.locator("main aside form")).toHaveCount(0);
});

for (const role of ["operations", "logistics", "cashier"] as const) {
  test(`DR29 the ${role} sees the gap but cannot resolve it`, async ({ page }) => {
    await fakeApi(page, { me: me(role), cash: pages });
    await page.goto(`/fr/caisses?caisse=${CASH_GAP}`);
    await expect(page.locator("main aside h2")).toBeVisible();
    await expect(page.getByRole("button", { name: /Valider et clôturer/ })).toHaveCount(0);
    await expect(page.locator("main aside form")).toHaveCount(0);
  });
}

test("CC2 R705 the person who counted is not offered to resolve their own count", async ({
  page,
}) => {
  // The accountant "acc-accountant" counted CASH_GAP (fixture): no form.
  await fakeApi(page, { me: me("accountant"), cash: pages });
  await page.goto(`/fr/caisses?caisse=${CASH_GAP}`);
  await expect(page.locator("main aside h2")).toBeVisible();
  await expect(page.getByRole("button", { name: "Valider et clôturer" })).toHaveCount(0);
});

test("CC2 R705 a 403 SAME_ACTOR (countedBySelf) shows its message and changes nothing", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("management"),
    cash: pages,
    cashStep: {
      status: 403,
      body: {
        error: {
          code: "SAME_ACTOR",
          message: "SERVER TEXT, never shown",
          fields: [{ name: "id", reason: "countedBySelf" }],
          trace_id: "tr-e2e",
        },
      },
    },
  });
  await page.goto(`/fr/caisses?caisse=${CASH_ESCALATED}`);
  const panel = page.locator("main aside");
  await panel.getByRole("textbox", { name: "Motif (obligatoire)", exact: true }).fill("Décision");
  await panel.getByRole("button", { name: "Valider et clôturer" }).click();
  await expect(panel.getByRole("alert")).toHaveText(
    "Vous ne pouvez pas valider l'écart d'une caisse que vous avez comptée.",
  );
  await expect(panel).not.toContainText("SERVER TEXT");
  expect(api.calls.filter((c) => c.path === "/v1/cash-sessions")).toHaveLength(1);
});

test("DR28 the cashier counts a declared session: the gap needs a reason, the expected amount is never sent", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("cashier"),
    cash: pages,
    cashStep: { status: 200, body: { ...ITEMS[1], status: "counted", counted_millimes: 60000 } },
  });
  await page.goto(`/fr/caisses?caisse=${CASH_DECLARED}`);
  const panel = page.locator("main aside");
  await expect(panel.getByRole("button", { name: /Valider et clôturer/ })).toHaveCount(0);
  const amount = panel.getByRole("textbox", { name: "Montant compté (TND)", exact: true });
  await amount.fill("60,000");
  await expect(panel).toContainText("Écart : -5,000 TND");
  await panel.getByRole("button", { name: "Enregistrer le comptage" }).click();
  await expect(panel).toContainText("Indiquez le motif de l'écart.");
  expect(api.calls.filter((c) => c.method === "POST")).toEqual([]);
  await panel.getByRole("textbox", { name: /Motif de l'écart/ }).fill("Billet manquant");
  await panel.getByRole("button", { name: "Enregistrer le comptage" }).click();
  await expect(
    page.locator("main").getByRole("status").filter({ hasText: "Le comptage est enregistré." }),
  ).toBeVisible();
  const post = api.calls.find((c) => c.method === "POST")!;
  expect(post.path).toBe(`/v1/cash-sessions/${CASH_DECLARED}/count`);
  expect(post.body).toEqual({ counted_millimes: 60000, reason: "Billet manquant" });
});

test("DR28 an exact count needs no reason; a session not declared has no count form; a refusal says why", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("cashier"),
    cash: pages,
    cashStep: apiError(409, "STATE_CONFLICT"),
  });
  await page.goto(`/fr/caisses?caisse=${CASH_OPEN}`);
  await expect(page.locator("main aside h2")).toBeVisible();
  await expect(page.locator("main aside form")).toHaveCount(0);
  await page.goto(`/fr/caisses?caisse=${CASH_DECLARED}`);
  const panel = page.locator("main aside");
  await panel.getByRole("textbox", { name: "Montant compté (TND)", exact: true }).fill("65,000");
  await panel.getByRole("button", { name: "Enregistrer le comptage" }).click();
  await expect(panel.getByRole("alert")).toContainText("Actualisez la liste");
  expect(api.calls.find((c) => c.method === "POST")!.body).toEqual({ counted_millimes: 65000 });
});

test("DR28 management and the accountant have no count form", async ({ page }) => {
  for (const role of ["management", "accountant"] as const) {
    await fakeApi(page, { me: me(role), cash: pages });
    await page.goto(`/fr/caisses?caisse=${CASH_DECLARED}`);
    await expect(page.locator("main aside h2")).toBeVisible();
    await expect(page.locator("main aside form")).toHaveCount(0);
    await page.unroute("**/v1/**");
  }
});

test("T27 a closed session is read only for everyone", async ({ page }) => {
  await fakeApi(page, { me: me("management"), cash: pages });
  await page.goto(`/fr/caisses?caisse=${CASH_CLOSED}`);
  await expect(page.locator("main aside h2")).toBeVisible();
  await expect(page.locator("main aside form")).toHaveCount(0);
});

test("T27 R702 a busy refusal (409) shows the busy message and the retry sends the same Idempotency-Key", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    me: me("accountant", { user_id: "acc-other-accountant" }),
    cash: pages,
    cashStep: (_step, _call) =>
      api.calls.filter((c) => c.method === "POST").length <= 1
        ? {
            status: 409,
            body: {
              error: {
                code: "STATE_CONFLICT",
                message: "x",
                fields: [{ name: "request", reason: "busy" }],
              },
            },
          }
        : { status: 200, body: { ...ITEMS[2], status: "closed" } },
  });
  await page.goto(`/fr/caisses?caisse=${CASH_GAP}`);
  const panel = page.locator("main aside");
  await panel
    .getByRole("textbox", { name: "Motif (obligatoire)", exact: true })
    .fill("Erreur de caisse");
  await panel.getByRole("button", { name: "Valider et clôturer" }).click();
  await expect(panel.getByRole("alert")).toContainText("Le service est occupé");
  await panel.getByRole("button", { name: "Valider et clôturer" }).click();
  await expect.poll(() => api.calls.filter((c) => c.method === "POST").length).toBe(2);
  const sent = api.calls.filter((c) => c.method === "POST");
  expect(sent[0]!.headers["idempotency-key"]).toBeDefined();
  expect(sent[1]!.headers["idempotency-key"]).toBe(sent[0]!.headers["idempotency-key"]);
});

// GH-466 RA16 (R702, R704, DR29, T27): a gap the driver never answers is settled after the delay.
const SILENT = "9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d50";
const BEFORE = new Date("2026-12-11T10:00:00Z");
const AFTER = new Date("2026-12-13T10:00:00Z");
const silent = cashSession({
  id: SILENT,
  driver: { id: "7c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e50", name: "Fares B." },
  status: "counted",
  declared_millimes: 65000,
  declared_at: "2026-12-10T15:00:00Z",
  counted_millimes: 60000,
  counted_at: "2026-12-10T16:00:00Z",
  counted_by: COUNTER,
  count_reason: "Billet manquant",
  gap_millimes: -5000,
  driver_answer_due_at: "2026-12-12T16:00:00Z",
});
const settled = {
  ...silent,
  status: "closed" as const,
  driver_answer_due_at: null,
  settled_without_driver: true,
  resolution: {
    decision: "justified" as const,
    reason: "Livreur injoignable",
    by: { id: "acc-other", name: "Sonia A." },
    at: "2026-12-13T10:00:00Z",
  },
};
const listOf = (session: unknown) => ({
  status: 200,
  body: { items: [session, ...ITEMS], next_cursor: null },
});
const other = () => me("accountant", { user_id: "acc-other" });
const panelOf = (page: Page) => page.locator("main aside");
const NOTE = "Note (obligatoire, gardée dans le journal d'audit)";
const posts = (api: Awaited<ReturnType<typeof fakeApi>>) =>
  api.calls.filter((c) => c.method === "POST");

for (const role of ["accountant", "management", "operations", "cashier"] as const) {
  test(`R702 DR29 T27 before the delay the ${role} reads the due time and has no form`, async ({
    page,
  }) => {
    await page.clock.setFixedTime(BEFORE);
    await fakeApi(page, { me: me(role, { user_id: "acc-other" }), cash: listOf(silent) });
    await page.goto(`/fr/caisses?caisse=${SILENT}`);
    const panel = panelOf(page);
    await expect(panel).toContainText("Le livreur peut répondre jusqu'au 12 décembre 2026");
    await expect(panel).toContainText("17 h 00");
    await expect(panel.locator("form")).toHaveCount(0);
    await expect(page.getByRole("row", { name: /Fares B\./ })).toContainText(
      "Comptée, en attente du livreur",
    );
  });
}

test("R702 R704 DR29 T27 after the delay the accountant settles with a note kept in the audit log", async ({
  page,
}) => {
  await page.clock.setFixedTime(AFTER);
  let done = false;
  const api = await fakeApi(page, {
    me: other(),
    cash: () => listOf(done ? settled : silent),
    cashStep: () => {
      done = true;
      return { status: 200, body: settled };
    },
  });
  await page.goto(`/fr/caisses?caisse=${SILENT}`);
  const row = page.getByRole("row", { name: /Fares B\./ });
  await expect(row).toContainText("Sans réponse");
  await expect(row).not.toContainText("en attente du livreur");
  const panel = panelOf(page);
  await expect(panel).toContainText("Sans réponse du livreur depuis le comptage du 10 décembre");
  await expect(panel.getByRole("heading", { name: "Régler sans le livreur" })).toBeVisible();
  await checkPage(page, LOCALES[0]!);
  await panel.getByRole("button", { name: "Valider et clôturer" }).click();
  await expect(panel).toContainText("Écrivez la note avant de valider.");
  expect(posts(api)).toEqual([]);
  await panel.getByRole("textbox", { name: NOTE }).fill("Livreur injoignable");
  await panel.getByRole("button", { name: "Valider et clôturer" }).click();
  await expect(panel).toContainText("Décidé sans la réponse du livreur");
  await expect(panel.locator("form")).toHaveCount(0);
  expect(posts(api)[0]!.body).toEqual({
    decision: "justified",
    reason: "Livreur injoignable",
    without_driver_answer: true,
  });
});

for (const [role, over] of [
  ["accountant", {}], // acc-accountant counted it (R705)
  ["operations", { user_id: "acc-other" }],
  ["logistics", { user_id: "acc-other" }],
  ["cashier", { user_id: "acc-other" }],
] as const) {
  test(`R704 R705 DR29 after the delay the ${role} who may not decide has no form`, async ({
    page,
  }) => {
    await page.clock.setFixedTime(AFTER);
    await fakeApi(page, { me: me(role, over), cash: listOf(silent) });
    await page.goto(`/fr/caisses?caisse=${SILENT}`);
    await expect(panelOf(page)).toContainText("Sans réponse du livreur");
    await expect(panelOf(page).locator("form")).toHaveCount(0);
  });
}

for (const query of ["", "status=counted&"]) {
  test(`R702 R704 DR29 T27 the driver answered meanwhile: the message stays and the answer shows (${query || "no filter"})`, async ({
    page,
  }) => {
    await page.clock.setFixedTime(AFTER);
    let answered = false;
    const late = {
      ...silent,
      status: "gapPending",
      driver_answer_due_at: null,
      driver_confirmed_at: "2026-12-13T09:59:00Z",
      driver_agreed: true,
    };
    const api = await fakeApi(page, {
      me: other(),
      cash: () => listOf(answered ? late : silent),
      cashStep: () => {
        answered = true;
        return {
          status: 409,
          body: {
            error: {
              code: "STATE_CONFLICT",
              message: "x",
              fields: [{ name: "id", reason: "driverAnswered" }],
            },
          },
        };
      },
    });
    await page.goto(`/fr/caisses?${query}caisse=${SILENT}`);
    const panel = panelOf(page);
    await panel.getByRole("textbox", { name: NOTE }).fill("Livreur injoignable");
    await panel.getByRole("button", { name: "Valider et clôturer" }).click();
    await expect(panel).toContainText("Le livreur a répondu entre-temps.");
    await expect(panel).toContainText("Réponse du livreur");
    await expect(panel).toContainText("D'accord avec le comptage");
    // The next decision is an ordinary one: its own reason, no flag.
    await panel.getByRole("textbox", { name: "Motif (obligatoire)" }).fill("Livreur injoignable");
    await panel.getByRole("button", { name: "Valider et clôturer" }).click();
    await expect.poll(() => posts(api).length).toBe(2);
    expect(posts(api)[1]!.body).toEqual({ decision: "justified", reason: "Livreur injoignable" });
  });
}

test("WA5 R702 a 0 declared for an unreachable driver says who declared it", async ({ page }) => {
  await fakeApi(page, {
    me: me("cashier"),
    cash: listOf({
      ...ITEMS[1]!,
      declared_millimes: 0,
      declared_by: { id: "acc-logistics", name: "Sonia A." },
    }),
  });
  await page.goto(`/fr/caisses?caisse=${CASH_DECLARED}`);
  const panel = panelOf(page);
  await expect(panel).toContainText("Déclaré par Sonia A., livreur injoignable");
  await expect(panel).not.toContainText("Déclaré par le livreur");
});

const unconfirmed = {
  ...settled,
  counted_millimes: 65000,
  gap_millimes: 0,
  resolution: null,
  count_reason: null,
};

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`WA8 A22 a count never confirmed in ${locale.code} at ${viewport.width}px: its mark, no scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await fakeApi(page, { me: other(), cash: listOf(unconfirmed) });
      await page.goto(`/${locale.code}/caisses?caisse=${SILENT}`);
      const words = messages[locale.code].backoffice.cash.panel;
      await expect(panelOf(page)).toContainText(words.unconfirmed);
      await expect(panelOf(page)).not.toContainText(words.settledWithoutDriver);
      await checkPage(page, locale);
    });
  }
}

test("R702 T27 a late answer is shown beside the decision taken without the driver", async ({
  page,
}) => {
  await fakeApi(page, {
    me: other(),
    cash: listOf({
      ...settled,
      driver_confirmed_at: "2026-12-14T08:00:00Z",
      driver_agreed: false,
      driver_reason: "J'ai tout remis",
    }),
  });
  await page.goto(`/fr/caisses?caisse=${SILENT}`);
  const panel = panelOf(page);
  await expect(panel).toContainText("Décidé sans la réponse du livreur");
  await expect(panel).toContainText("Réponse tardive du livreur");
  await expect(panel).toContainText("14 décembre 2026");
  await expect(panel).toContainText("Pas d'accord avec le comptage");
  await expect(panel).toContainText("J'ai tout remis");
});

for (const [locale, title] of [
  [LOCALES[1], "التسوية دون السائق"],
  [LOCALES[2], "Settle without the driver"],
] as const) {
  for (const viewport of VIEWPORTS) {
    test(`R702 R704 DR29 T27 the overdue gap in ${locale.code} at ${viewport.width}px: axe, no horizontal scroll`, async ({
      page,
    }) => {
      await page.clock.setFixedTime(AFTER);
      await page.setViewportSize(viewport);
      await fakeApi(page, { me: other(), cash: listOf(silent) });
      await page.goto(`/${locale.code}/caisses?caisse=${SILENT}`);
      await expect(panelOf(page)).toContainText(title);
      await checkPage(page, locale);
    });
  }
}

// ZB5 FIN-06 DR27 DR29: the CSV of the cash sessions.
const ZB5 = "ZB5 FIN-06 DR27";
const escalatedPage = cashSession({
  id: "9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d60",
  driver: { id: "7c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e60", name: "=Maya Z." },
  status: "closed",
  opened_at: "2026-12-09T23:30:00Z",
  declared_millimes: 65000,
  counted_millimes: 60000,
  counted_at: "2026-12-10T16:00:00Z",
  counted_by: COUNTER,
  count_reason: "- billet manquant",
  gap_millimes: -5000,
  driver_agreed: true,
  driver_reason: "@voir avec moi",
  escalation: {
    decision: "unjustified",
    reason: "+ sans preuve",
    by: { id: "acc-accountant", name: "Nadia B." },
    at: "2026-12-11T09:00:00Z",
  },
  resolution: {
    decision: "justified",
    reason: "Reçu retrouvé",
    by: { id: "acc-management", name: "Sonia A." },
    at: "2026-12-12T09:00:00Z",
  },
  receipts,
});
/** Two pages for the export (limit 100); the screen reads its own page. */
const exportPages = (query: URLSearchParams) => {
  if (query.get("limit") !== "100")
    return { status: 200, body: { items: [ITEMS[0], ITEMS[2], escalatedPage], next_cursor: null } };
  return query.get("cursor") === null
    ? { status: 200, body: { items: [ITEMS[0], ITEMS[2]], next_cursor: "p2" } }
    : { status: 200, body: { items: [escalatedPage], next_cursor: null } };
};
const exportButton = (page: Page) => page.getByRole("button", { name: "Exporter" });
const csvOf = async (page: Page, button = "Exporter") => {
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: button }).click();
  const file = await download;
  return {
    name: file.suggestedFilename(),
    text: await readFile((await file.path())!, "utf8"),
  };
};
type CashFake = NonNullable<NonNullable<Parameters<typeof fakeApi>[1]>["cash"]>;
const openExport = async (page: Page, cash: CashFake = exportPages) => {
  await onToday(page);
  const api = await fakeApi(page, { me: me("accountant"), cash });
  await page.goto("/fr/caisses");
  await expect(exportButton(page)).toHaveAttribute("aria-disabled", "false");
  return api;
};
const spaces = (text: string) => text.replace(/\s+/g, " ").trim();

test(`${ZB5} the accountant downloads every page of the address filters, with what the screen says`, async ({
  page,
}) => {
  await onToday(page);
  const api = await fakeApi(page, { me: me("accountant"), cash: exportPages });
  await page.goto(
    `/fr/caisses?status=open&status=gapPending&late=true&cursor=cur-1&caisse=${CASH_GAP}`,
  );
  await expect(exportButton(page)).toHaveAttribute("aria-disabled", "false");
  const { name, text } = await csvOf(page);
  expect(name).toBe("apex-delivery-caisses-2026-12-23.csv");
  expect(text.startsWith("\uFEFF")).toBe(true);
  const asked = api.calls
    .filter((c) => c.path === "/v1/cash-sessions" && c.search.includes("limit=100"))
    .map((c) => decodeURIComponent(c.search));
  expect(asked).toEqual([
    "?status=open&status=gapPending&late=true&limit=100",
    "?status=open&status=gapPending&late=true&limit=100&cursor=p2",
  ]);
  const [header, ...rows] = parseCsv(text);
  expect(header!.join(",")).toBe(
    "Livreur,Ouverte le,Statut,Frais de port (millimes),Frais de port,COD (millimes),COD,Attendu (millimes),Attendu,Déclaré par le livreur (millimes),Déclaré par le livreur,Compté (millimes),Compté,Écart (millimes),Écart,Compté le,Compté par,Motif du comptage,Réponse du livreur,Motif du livreur,Décision,Décidé par,Décidé le,Motif de la décision,Reçu du livreur,Reçu du caissier",
  );
  const money = ["16500", "16,500 TND", "48500", "48,500 TND", "65000", "65,000 TND"];
  expect(rows.map((row) => row.map(spaces))).toEqual([
    [
      "Karim T.",
      "2026-12-10 08:00",
      "Remise en retard, COD bloqué",
      ...money,
      ...Array(17).fill(""),
    ],
    [
      ...["Walid M.", "2026-12-10 08:00", "Écart à justifier", ...money],
      ...["65000", "65,000 TND", "60000", "60,000 TND", "-5000", "\u22125,000 TND"],
      ...["2026-12-10 17:00", "Nadia B.", "Billet manquant", "Pas d'accord avec le comptage"],
      ...["Je conteste", "", "", "", "", "", ""],
    ],
    [
      ...["'=Maya Z.", "2026-12-10 00:30", "Clôturée", ...money],
      ...["65000", "65,000 TND", "60000", "60,000 TND", "-5000", "\u22125,000 TND"],
      ...["2026-12-10 17:00", "Nadia B.", "'- billet manquant", "D'accord avec le comptage"],
      ...["'@voir avec moi", "Transmis à la direction / Écart justifié", "Nadia B. / Sonia A."],
      "2026-12-11 10:00 / 2026-12-12 10:00",
      ...["'+ sans preuve / Reçu retrouvé", "RC-2026-0001", "RC-2026-0002"],
    ],
  ]);
  // The same status and amounts as the screen.
  for (const [driver, , status, , , , , , expected, , , , counted, , gap] of rows.slice(0, 2)) {
    const shown = spaces(await page.getByRole("row", { name: new RegExp(driver!) }).innerText());
    for (const value of [status, expected, counted, gap])
      if (value) expect(shown).toContain(spaces(value).replace("\u2212", "-"));
  }
});

test(`${ZB5} the Arabic file has Arabic headers and a BOM`, async ({ page }) => {
  await onToday(page);
  await fakeApi(page, { me: me("accountant"), cash: exportPages });
  await page.goto("/ar/caisses");
  const { text } = await csvOf(page, "تصدير");
  expect(text.startsWith("\uFEFF")).toBe(true);
  const [header, first] = parseCsv(text);
  expect(header!.slice(0, 4)).toEqual(["السائق", "تاريخ الفتح", "الحالة", "رسوم الشحن (مليم)"]);
  expect(first![2]).toBe("تسليم متأخر، التحصيل عند الاستلام موقوف");
});

test(`${ZB5} a failed page downloads nothing and says so`, async ({ page }) => {
  await openExport(page, (query) =>
    query.get("cursor") === "p2" ? { status: 500, body: {} as never } : exportPages(query),
  );
  let downloads = 0;
  page.on("download", () => downloads++);
  await exportButton(page).click();
  await expect(page.getByText("L'export a échoué. Aucun fichier n'a été créé.")).toBeVisible();
  expect(downloads).toBe(0);
});

test(`${ZB5} a filter changed during the export: no file of the old filters`, async ({ page }) => {
  await openExport(page, (query) =>
    query.get("status") === "closed"
      ? { status: 200, body: { items: [ITEMS[4]], next_cursor: null } }
      : exportPages(query),
  );
  let downloads = 0;
  page.on("download", () => downloads++);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/v1/cash-sessions?*limit=100*", async (route) => {
    await held;
    await route.fallback();
  });
  await exportButton(page).click();
  await expect(page.getByRole("button", { name: "Export en cours…" })).toBeVisible();
  await page.getByRole("button", { name: "Clôturée", exact: true }).click();
  await expect(page).toHaveURL(/status=closed/);
  await expect(exportButton(page)).toHaveAttribute("aria-disabled", "false");
  const lastPage = page.waitForResponse((r) => r.url().includes("cursor=p2"));
  release();
  await (await lastPage).finished();
  // A new export works, and its file is the only one.
  const { text } = await csvOf(page);
  expect(
    parseCsv(text)
      .slice(1)
      .map((row) => row[0]),
  ).toEqual(["Yosr L."]);
  expect(downloads).toBe(1);
});

test(`${ZB5} an export stopped at the cap says it is cut`, async ({ page }) => {
  await openExport(page, (query) => ({
    status: 200,
    body: { items: [ITEMS[0]], next_cursor: query.get("limit") === "100" ? "again" : null },
  }));
  const { text } = await csvOf(page);
  expect(parseCsv(text)).toHaveLength(1 + 50);
  await expect(page.getByText("Export limité aux 5000 premières caisses.")).toBeVisible();
});

test(`${ZB5} a 401 during the export sends the person to sign-in, with no file`, async ({
  page,
}) => {
  const api = await openExport(page);
  let downloads = 0;
  page.on("download", () => downloads++);
  await page.route("**/v1/cash-sessions?*limit=100*", (route) => {
    api.me = null; // the session ended: GET /v1/me says 401 from now on
    return route.fulfill({ status: 401, contentType: "application/json", body: "{}" });
  });
  await exportButton(page).click();
  await expect(page).toHaveURL(/\/fr\/connexion/);
  expect(downloads).toBe(0);
});

test(`${ZB5} the button is off on an empty list`, async ({ page }) => {
  await fakeApi(page, {
    me: me("accountant"),
    cash: { status: 200, body: { items: [], next_cursor: null } },
  });
  await page.goto("/fr/caisses?status=closed");
  await expect(page.getByText("Aucune caisse ne correspond à ces filtres.")).toBeVisible();
  await expect(exportButton(page)).toHaveAttribute("aria-disabled", "true");
});

test(`${ZB5} DR29 management has the button`, async ({ page }) => {
  await fakeApi(page, { me: me("management"), cash: pages });
  await page.goto("/fr/caisses");
  await expect(exportButton(page)).toHaveAttribute("aria-disabled", "false");
});

for (const role of ["operations", "logistics", "cashier"] as const) {
  test(`${ZB5} DR29 the ${role} reads the list without the button`, async ({ page }) => {
    await fakeApi(page, { me: me(role), cash: pages });
    await page.goto("/fr/caisses");
    await expect(page.getByRole("button", { name: "Ouvrir la caisse de Walid M." })).toBeVisible();
    await expect(exportButton(page)).toHaveCount(0);
  });
}
