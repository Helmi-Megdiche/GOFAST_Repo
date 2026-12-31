import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { parseCsv } from "./csv";
import { downloadsOf, hold } from "./held";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me, type Call } from "./helpers";

// ADM7 (A32), DR35 T49 R805, against a fake /v1. Fake names only.

const entry = (n: number, over: Record<string, unknown> = {}) => ({
  id: `e0000000-0000-4000-8000-00000000000${n}`,
  at: "2026-11-02T13:02:00Z",
  actor_id: "d0000000-0000-4000-8000-000000000001",
  actor_name: "Sana G.",
  actor_role: "accountant",
  action: "paymentCanceled",
  entity: "payment",
  entity_id: "f0000000-0000-4000-8000-000000000001",
  details: { reference: "CH-004512", reason: "chèque impayé" },
  request_id: "tr-1",
  intact: true,
  ...over,
});
const ENTRIES = [
  entry(1),
  entry(2, {
    action: "staffUser.updated",
    entity: "account",
    actor_name: null,
    details: {
      before: { name: "Omar L.", role: "agent", active: true },
      after: { name: "Omar L.", role: "customer_service", active: true },
    },
    intact: false,
  }),
  entry(3, {
    actor_id: null,
    actor_name: null,
    actor_role: null,
    action: "something.new",
    entity: "mystery",
    entity_id: null,
    details: {},
  }),
  entry(4, {
    action: "settingChangeApproved",
    entity: "setting",
    details: { setting: "cash_ceiling_millimes", before: 400000, after: 500000 },
  }),
];
const intact = {
  status: "intact",
  events: 4,
  sealed: 4,
  waiting: 0,
  altered: 0,
  missing: 0,
  broken_links: 0,
  first_problem: null,
  head: null,
  checked_at: "2026-12-22T09:00:00Z",
};

type Options = { integrity?: unknown; entries?: unknown[]; choices?: number; pageFails?: boolean };
async function open(page: Page, role: string, path = "/fr/journal", options: Options = {}) {
  const handler = ({ path: p, search }: Call) => {
    if (p === "/v1/audit-events/integrity")
      return { status: 200, body: options.integrity ?? intact };
    if (p === "/v1/audit-events/filters")
      return options.choices
        ? { status: options.choices }
        : {
            status: 200,
            body: {
              actors: [{ id: "d0000000-0000-4000-8000-000000000001", name: "Sana G." }],
              actions: ["paymentCanceled", "staffUser.updated"],
              entities: ["payment"],
            },
          };
    if (p !== "/v1/audit-events") return undefined;
    const paged = new URLSearchParams(search).get("limit") === "100";
    if (paged && options.pageFails && search.includes("cursor")) return { status: 500 };
    const more = paged && options.pageFails && !search.includes("cursor");
    return {
      status: 200,
      body: { items: options.entries ?? ENTRIES, next_cursor: more ? "next" : null },
    };
  };
  const api = await fakeApi(page, { me: me(role), handlers: [handler] });
  await page.goto(path);
  return api;
}
const rows = (page: Page) => page.locator("main tr[data-entry]");
const auditCalls = (api: { calls: Call[] }) =>
  api.calls.filter((c) => c.path.startsWith("/v1/audit-events"));

for (const role of ["management", "admin"])
  test(`DR35: the ${role} reads the log`, async ({ page }) => {
    const api = await open(page, role);
    await expect(page.locator("main h1")).toHaveText("Journal d'audit");
    await expect(rows(page)).toHaveCount(4);
    await expect(rows(page).nth(0)).toContainText("Annulation de règlement");
    await expect(rows(page).nth(0)).toContainText("CH-004512");
    await expect(rows(page).nth(0)).toContainText("Pas de valeur enregistrée");
    await expect(rows(page).nth(1)).toContainText("Compte supprimé");
    await expect(rows(page).nth(1)).toContainText("Rôle : Agent de commandes");
    await expect(rows(page).nth(1)).toContainText("Rôle : Service client");
    await expect(rows(page).nth(1)).not.toContainText("Actif");
    await expect(rows(page).nth(2)).toContainText("Système");
    await expect(rows(page).nth(2)).toContainText("something.new");
    await expect(rows(page).nth(3)).toContainText("400,000");
    await expect(rows(page).nth(3)).toContainText("500,000");
    const list = auditCalls(api).find((c) => c.path === "/v1/audit-events")!;
    const query = new URLSearchParams(list.search);
    expect(Date.parse(query.get("to")!) - Date.parse(query.get("from")!)).toBe(6 * 86_400_000);
  });

for (const role of [
  "operations",
  "agent",
  "logistics",
  "customer_service",
  "accountant",
  "cashier",
])
  test(`DR35: the ${role} gets "Accès refusé" and nothing is called`, async ({ page }) => {
    const api = await open(page, role);
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    expect(auditCalls(api)).toEqual([]);
  });

test("T49 R805: an intact log says so, and the check can be run again", async ({ page }) => {
  const api = await open(page, "admin");
  await expect(page.getByText("Journal intact.")).toBeVisible();
  await expect(page.getByText("4 entrées vérifiées")).toBeVisible();
  const checks = () => api.calls.filter((c) => c.path.endsWith("/integrity")).length;
  const before = checks();
  await page.getByRole("button", { name: "Vérifier à nouveau" }).click();
  await expect.poll(checks).toBe(before + 1);
});

test("T49 R805: a broken log is a danger alert, and the altered row is marked", async ({
  page,
}) => {
  await open(page, "management", "/fr/journal", {
    integrity: {
      ...intact,
      status: "broken",
      altered: 1,
      first_problem: { kind: "altered", event_id: ENTRIES[1]!.id, link: 2 },
    },
  });
  const card = page.getByRole("region", { name: "Intégrité du journal" });
  await expect(card.getByRole("alert")).toContainText("Entrées modifiées : 1");
  await expect(card.getByRole("alert")).toContainText("maillon 2");
  await expect(card.getByRole("alert")).toContainText(ENTRIES[1]!.id);
  await expect(rows(page).nth(1)).toContainText("Altérée");
  await expect(rows(page).nth(0)).not.toContainText("Altérée");
});

test("DR35: the filters are in the address; a bad period calls nothing", async ({ page }) => {
  const api = await open(page, "admin");
  await expect(rows(page)).toHaveCount(4);
  await page.getByRole("combobox", { name: "Type" }).selectOption("paymentCanceled");
  await expect(page).toHaveURL(/type=paymentCanceled/);
  await expect
    .poll(() => api.calls.some((c) => c.search.includes("action=paymentCanceled")))
    .toBe(true);
  const chip = page.getByRole("button", { name: "7 jours" });
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  const lists = () => api.calls.filter((c) => c.path === "/v1/audit-events").length;
  const before = lists();
  await page.getByLabel("Du", { exact: true }).fill("2020-01-01");
  await expect(page.getByText("La période dépasse 366 jours.")).toBeVisible();
  await expect(chip).toHaveAttribute("aria-pressed", "false");
  await expect(rows(page)).toHaveCount(0);
  expect(lists()).toBe(before);
  await chip.click();
  await expect(rows(page)).toHaveCount(4);
});

test("DR35: a date can be typed key by key", async ({ page }) => {
  const api = await open(page, "admin");
  await expect(rows(page)).toHaveCount(4);
  const from = page.getByLabel("Du", { exact: true });
  await from.focus();
  await page.keyboard.type("11152026", { delay: 120 });
  await expect(from).toHaveValue("2026-11-15");
  await expect(page).toHaveURL(/du=2026-11-15/);
  await expect(rows(page)).toHaveCount(4);
  expect(api.calls.every((c) => !/from=(0|&|$)/.test(c.search))).toBe(true);
});

test("DR35: going back after typing a date is not undone when the field is left", async ({
  page,
}) => {
  await open(page, "admin");
  await expect(rows(page)).toHaveCount(4);
  const from = page.getByLabel("Du", { exact: true });
  const before = await from.inputValue();
  // Typing replaces the address, so Back needs a step before it.
  await page.getByRole("combobox", { name: "Type" }).selectOption("paymentCanceled");
  await expect(page).toHaveURL(/type=paymentCanceled/);
  await from.fill("2026-11-15");
  await expect(page).toHaveURL(/du=2026-11-15/);
  await page.goBack();
  await expect(page).not.toHaveURL(/du=2026-11-15/);
  await expect(from).toBeFocused();
  await from.blur();
  await expect(from).toHaveValue(before);
  await expect(page).not.toHaveURL(/du=2026-11-15/);
});

test("R901: settings, claims and older actions show words and amounts, not codes", async ({
  page,
}) => {
  await open(page, "admin", "/fr/journal", {
    entries: [
      entry(1, {
        action: "settingChangeApproved",
        entity: "setting",
        details: { setting: "cash_ceiling_b2c_millimes", before: 400000, after: 500000 },
      }),
      entry(2, {
        action: "claim.updated",
        entity: "ticket",
        entity_id: "T-2041",
        details: {
          before: { state: "resolved", closed_at: "2026-12-20T09:00:00+00:00" },
          after: { state: "open" },
        },
      }),
      entry(3, {
        action: "order.edit",
        entity: "order",
        details: { previous_total_millimes: 8000, total_millimes: 9500 },
      }),
      entry(4, {
        action: "surchargeSwitched",
        entity: "surcharge",
        entity_id: "rain",
        details: { code: "rain", before: false, after: true },
      }),
      entry(5, {
        action: "claim.updated",
        entity: "ticket",
        entity_id: "T-2042",
        details: {
          before: { category: "billing", found_on: null, found_time: null },
          after: { category: "damage", found_on: "2026-12-21", found_time: "09:30" },
        },
      }),
    ],
  });
  await expect(rows(page).nth(4)).toContainText("Date de la constatation : 21 décembre 2026");
  await expect(rows(page).nth(4)).toContainText("Heure de la constatation : 09:30");
  await expect(rows(page).nth(4)).not.toContainText("found_");
  await expect(rows(page).nth(0)).toContainText("Plafond de caisse particuliers");
  await expect(rows(page).nth(1)).toContainText("État : Résolue");
  await expect(rows(page).nth(1)).toContainText("20 décembre 2026 à 10 h 00");
  await expect(rows(page).nth(2)).toContainText(/Total : 8,000\sTND/);
  await expect(rows(page).nth(2)).toContainText(/Total : 9,500\sTND/);
  await expect(rows(page).nth(3)).toContainText("Majoration activée ou désactivée");
  await expect(rows(page).nth(3)).toContainText("Pluie");
});

test("FIN-01: a billing address changed by the merchant reads in words", async ({ page }) => {
  await open(page, "admin", "/fr/journal", {
    entries: [
      entry(1, {
        actor_name: "Rim A.",
        actor_role: "merchant",
        action: "customer.updated",
        entity: "company",
        details: { fields: ["billing_address", "tax_number"] },
      }),
    ],
  });
  await expect(rows(page).first()).toContainText("Commerçant");
  await expect(rows(page).first()).toContainText("Client modifié");
  await expect(rows(page).first()).toContainText("Société");
  await rows(page).first().getByRole("button").click();
  await expect(page.getByRole("dialog")).toContainText("Adresse de facturation, Matricule fiscal");
});

test("DR35: a chosen user outside the choices stays; a failed choices read keeps the list", async ({
  page,
}) => {
  await open(page, "admin", "/fr/journal?utilisateur=abcdef12-0000", { choices: 500 });
  await expect(rows(page)).toHaveCount(4);
  await expect(page.getByText("Les choix des filtres n'ont pas pu être chargés.")).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Utilisateur" })).toHaveValue("abcdef12-0000");
});

test("DR35: the details show the full ids and every key", async ({ page }) => {
  await open(page, "admin");
  await rows(page)
    .nth(0)
    .getByRole("button", { name: /^Détails/ })
    .click();
  const dialog = page.getByRole("dialog", { name: "Détail de l'entrée" });
  await expect(dialog).toContainText(ENTRIES[0]!.id);
  await expect(dialog).toContainText(ENTRIES[0]!.entity_id as string);
  await expect(dialog).toContainText("tr-1");
  await expect(dialog).toContainText("chèque impayé");
});

test("DR35: the export writes a CSV of the period, in the language of the screen", async ({
  page,
}) => {
  await open(page, "admin", "/fr/journal?du=2026-11-01&au=2026-11-05");
  await expect(rows(page)).toHaveCount(4);
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Exporter" }).click(),
  ]);
  expect(file.suggestedFilename()).toBe("apex-delivery-journal-2026-11-01-2026-11-05.csv");
  const csv = readFileSync(await file.path(), "utf8");
  expect(csv.startsWith("\uFEFFDate;Utilisateur;Rôle")).toBe(true);
  expect(csv).toContain("Annulation de règlement;paymentCanceled");
});

test("DR35: a failed page gives an error and no file", async ({ page }) => {
  await open(page, "admin", "/fr/journal", { pageFails: true });
  await expect(rows(page)).toHaveCount(4);
  let downloads = 0;
  page.on("download", () => downloads++);
  await page.getByRole("button", { name: "Exporter" }).click();
  await expect(page.getByText("L'export a échoué.")).toBeVisible();
  expect(downloads).toBe(0);
});

// An export must never save the file of filters the person has left.

const exportButton = (page: Page) => page.getByRole("button", { name: "Exporter" });
const exporting = (page: Page) => page.locator('main button[aria-busy="true"]');
const isExport = (url: URL) =>
  url.pathname === "/v1/audit-events" && url.searchParams.get("limit") === "100";
const chooseType = (page: Page) =>
  page.getByLabel("Type", { exact: true }).selectOption("paymentCanceled");

/** The export of every type is two pages; the one of the chosen type holds one other entry, so a file says which filter made it. */
async function openExport(page: Page) {
  await open(page, "admin");
  await page.route(isExport, (route) => {
    const query = new URL(route.request().url()).searchParams;
    const typed = query.has("action");
    const last = typed || query.has("cursor");
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items: [entry(typed ? 9 : 1, { request_id: typed ? "tr-typed" : "tr-all" })],
        next_cursor: last ? null : "next",
      }),
    });
  });
  await expect(rows(page)).toHaveCount(4);
}

/** The request ids of the file that the button gives now. */
async function exported(page: Page) {
  const download = page.waitForEvent("download");
  await exportButton(page).click();
  const text = readFileSync(await (await download).path(), "utf8");
  return parseCsv(text)
    .slice(1)
    .map((row) => row[11])
    .filter(Boolean);
}

/** Lets the held export go on and waits for its last page: a file made from it would come before the next one. */
async function finish(page: Page, release: () => void, lastPage: string) {
  const last = page.waitForResponse(
    (r) => isExport(new URL(r.url())) && r.url().includes(lastPage),
  );
  release();
  await (await last).finished();
}

test("DR35: a filter changed during the export: no file of the old filters", async ({ page }) => {
  await openExport(page);
  const downloads = downloadsOf(page);
  const release = await hold(page, isExport);
  await exportButton(page).click();
  await expect(exporting(page)).toHaveCount(1);
  await chooseType(page);
  await expect(page).toHaveURL(/type=paymentCanceled/);
  await expect(exportButton(page)).toHaveAttribute("aria-disabled", "false");
  await finish(page, release, "cursor=next");
  expect(await exported(page)).toEqual(["tr-typed"]);
  expect(downloads).toHaveLength(1);
});

test("DR35: Back to the earlier filters during the export: no file", async ({ page }) => {
  await openExport(page);
  await chooseType(page);
  await expect(page).toHaveURL(/type=paymentCanceled/);
  const downloads = downloadsOf(page);
  const release = await hold(page, isExport);
  await exportButton(page).click();
  await expect(exporting(page)).toHaveCount(1);
  await page.goBack();
  await expect(page).not.toHaveURL(/type=/);
  await finish(page, release, "action=");
  expect(await exported(page)).toEqual(["tr-all", "tr-all"]);
  expect(downloads).toHaveLength(1);
});

test("DR35: leaving the log by the menu during the export: no file", async ({ page }) => {
  await openExport(page);
  const downloads = downloadsOf(page);
  const release = await hold(page, isExport);
  await exportButton(page).click();
  await expect(exporting(page)).toHaveCount(1);
  await page.getByRole("link", { name: "Commandes", exact: true }).click();
  await expect(page.locator("main h1")).toHaveText("Commandes");
  await finish(page, release, "cursor=next");
  await page.getByRole("link", { name: "Journal d'audit", exact: true }).click();
  await expect(rows(page)).toHaveCount(4);
  expect(await exported(page)).toEqual(["tr-all", "tr-all"]);
  expect(downloads).toHaveLength(1);
});

test("DR35: an export while the new filter's entries are still read holds the new filter's", async ({
  page,
}) => {
  await openExport(page);
  await hold(page, (url) => url.searchParams.has("action") && !isExport(url));
  await chooseType(page);
  await expect(page).toHaveURL(/type=paymentCanceled/);
  await expect(rows(page)).toHaveCount(0);
  expect(await exported(page)).toEqual(["tr-typed"]);
});

for (const locale of LOCALES)
  for (const viewport of VIEWPORTS)
    test(`DR35: A32 passes checkPage in ${locale.code} at ${viewport.width}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await open(page, "admin", `/${locale.code}/journal`);
      await expect(rows(page)).toHaveCount(4);
      await checkPage(page, locale);
    });

for (const [locale, details] of [
  [LOCALES[0], /^Détails/],
  [LOCALES[2], /^Details/],
] as const) {
  test(`DR35: the details dialog passes checkPage in ${locale.code} at 360`, async ({ page }) => {
    await page.setViewportSize(VIEWPORTS[1]);
    await open(page, "admin", `/${locale.code}/journal`);
    await rows(page).nth(1).getByRole("button", { name: details }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await checkPage(page, locale);
  });
}
