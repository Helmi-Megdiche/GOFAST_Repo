import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import {
  NOUR,
  OLD_PAYOUT,
  RIM,
  YASMINE,
  merchantApi,
  todayTunis,
  tuesday,
} from "./merchant-fixtures";
import { onToday } from "./today";

// MER9 FIN-08 R707 D10, T28, DR30 (A23 Reversements COD and the statement), against a stateful fake /v1 (merchant-fixtures.ts).

type Role = Parameters<typeof me>[0] & string;

async function signIn(page: Page, api: ReturnType<typeof merchantApi>, role: Role) {
  await onToday(page);
  return fakeApi(page, { me: me(role), handlers: [api.handler] });
}
const rows = (page: Page) => page.locator("main tr[data-payout]");
const open = (page: Page) => page.getByRole("button", { name: /^Préparer les virements/ });
const posts = (fake: Awaited<ReturnType<typeof fakeApi>>) =>
  fake.calls.filter((c) => c.method === "POST" && c.path === "/v1/cod-payouts");

test("T28 R707 FIN-08: the accountant prepares, the statement adds up with a deduction, then records the transfer", async ({
  page,
}) => {
  const api = merchantApi({ pageSize: 2 });
  const fake = await signIn(page, api, "accountant");
  await page.goto("/fr/reversements");
  await expect(rows(page)).toHaveCount(1);
  await expect(open(page)).toHaveText("Préparer les virements (3)");
  await open(page).click();
  const dialog = page.getByRole("dialog", { name: "Préparer les virements" });
  // Every company, all pages, with the total before deductions.
  await expect(dialog.getByRole("listitem")).toHaveCount(3);
  await expect(dialog).toContainText("2 638,501");
  await expect(dialog).toContainText("Un reversement préparé ne peut pas être annulé.");
  await dialog.getByRole("button", { name: "Préparer", exact: true }).click();
  await expect(dialog).toContainText("Préparés : 3");
  expect(posts(fake).map((c) => (c.body as { payout_on: string }).payout_on)).toEqual([
    tuesday(),
    tuesday(),
    tuesday(),
  ]);
  expect(new Set(posts(fake).map((c) => c.headers["idempotency-key"])).size).toBe(3);
  await dialog.getByRole("button", { name: "Fermer" }).click();
  await expect(open(page)).toBeDisabled();
  await page.getByRole("button", { name: "Afficher plus" }).click();
  await expect(rows(page)).toHaveCount(4);

  await page.getByRole("link", { name: "Relevé de Boutique Yasmine" }).click();
  await expect(page.locator("main h1")).toHaveText("Relevé de reversement");
  const figures = page.getByRole("region", { name: "Montants du reversement" });
  await expect(figures).toContainText("1 248,501");
  await expect(figures).toContainText("96,000");
  await expect(figures).toContainText("1 152,501");
  await expect(page.locator('[data-total="lines"]')).toContainText("1 248,501");
  await expect(page.locator('[data-total="deductions"]')).toContainText("96,000");
  await expect(page.getByRole("link", { name: "FAC-2026-0000007" })).toBeVisible();

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Télécharger (CSV)" }).click(),
  ]);
  expect(download.suggestedFilename()).toContain(`apex-delivery-releve-cod-${tuesday()}`);
  const csv = await readFile(await download.path(), "utf8");
  expect(csv).toContain("FG-7K4M-2QXP");
  expect(csv).toContain("FAC-2026-0000007;");
  expect(csv).toContain(";1152,501\r\n");
  expect(csv).toContain("Commerçant;Boutique Yasmine");

  const date = page.getByLabel("Date du virement");
  await expect(date).toHaveValue(todayTunis());
  await page.getByRole("button", { name: "Enregistrer le virement" }).click();
  await expect(page.getByText("Saisissez la référence.")).toBeVisible();
  await page.getByLabel("Référence du virement").fill("VIR-99001");
  await date.fill("2099-01-01");
  await page.getByRole("button", { name: "Enregistrer le virement" }).click();
  await expect(page.getByText("Choisissez une date, au plus tard aujourd'hui.")).toBeVisible();
  await date.fill(todayTunis());
  await page.getByRole("button", { name: "Enregistrer le virement" }).click();
  await expect(page.getByText("Virement enregistré.")).toBeVisible();
  await expect(page.getByText("Viré, VIR-99001")).toBeVisible();
  await expect(page.getByRole("button", { name: "Enregistrer le virement" })).toHaveCount(0);
});

test("R202 FIN-08: a lost answer is retried with the same key, a failure does not stop the others", async ({
  page,
}) => {
  const api = merchantApi();
  const fake = await signIn(page, api, "accountant");
  api.state.fault.set(YASMINE, "lost");
  api.state.fault.set(RIM, "down");
  await page.goto("/fr/reversements");
  await open(page).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Préparer", exact: true }).click();
  await expect(dialog).toContainText("Préparés : 1");
  await expect(dialog).toContainText("En échec : 2");
  await expect(dialog).toContainText("Le service ne répond pas.");
  await dialog.getByRole("button", { name: "Réessayer les échecs" }).click();
  await expect(dialog).toContainText("Préparés : 3");
  await expect(dialog).not.toContainText("En échec");
  const keys = (id: string) =>
    posts(fake)
      .filter((c) => (c.body as { company_id: string }).company_id === id)
      .map((c) => c.headers["idempotency-key"]);
  for (const id of [YASMINE, RIM]) {
    expect(keys(id)).toHaveLength(2);
    expect(keys(id)[1]).toBe(keys(id)[0]);
  }
  expect(keys(NOUR)).toHaveLength(1);
  expect(api.state.payouts).toHaveLength(4);
});

test("FIN-08: Escape pressed twice while it runs does not lose the result, and the button still works", async ({
  page,
}) => {
  const api = merchantApi();
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  await signIn(page, api, "accountant");
  api.state.fault.set(RIM, "down");
  await page.route("**/v1/cod-payouts", async (route) => {
    if (route.request().method() === "POST") await held;
    await route.fallback();
  });
  await page.goto("/fr/reversements");
  await open(page).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Préparer", exact: true }).click();
  await expect(dialog).toContainText("Préparation");
  for (let i = 0; i < 3; i += 1) await page.keyboard.press("Escape");
  await expect(dialog).toContainText("Préparation");
  release();
  await expect(dialog).toContainText("En échec : 1");
  await expect(dialog.getByRole("button", { name: "Réessayer les échecs" })).toBeVisible();
  await dialog.getByRole("button", { name: "Fermer" }).click();
  await expect(dialog).toBeHidden();
  await open(page).click();
  await expect(dialog.getByRole("listitem")).toHaveCount(1);
});

test("R707 FIN-08: two parcels of one order are told apart; a transfer recorded by someone else is read again", async ({
  page,
}) => {
  const api = merchantApi();
  const payout = api.state.payouts[0]!;
  Object.assign(payout, {
    status: "prepared",
    transferred_on: null,
    transfer_reference: null,
    parcel_count: 2,
    collected_millimes: 540_000,
    net_millimes: 540_000,
    lines: [payout.lines[0]!, { ...payout.lines[0]!, parcel_id: "ee-old-2", barcode: "B1" }],
  });
  await signIn(page, api, "accountant");
  await page.goto(`/fr/reversements/${payout.id}`);
  await expect(page.getByText("B0", { exact: true })).toBeVisible();
  await expect(page.getByText("B1", { exact: true })).toBeVisible();
  await page.getByLabel("Référence du virement").fill("VIR-2");
  Object.assign(payout, {
    status: "transferred",
    transferred_on: todayTunis(),
    transfer_reference: "VIR-1",
  });
  await page.getByRole("button", { name: "Enregistrer le virement" }).click();
  await expect(page.getByText("Ce reversement n'est plus à virer.")).toBeVisible();
  await expect(page.getByText("Viré, VIR-1")).toBeVisible();
  await expect(page.getByRole("button", { name: "Enregistrer le virement" })).toHaveCount(0);
});

test("FIN-08: prepared by someone else is skipped, not an error; a 401 stops the loop", async ({
  page,
}) => {
  const api = merchantApi();
  let status: 409 | 401 = 409;
  await onToday(page);
  const fake = await fakeApi(page, {
    me: me("accountant"),
    handlers: [
      (call) => {
        if (call.method !== "POST" || call.path !== "/v1/cod-payouts") return api.handler(call);
        // The session ends with the POST that answers 401, not before: the list may still be reloading when the dialog opens.
        if (status === 401) fake.me = null;
        return {
          status,
          body: { error: { code: "STATE_CONFLICT", fields: [{ reason: "alreadyPrepared" }] } },
        };
      },
    ],
  });
  await page.goto("/fr/reversements");
  await open(page).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Préparer", exact: true }).click();
  await expect(dialog).toContainText("Déjà préparés ou rien à reverser : 3");
  await expect(dialog.getByRole("button", { name: "Réessayer les échecs" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Fermer" }).click();
  status = 401;
  const before = posts(fake).length;
  await open(page).click();
  await page.getByRole("dialog").getByRole("button", { name: "Préparer", exact: true }).click();
  await expect(page).toHaveURL(/connexion/);
  expect(posts(fake)).toHaveLength(before + 1);
});

test("DR30: management, operations and admin read without preparing or transferring; others have no access", async ({
  browser,
}) => {
  for (const role of ["management", "operations", "admin", "agent", "cashier"] as const) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const api = merchantApi();
    api.state.payouts[0]!.status = "prepared";
    const fake = await signIn(page, api, role);
    const reads = !["agent", "cashier"].includes(role);
    await page.goto("/fr/reversements");
    await expect(page.locator("main h1")).toHaveText(reads ? "Reversements COD" : "Accès refusé");
    await expect(open(page)).toHaveCount(0);
    await page.goto(`/fr/reversements/${OLD_PAYOUT}`);
    await expect(page.locator("main h1")).toHaveText(
      reads ? "Relevé de reversement" : "Accès refusé",
    );
    await expect(page.getByRole("button", { name: "Enregistrer le virement" })).toHaveCount(0);
    if (!reads) expect(fake.calls.filter((c) => c.path.startsWith("/v1/cod"))).toEqual([]);
    expect(fake.unexpected).toEqual([]);
    await context.close();
  }
});

test("DR30 A23: the chip is in the address, empty and unknown states", async ({ page }) => {
  const api = merchantApi();
  await signIn(page, api, "accountant");
  await page.goto("/fr/reversements");
  await page.getByRole("button", { name: "À virer", exact: true }).click();
  await expect(page).toHaveURL(/vue=prepared/);
  await expect(page.getByText("Aucun reversement.")).toBeVisible();
  await page.goto("/fr/reversements/cc1d7c1e-0a52-4c0e-9b6a-1c1a1f5b9999");
  await expect(page.locator("main h1")).toHaveText("Relevé introuvable");
});

for (const [screen, path] of [
  ["A23", "/reversements"],
  ["A23-releve", `/reversements/${OLD_PAYOUT}`],
] as const) {
  for (const locale of LOCALES) {
    for (const viewport of VIEWPORTS) {
      test(`DR30 ${screen} in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const api = merchantApi();
        // A prepared payout with a deduction: the statement shows the transfer form too.
        Object.assign(api.state.payouts[0]!, {
          status: "prepared",
          transferred_on: null,
          transfer_reference: null,
          deducted_millimes: 24_000,
          net_millimes: 246_000,
          deductions: [
            {
              invoice_id: "dd",
              invoice_number: "FAC-2026-0000007",
              due_on: "2026-11-30",
              amount_millimes: 24_000,
            },
          ],
        });
        const sign = await signIn(page, api, "accountant");
        await page.goto(`/${locale.code}${path}`);
        await expect(page.locator("main h1")).toBeVisible();
        await expect(page.locator("main table").first()).toBeVisible();
        await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
        await checkPage(page, locale);
        const shot =
          (locale.code === "fr" && viewport.width === 1440) ||
          (locale.code === "ar" && viewport.width === 360);
        if (shot && process.env.SHOTS_DIR)
          await page.screenshot({
            path: `${process.env.SHOTS_DIR}/${screen}-${locale.code}-${viewport.width}.png`,
            fullPage: true,
          });
        expect(sign.unexpected).toEqual([]);
      });
    }
  }
}

test("S3 DR30 an Arabic calendar date reads in Arabic order, not forced left to right", async ({
  page,
}) => {
  await signIn(page, merchantApi(), "accountant");
  await page.goto(`/ar/reversements/${OLD_PAYOUT}`);
  const due = page.locator("main table").first().locator("tbody td").nth(2);
  await expect(due).toContainText("ديسمبر");
  await expect(page.locator('main [dir="ltr"]').filter({ hasText: "ديسمبر" })).toHaveCount(0);
});

for (const [locale, prepare] of [
  [LOCALES[1], /^إعداد التحويلات/],
  [LOCALES[2], /^Prepare transfers/],
] as const) {
  test(`DR30 the prepare dialog at 360 px in ${locale.code}: no horizontal scroll, axe`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await signIn(page, merchantApi(), "accountant");
    await page.goto(`/${locale.code}/reversements`);
    await page.getByRole("button", { name: prepare }).click();
    await expect(page.getByRole("dialog").getByRole("listitem")).toHaveCount(3);
    await checkPage(page, locale);
  });
}
