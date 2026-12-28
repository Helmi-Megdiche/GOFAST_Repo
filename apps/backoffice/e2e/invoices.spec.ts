import { readFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { parseCsv } from "./csv";
import type { components } from "@fastgo/contract";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import {
  INVOICES,
  INV_PAID,
  INV_PARTIAL,
  INV_UNPAID,
  LONG_NAME,
  NOTES,
  NOTE_APPROVED,
  NOTE_ISSUED,
  NOTE_PROPOSED,
  PAYMENTS,
  PAY_CANCELED,
  PAY_CASH,
  PAY_PROOF,
  PAY_VALID,
  RA17_INVOICES,
  RA17_NOW,
  REJECTED_NOTE,
  REMINDERS,
  error,
  detailOf,
  invoiceApi,
  note,
  payment,
} from "./invoices-fixtures";
import { TODAY, onToday } from "./today";

const PAY_OFFSET = "9f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e09";

type InvoiceDetail = components["schemas"]["InvoiceDetail"];
type ElFatoora = NonNullable<InvoiceDetail["el_fatoora"]>;
type CreditNote = components["schemas"]["CreditNote"];

// INV5 FIN-04 FIN-05 FIN-07, T24 T26 CC1, DR25 DR26 (A19 Factures, A20 Fiche facture, A21 Règlements), against a faked /v1. The answers are typed
// on the contract (invoices-fixtures.ts) and the fake keeps its state, so three sign-ins can work on the same data.

type Role = Parameters<typeof me>[0] & string;
const NAMES: Record<string, string> = {
  accountant: "Sana B.",
  operations: "Omar S.",
  customer_service: "Leila M.",
};

/** Signs a role in on a page: its /v1/me, and the shared fake as that person. */
async function signIn(page: Page, api: ReturnType<typeof invoiceApi>, role: Role) {
  api.state.actor = `acc-${role}`;
  api.state.actorName = NAMES[role] ?? "Nadia B.";
  await onToday(page);
  return fakeApi(page, { me: me(role, { name: api.state.actorName }), handlers: [api.handler] });
}
const proofPng = (bytes: number) => ({
  name: "recu.png",
  mimeType: "image/png",
  buffer: Buffer.alloc(bytes, 1),
});
const today = () => TODAY;

const ALL = [
  ["A19", "/factures"],
  ["A19 credit notes", "/factures?vue=credit"],
  ["A20", `/factures/${INV_UNPAID}`],
  ["A21", "/reglements"],
] as const;

for (const [screen, path] of ALL) {
  for (const locale of LOCALES) {
    for (const viewport of VIEWPORTS) {
      test(`DR25 DR26 ${screen} in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const api = invoiceApi();
        const sign = await signIn(page, api, "accountant");
        await page.goto(`/${locale.code}${path}`);
        await expect(page.locator("main h1")).toBeVisible();
        // The data is there before the checks (not the loading line).
        await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
        await checkPage(page, locale);
        expect(sign.unexpected).toEqual([]);
      });
    }
  }
}

for (const [locale, create, submit, invalid] of [
  [
    LOCALES[0],
    "Créer un avoir",
    "Envoyer pour validation",
    "Saisissez un montant supérieur à zéro",
  ],
  [LOCALES[2], "Create a credit note", "Send for approval", "Enter an amount above zero"],
] as const) {
  test(`A20 in ${locale.code} at 360 px with the credit note form open: no horizontal scroll, axe`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    const api = invoiceApi();
    await signIn(page, api, "customer_service");
    await page.goto(`/${locale.code}/factures/${INV_UNPAID}`);
    await page.getByRole("button", { name: create }).click();
    await page.getByRole("button", { name: submit }).click();
    await expect(page.getByText(invalid)).toBeVisible();
    await checkPage(page, locale);
  });
}

test("DR25 A19 screenshots, A20 and A21 at 1440 px in fr and ar", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = invoiceApi();
  await signIn(page, api, "accountant");
  const shots = process.env.SHOTS_DIR ?? "test-results/shots";
  for (const code of ["fr", "ar"]) {
    for (const [name, path, ready] of [
      ["A19", "/factures", "FAC-2026-0000012"],
      ["A20", `/factures/${INV_UNPAID}`, "Boutique Yasmine"],
      ["A21", "/reglements", "VIR-88213"],
    ] as const) {
      await page.goto(`/${code}${path}`);
      await expect(page.getByText(ready).first()).toBeVisible();
      await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
      await page.screenshot({ path: `${shots}/${name}-${code}.png`, fullPage: true });
    }
  }
});

// ---- A19 --------------------------------------------------------------------------------------------------------------------------

test("FIN-07: Non réglées lists unpaid and partial invoices only, the chip is in the address and Avoirs lists credit notes", async ({
  page,
}) => {
  const api = invoiceApi();
  const fake = await signIn(page, api, "accountant");
  await page.goto("/fr/factures");
  const rows = page.getByRole("row").filter({ hasText: "FAC-2026-" });
  await expect(rows).toHaveCount(4);
  await page.getByRole("button", { name: "Non réglées" }).click();
  await expect(page).toHaveURL(/vue=unpaid/);
  await expect(rows).toHaveCount(3);
  await expect(page.getByRole("row", { name: /FAC-2026-0000010/ })).toHaveCount(0);
  await expect(
    page.getByRole("row", { name: /FAC-2026-0000011/ }).getByText("Partielle"),
  ).toBeVisible();
  const asked = fake.calls.filter((c) => c.path === "/v1/invoices").at(-1)!;
  expect(new URLSearchParams(asked.search).getAll("status")).toEqual(["unpaid", "partial"]);
  // Réglées
  await page.getByRole("button", { name: "Réglées", exact: true }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("FAC-2026-0000010");
  // The address is the source of truth: a reload keeps the chip.
  await page.reload();
  await expect(page.getByRole("button", { name: "Réglées", pressed: true })).toBeVisible();
  // Avoirs and its sub-filter
  await page.getByRole("button", { name: "Avoirs" }).click();
  await expect(page.getByRole("row").filter({ hasText: "FAC-2026-" })).toHaveCount(3);
  await page.getByLabel("État de l'avoir").selectOption("approved");
  await expect(page).toHaveURL(/vue=credit&avoir=approved/);
  await expect(page.getByRole("row").filter({ hasText: "FAC-2026-" })).toHaveCount(1);
  await expect(page.getByRole("row").filter({ hasText: "À émettre" })).toBeVisible();
  const credit = fake.calls.filter((c) => c.path === "/v1/credit-notes").at(-1)!;
  expect(new URLSearchParams(credit.search).getAll("status")).toEqual(["approved"]);
  expect(fake.unexpected).toEqual([]);
});

test("A19: the invoice number filter is exact and in the address, a half number is not sent, load more appends the next page", async ({
  page,
}) => {
  const api = invoiceApi({ pageSize: 3 });
  const fake = await signIn(page, api, "accountant");
  await page.goto("/fr/factures");
  const rows = page.getByRole("row").filter({ hasText: "FAC-2026-" });
  await expect(rows).toHaveCount(3);
  await page.getByRole("button", { name: "Afficher plus" }).click();
  await expect(rows).toHaveCount(4);
  await expect(page.getByRole("button", { name: "Afficher plus" })).toHaveCount(0);
  await page.getByLabel("Numéro de facture").fill("FAC-2026-12");
  await expect(page.getByText("Le numéro doit avoir la forme")).toBeVisible();
  await expect(page.getByRole("button", { name: "Chercher" })).toBeDisabled();
  await page.getByLabel("Numéro de facture").fill("fac-2026-0000011");
  await page.getByRole("button", { name: "Chercher" }).click();
  await expect(page).toHaveURL(/numero=FAC-2026-0000011/);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("FAC-2026-0000011");
  expect(
    fake.calls
      .filter((c) => c.path === "/v1/invoices")
      .some((c) => c.search.includes("number=FAC-2026-0000011")),
  ).toBe(true);
  expect(fake.calls.some((c) => c.search.includes("number=FAC-2026-12&"))).toBe(false);
  await rows.first().getByRole("link", { name: "Ouvrir la facture FAC-2026-0000011" }).click();
  await expect(page).toHaveURL(new RegExp(`/factures/${INV_PARTIAL}`));
  await expect(page.locator("main h1")).toContainText("FAC-2026-0000011");
});

for (const role of [
  "management",
  "operations",
  "customer_service",
  "accountant",
  "admin",
] as const) {
  test(`DR25 the ${role} opens Factures`, async ({ page }) => {
    const api = invoiceApi();
    await signIn(page, api, role);
    await page.goto("/fr/factures");
    await expect(page.locator("main h1")).toHaveText("Factures");
    await expect(
      page.getByRole("navigation", { name: "Back-office" }).getByRole("link", { name: "Factures" }),
    ).toBeVisible();
    await expect(page.getByText("FAC-2026-0000012")).toBeVisible();
  });
}

test("DR25: agent, logistics and cashier get no access to Factures, and no invoice is requested", async ({
  page,
}) => {
  for (const role of ["agent", "logistics", "cashier"] as const) {
    const api = invoiceApi();
    const fake = await signIn(page, api, role);
    await page.goto("/fr/factures");
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    await page.goto(`/fr/factures/${INV_UNPAID}`);
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    expect(
      fake.calls.filter(
        (c) => c.path.startsWith("/v1/invoices") || c.path.startsWith("/v1/credit-notes"),
      ),
    ).toEqual([]);
    await page.unroute("**/v1/**");
  }
});

// ---- A20 --------------------------------------------------------------------------------------------------------------------------

test("A20: buyer, lines with their labels, totals from the API with [TVA] and [TIMBRE] while null, and the El Fatoora card only when present", async ({
  page,
}) => {
  const api = invoiceApi();
  await signIn(page, api, "management");
  await page.goto(`/fr/factures/${INV_UNPAID}`);
  await expect(page.locator("main h1")).toContainText("FAC-2026-0000012");
  await expect(page.getByText("Boutique Yasmine")).toBeVisible();
  await expect(page.getByText("12 rue des Oliviers, Tunis")).toBeVisible();
  await expect(page.getByRole("row", { name: /Livraison Standard/ })).toContainText("FG-7K4M-2QXP");
  await expect(page.getByRole("row", { name: /Frais de retour, colis 2/ })).toContainText(
    "8,000 TND",
  );
  const totals = page.locator("dl").filter({ hasText: "Total TTC" });
  await expect(totals).toContainText("1 375,630 TND");
  await expect(totals).toContainText("[TVA]");
  await expect(totals).toContainText("[TIMBRE]");
  await expect(totals).toContainText("1 638,000 TND");
  await expect(page.getByRole("heading", { name: "El Fatoora" })).toHaveCount(0);
  // Management cannot propose, approve or issue, and does not read payments (the credit-note list is on screen first: RV-12).
  await expect(page.getByRole("heading", { name: "Avoirs" })).toBeVisible();
  await expect(page.getByText("Retard de livraison")).toBeVisible();
  await expect(page.getByRole("button", { name: /Créer un avoir|Valider|Émettre/ })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Règlements" })).toHaveCount(0);
  await page.goto(`/fr/factures/${INV_PAID}`);
  await expect(page.getByRole("heading", { name: "El Fatoora" })).toBeVisible();
  await expect(page.getByText("TTN-77120")).toBeVisible();
  await page.goto("/fr/factures/not-an-invoice");
  await expect(page.getByRole("heading", { name: "Facture introuvable" })).toBeVisible();
});

test("CMD-10 A20: a discounted line shows the transport before discount, then the discount; totals unchanged", async ({
  page,
}) => {
  const api = invoiceApi();
  await signIn(page, api, "management");
  await page.route(`**/v1/invoices/${INV_UNPAID}`, (route) => {
    const body = detailOf(INVOICES.find((i) => i.id === INV_UNPAID)!);
    body.lines[0]!.discount_millimes = 12000;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });
  for (const [locale, freight, discount] of [
    ["fr", "Livraison Standard", "Remise (code promo)"],
    ["ar", null, "تخفيض (الرمز الترويجي)"],
    ["en", null, "Discount (promo code)"],
  ] as const) {
    await page.goto(`/${locale}/factures/${INV_UNPAID}`);
    const lines = page.locator("main tbody").first().getByRole("row");
    await expect(lines).toHaveCount(3);
    if (freight) await expect(lines.nth(0)).toContainText(freight);
    await expect(lines.nth(0)).toContainText(/950[,.]000/);
    await expect(lines.nth(1)).toContainText(discount);
    await expect(lines.nth(1)).toContainText(/-12[,.]000/);
    await expect(lines.nth(1)).toContainText("FG-7K4M-2QXP");
    await expect(page.locator("main dl").filter({ hasText: /1[\s\S]375[,.]630/ })).toBeVisible();
    await checkPage(
      page,
      LOCALES.find((l) => l.code === locale)!,
    );
  }
});

for (const [locale, night, rain, discount] of [
  ["fr", "Majoration nuit", "Majoration pluie", "Remise (code promo)"],
  ["ar", "رسوم إضافية: الليل", "رسوم إضافية: المطر", "تخفيض (الرمز الترويجي)"],
  ["en", "Night surcharge", "Rain surcharge", "Discount (promo code)"],
] as const) {
  test(`R207 R602 A20 in ${locale}: the transport, each surcharge by name, then the discount; an older line stays one row`, async ({
    page,
  }) => {
    const api = invoiceApi();
    await signIn(page, api, "management");
    await page.route(`**/v1/invoices/${INV_UNPAID}`, (route) => {
      const body = detailOf(INVOICES.find((i) => i.id === INV_UNPAID)!);
      body.lines[0]!.discount_millimes = 12000;
      body.lines[0]!.surcharges = [
        { code: "night", millimes: 1100 },
        { code: "rain", millimes: 800 },
      ];
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    });
    const lines = page.locator("main tbody").first().getByRole("row");
    // Stacked at 360 px, a table at 1440.
    for (const width of [360, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/${locale}/factures/${INV_UNPAID}`);
      await expect(lines).toHaveCount(5);
      // 938,000 net + 12,000 discount - 1,900 of surcharges.
      await expect(lines.nth(0)).toContainText(/948[,.]100/);
      for (const [index, name, amount] of [
        [1, night, /1[,.]100/],
        [2, rain, /0[,.]800/],
        [3, discount, /-12[,.]000/],
      ] as const) {
        await expect(lines.nth(index)).toContainText(name);
        await expect(lines.nth(index)).toContainText(amount);
        await expect(lines.nth(index)).toContainText("FG-7K4M-2QXP");
      }
      await expect(page.locator("main dl").filter({ hasText: /1[\s\S]375[,.]630/ })).toBeVisible();
      await checkPage(
        page,
        LOCALES.find((l) => l.code === locale)!,
      );
    }
    // Issued before the names were kept (the other invoice of the fake): no surcharge row.
    await page.goto(`/${locale}/factures/${INV_PARTIAL}`);
    await expect(lines).toHaveCount(2);
    await expect(page.locator("main tbody").first()).not.toContainText(night);
  });
}

test("T24 CC1: customer service proposes, operations approves, the accountant issues; the invoice stays unchanged", async ({
  browser,
}) => {
  const api = invoiceApi({ notes: [] });
  const before = structuredClone(api.state.invoices);
  const url = `/fr/factures/${INV_UNPAID}`;
  const totalsOf = (p: Page) => p.locator("dl").filter({ hasText: "Total TTC" }).innerText();

  // 1. Customer service proposes: the note has a reason and no number.
  const cs = await (await browser.newContext()).newPage();
  const csFake = await signIn(cs, api, "customer_service");
  await cs.goto(url);
  const totalsBefore = await totalsOf(cs);
  await expect(cs.getByText("Aucun avoir sur cette facture.")).toBeVisible();
  await cs.getByRole("button", { name: "Créer un avoir" }).click();
  await cs.getByLabel("Montant de l'avoir (TND)").fill("20,000");
  await cs.getByRole("button", { name: "Envoyer pour validation" }).click();
  await expect(cs.getByText("Le motif est obligatoire.")).toBeVisible();
  await cs.getByLabel("Motif").fill("Retard de livraison");
  await cs.getByRole("button", { name: "Envoyer pour validation" }).click();
  await expect(cs.getByText("L'avoir est proposé")).toBeVisible();
  const proposed = cs.locator("[data-credit-note]");
  await expect(proposed).toHaveCount(1);
  await expect(proposed).toContainText("Pas encore de numéro");
  await expect(proposed).toContainText("À valider");
  await expect(proposed).toContainText("Retard de livraison");
  // The proposer is offered nothing more.
  await expect(cs.getByRole("button", { name: /^Valider|^Émettre/ })).toHaveCount(0);
  const post = csFake.calls.find((c) => c.method === "POST" && c.path === "/v1/credit-notes")!;
  expect(post.body).toEqual({
    invoice_id: INV_UNPAID,
    total_millimes: 20000,
    reason: "Retard de livraison",
  });
  expect(post.headers["idempotency-key"]).toBeTruthy();

  // 2. Operations approves; the number is still absent.
  const ops = await (await browser.newContext()).newPage();
  const opsFake = await signIn(ops, api, "operations");
  await ops.goto(url);
  await expect(ops.locator("[data-credit-note]")).toContainText("À valider");
  await ops.getByRole("button", { name: /^Valider l'avoir de 20,000/ }).click();
  await expect(ops.getByText("L'avoir est validé")).toBeVisible();
  await expect(ops.locator("[data-credit-note]")).toContainText("À émettre");
  await expect(ops.locator("[data-credit-note]")).toContainText("Pas encore de numéro");
  await expect(ops.locator("[data-credit-note]")).not.toContainText("AV-2026");
  await expect(ops.getByRole("button", { name: /^Valider|^Émettre/ })).toHaveCount(0);
  expect(
    opsFake.calls.some(
      (c) => c.method === "POST" && c.path === `/v1/credit-notes/${api.state.notes[0]!.id}/approve`,
    ),
  ).toBe(true);

  // 3. The accountant issues: the number appears now, and only now.
  const acc = await (await browser.newContext()).newPage();
  const accFake = await signIn(acc, api, "accountant");
  await acc.goto(url);
  await expect(acc.locator("[data-credit-note]")).not.toContainText("AV-2026");
  await acc.getByRole("button", { name: /^Émettre l'avoir de 20,000/ }).click();
  await expect(acc.getByText("L'avoir est émis.")).toBeVisible();
  await expect(acc.locator("[data-credit-note]")).toContainText("AV-2026-0000002");
  await expect(acc.locator("[data-credit-note]")).toContainText("Émis");
  await expect(acc.getByRole("button", { name: /^Valider|^Émettre/ })).toHaveCount(0);
  expect(
    accFake.calls.filter((c) => c.method === "POST" && c.path.endsWith("/issue")),
  ).toHaveLength(1);

  // The invoice itself is the same (R602); only what is still due moved with the issued note.
  await expect
    .poll(async () => totalsOf(acc))
    .toBe(totalsBefore.replace(/1\s638,000(?!.*1\s638,000)/s, "1\u00a0618,000"));
  expect(api.state.invoices).toEqual(
    before.map((i) =>
      i.id === INV_UNPAID ? { ...i, due_millimes: 1618000, status: "partial" } : i,
    ),
  );
});

test("R803 BO-12: a proposal made from a claim links back to it, another one does not", async ({
  page,
}) => {
  const api = invoiceApi({
    notes: [
      note({
        id: NOTE_PROPOSED,
        status: "proposed",
        invoice_id: INV_UNPAID,
        proposed_by: "acc-customer_service",
        reason: "Colis abîmé",
        ticket_ref: "T-2041",
      }),
      note({
        id: NOTE_APPROVED,
        status: "approved",
        invoice_id: INV_UNPAID,
        proposed_by: "acc-customer_service",
        approved_by: "acc-operations",
        reason: "Erreur de tarif",
        ticket_ref: null,
      }),
    ],
  });
  await onToday(page);
  await fakeApi(page, { me: me("operations"), handlers: [api.handler] });
  await page.goto(`/fr/factures/${INV_UNPAID}`);
  await expect(page.getByRole("link", { name: /^Réclamation/ })).toHaveCount(1);
  await expect(page.getByRole("link", { name: "Réclamation T-2041" })).toHaveAttribute(
    "href",
    "/fr/reclamations/T-2041",
  );
});

test("CC1: the proposer sees no Valider, the approver sees no Émettre, and a SAME_ACTOR refusal is shown", async ({
  browser,
}) => {
  // Operations proposed this one (odd, but the screen must not offer Valider on it); the accountant approved the second one.
  const api = invoiceApi({
    notes: [
      note({
        id: NOTE_PROPOSED,
        status: "proposed",
        invoice_id: INV_UNPAID,
        proposed_by: "acc-operations",
        reason: "Pris par operations",
      }),
      note({
        id: NOTE_APPROVED,
        status: "approved",
        invoice_id: INV_UNPAID,
        proposed_by: "acc-customer_service",
        approved_by: "acc-accountant",
        reason: "Valide par le comptable",
      }),
      note({
        id: "8e1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d09",
        status: "approved",
        invoice_id: INV_UNPAID,
        proposed_by: "acc-accountant",
        approved_by: "acc-operations",
        reason: "Propose par le comptable",
      }),
    ],
  });
  const url = `/fr/factures/${INV_UNPAID}`;
  const ops = await (await browser.newContext()).newPage();
  await signIn(ops, api, "operations");
  await ops.goto(url);
  await expect(ops.locator("[data-credit-note]")).toHaveCount(3);
  await expect(ops.getByRole("button", { name: /^Valider/ })).toHaveCount(0);
  const acc = await (await browser.newContext()).newPage();
  await signIn(acc, api, "accountant");
  await acc.goto(url);
  await expect(acc.locator("[data-credit-note]")).toHaveCount(3);
  await expect(acc.getByRole("button", { name: /^Émettre/ })).toHaveCount(0);

  // Another proposer, but the API refuses with SAME_ACTOR anyway: its message is shown, never the server's text.
  const api2 = invoiceApi({
    notes: [note({ id: NOTE_PROPOSED, status: "proposed", invoice_id: INV_UNPAID })],
  });
  const ops2 = await (await browser.newContext()).newPage();
  await signIn(ops2, api2, "operations");
  api2.state.refuse = error(403, "SAME_ACTOR", "proposedBySelf");
  await ops2.goto(url);
  await ops2.getByRole("button", { name: /^Valider/ }).click();
  await expect(
    ops2
      .getByRole("alert")
      .filter({ hasText: "ne pouvez pas valider ou émettre un avoir que vous avez vous-même" }),
  ).toBeVisible();
  await expect(ops2.getByText("SERVER TEXT")).toHaveCount(0);
  await expect(ops2.locator("[data-credit-note]")).toContainText("À valider");
});

test("A20: a refusal of the API on a new credit note (exceedsInvoice) is shown in the person's language", async ({
  page,
}) => {
  const api = invoiceApi({ notes: [] });
  await signIn(page, api, "customer_service");
  await page.goto(`/fr/factures/${INV_UNPAID}`);
  await page.getByRole("button", { name: "Créer un avoir" }).click();
  await page.getByLabel("Montant de l'avoir (TND)").fill("9 999,000");
  await page.getByLabel("Motif").fill("Geste commercial");
  await page.getByRole("button", { name: "Envoyer pour validation" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "dépasse ce qui reste à créditer" }),
  ).toBeVisible();
  await expect(page.locator("[data-credit-note]")).toHaveCount(0);
});

// ---- A21 --------------------------------------------------------------------------------------------------------------------------

test("T26 DR26: only the accountant sees Règlements and enters a payment; a cancel asks a reason and keeps the row canceled", async ({
  page,
  browser,
}) => {
  // The other roles: no Règlements in the sidebar, the page says no access, and /v1/payments is never asked (not even from A20).
  for (const role of [
    "management",
    "operations",
    "customer_service",
    "admin",
    "agent",
    "logistics",
    "cashier",
  ] as const) {
    const ctx = await browser.newContext();
    const other = await ctx.newPage();
    const fake = await signIn(other, invoiceApi(), role);
    await other.goto("/fr/reglements");
    await expect(other.locator("main h1")).toHaveText("Accès refusé");
    await expect(
      other
        .getByRole("navigation", { name: "Back-office" })
        .getByRole("link", { name: "Règlements" }),
    ).toHaveCount(0);
    if (role !== "agent" && role !== "logistics" && role !== "cashier") {
      await other.goto(`/fr/factures/${INV_UNPAID}`);
      await expect(other.locator("main h1")).toContainText("FAC-2026-0000012");
      await expect(other.locator("[data-credit-note], main").first()).toBeVisible();
    }
    expect(fake.calls.filter((c) => c.path.startsWith("/v1/payments"))).toEqual([]);
    await ctx.close();
  }

  const api = invoiceApi();
  const fake = await signIn(page, api, "accountant");
  await page.goto("/fr/reglements?facture=FAC-2026-0000012");
  await expect(
    page.getByRole("navigation", { name: "Back-office" }).getByRole("link", { name: "Règlements" }),
  ).toBeVisible();
  // The side form is prefilled, the buyer and the due amount are shown, the amount defaults to what is due, the date to today in Tunis.
  await expect(page.getByLabel("Numéro de facture")).toHaveValue("FAC-2026-0000012");
  await expect(
    page.getByText("Client : Boutique Yasmine. Reste dû : 1 638,000 TND."),
  ).toBeVisible();
  await expect(page.getByLabel("Montant (TND)")).toHaveValue(/^1\s638,000$/);
  await expect(page.getByLabel("Date du règlement")).toHaveValue(today());
  // Refused locally: a date in the future, an empty reference. Nothing is sent.
  const tomorrow = "2026-12-24";
  await page.getByLabel("Date du règlement").fill(tomorrow);
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.getByText("Choisissez une date qui n'est pas dans le futur.")).toBeVisible();
  await page.getByLabel("Date du règlement").fill(today());
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.getByText("La référence est obligatoire.")).toBeVisible();
  expect(fake.calls.filter((c) => c.method === "POST")).toEqual([]);
  // More than due: the API's refusal.
  await page.getByRole("textbox", { name: "Référence" }).fill("VIR-90210");
  await page.getByLabel("Montant (TND)").fill("9 999,000");
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "dépasse le reste dû" })).toBeVisible();
  // The right amount.
  await page.getByLabel("Montant (TND)").fill("1 638,000");
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.getByText("Le règlement est enregistré.")).toBeVisible();
  const created = fake.calls
    .filter((c) => c.method === "POST" && c.path === "/v1/payments")
    .at(-1)!;
  expect(created.body).toEqual({
    invoice_id: INV_UNPAID,
    amount_millimes: 1638000,
    method: "transfer",
    reference: "VIR-90210",
    paid_on: today(),
  });
  expect(created.headers["idempotency-key"]).toBeTruthy();
  await expect(page).not.toHaveURL(/facture=/);
  const row = page.locator("tr[data-payment]").filter({ hasText: "VIR-90210" });
  await expect(row).toContainText("Boutique Yasmine");
  await expect(row).toContainText("Sana B.");
  await expect(row).toContainText("Valide");

  // Cancel: it asks a reason.
  await row.getByRole("button", { name: "Annuler le règlement VIR-90210" }).click();
  const dialog = page.getByRole("dialog", { name: "Annuler ce règlement ?" });
  await dialog.getByRole("button", { name: "Annuler le règlement" }).click();
  await expect(dialog.getByText("Le motif est obligatoire.")).toBeVisible();
  expect(fake.calls.filter((c) => c.path.endsWith("/cancel"))).toEqual([]);
  await dialog.getByLabel("Motif de l'annulation").fill("Erreur de saisie");
  await dialog.getByRole("button", { name: "Annuler le règlement" }).click();
  await expect(page.getByText("Le règlement est annulé.")).toBeVisible();
  const canceled = page.locator("tr[data-payment]").filter({ hasText: "VIR-90210" });
  await expect(canceled).toHaveCount(1);
  await expect(canceled).toContainText("Annulé");
  await expect(canceled).toContainText("Erreur de saisie");
  await expect(canceled.getByRole("button", { name: /Annuler le règlement/ })).toHaveCount(0);
  const cancelCall = fake.calls.find((c) => c.path.endsWith("/cancel"))!;
  expect(cancelCall.body).toEqual({ reason: "Erreur de saisie" });
  expect(cancelCall.headers["idempotency-key"]).toBeTruthy();
  // The invoice is due again in full.
  expect(api.state.invoices.find((i) => i.id === INV_UNPAID)!.due_millimes).toBe(1638000);
});

/**
 * R202 (#704): a proxy answers 503 to a write the API has done. The API replays an answer by its key; with another key it writes again.
 * `then`: the statuses of the next sends, given before the key is looked up. Returns the keys the page sent.
 */
async function answerLostToA503(
  page: Page,
  api: ReturnType<typeof invoiceApi>,
  path: RegExp,
  then: number[] = [],
) {
  const keys: string[] = [];
  const answers = new Map<string, { status: number; body?: unknown }>();
  await page.route(path, async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    const key = request.headers()["idempotency-key"]!;
    keys.push(key);
    const refused = then[keys.length - 2];
    if (refused !== undefined) return route.fulfill({ status: refused, body: "" });
    const answer =
      answers.get(key) ??
      api.handler({
        method: "POST",
        path: new URL(request.url()).pathname,
        search: "",
        body: request.postDataJSON(),
        headers: request.headers(),
      })!;
    answers.set(key, answer);
    if (keys.length === 1) return route.fulfill({ status: 503, body: "" });
    return route.fulfill({ status: answer.status, json: answer.body });
  });
  return keys;
}

test("R202 R608 A21: a saved payment whose answer is a 503 is not entered twice by the retry, also after a 403", async ({
  page,
}) => {
  const api = invoiceApi();
  await signIn(page, api, "accountant");
  const keys = await answerLostToA503(page, api, /\/v1\/payments$/, [403]);
  const before = api.state.payments.length;
  await page.goto("/fr/reglements?facture=FAC-2026-0000012");
  await expect(page.getByText("Reste dû : 1 638,000 TND.")).toBeVisible();
  // A part of what is due, so that nothing but the key stops a second one.
  await page.getByLabel("Montant (TND)").fill("100,000");
  await page.getByRole("textbox", { name: "Référence" }).fill("VIR-704");
  const save = page.getByRole("button", { name: "Enregistrer", exact: true });
  await save.click();
  await expect(page.getByRole("alert").filter({ hasText: UNSURE })).toBeVisible();
  await save.click();
  await expect(page.getByRole("alert").filter({ hasText: "n'a pas le droit" })).toBeVisible();
  await save.click();
  await expect(page.getByText("Le règlement est enregistré.")).toBeVisible();
  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(1);
  expect(api.state.payments).toHaveLength(before + 1);
});

test("R202 R803 A20: a saved credit note proposal whose answer is a 503 is not made twice by the retry", async ({
  page,
}) => {
  const api = invoiceApi({ notes: [] });
  await signIn(page, api, "customer_service");
  const keys = await answerLostToA503(page, api, /\/v1\/credit-notes$/);
  await page.goto(`/fr/factures/${INV_UNPAID}`);
  await page.getByRole("button", { name: "Créer un avoir" }).click();
  await page.getByLabel("Montant de l'avoir (TND)").fill("10,000");
  await page.getByLabel("Motif").fill("Geste commercial");
  const send = page.getByRole("button", { name: "Envoyer pour validation" });
  await send.click();
  await expect(page.getByRole("alert").filter({ hasText: UNSURE })).toBeVisible();
  await send.click();
  await expect(page.locator("[data-credit-note]")).toHaveCount(1);
  expect(keys).toHaveLength(2);
  expect(new Set(keys).size).toBe(1);
  expect(api.state.notes).toHaveLength(1);
});

// #710: with other content the retry would take a new key, and enter a second payment beside the saved one.
const UNSURE = "l'enregistrement n'est pas confirmé";

test("R202 R608 A21: while a payment's answer is lost its values cannot change, and the list shows it", async ({
  page,
}) => {
  const api = invoiceApi();
  await signIn(page, api, "accountant");
  const keys = await answerLostToA503(page, api, /\/v1\/payments$/, [403]);
  const before = api.state.payments.length;
  await page.goto("/fr/reglements?facture=FAC-2026-0000012");
  await expect(page.getByText("Reste dû : 1 638,000 TND.")).toBeVisible();
  const form = page.getByRole("complementary", { name: "Enregistrer un règlement reçu" });
  const fields = ["Numéro de facture", "Montant (TND)", "Mode", "Date du règlement", "Référence"];
  await form.getByLabel("Montant (TND)").fill("100,000");
  await form.getByLabel("Référence").fill("VIR-710");
  const save = form.getByRole("button", { name: "Enregistrer", exact: true });
  await save.click();
  await expect(form.getByRole("alert")).toContainText(UNSURE);
  for (const label of fields) await expect(form.getByLabel(label)).toBeDisabled();
  await expect(page.locator("tr[data-payment]").filter({ hasText: "VIR-710" })).toHaveCount(1);
  // A 403 says nothing about the first send either.
  await save.click();
  await expect(form.getByRole("alert")).toContainText("n'a pas le droit");
  for (const label of fields) await expect(form.getByLabel(label)).toBeDisabled();
  await save.click();
  await expect(page.getByText("Le règlement est enregistré.")).toBeVisible();
  await expect(form.getByLabel("Référence")).toBeEnabled();
  await expect(form.getByLabel("Référence")).toHaveValue("");
  expect(new Set(keys).size).toBe(1);
  expect(api.state.payments).toHaveLength(before + 1);
});

test("R202 R608 A21: after a lost answer a new payment starts only once the list has been read", async ({
  page,
}) => {
  const api = invoiceApi();
  await signIn(page, api, "accountant");
  await page.goto("/fr/reglements?facture=FAC-2026-0000012&mode=check");
  await expect(page.getByText("Reste dû : 1 638,000 TND.")).toBeVisible();
  let down = false;
  await page.route(/\/v1\/payments(\?|$)/, async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return down ? route.abort() : route.fallback();
    // The API saves it, then the network is cut.
    down = true;
    api.handler({
      method: "POST",
      path: "/v1/payments",
      search: "",
      body: request.postDataJSON(),
      headers: request.headers(),
    });
    return route.abort();
  });
  const form = page.getByRole("complementary", { name: "Enregistrer un règlement reçu" });
  const reference = form.getByLabel("Référence");
  await form.getByLabel("Montant (TND)").fill("100,000");
  await reference.fill("VIR-713");
  await reference.press("Enter");
  await expect(form.getByRole("alert")).toContainText(UNSURE);
  await expect(form.getByRole("button", { name: "Enregistrer", exact: true })).toBeFocused();
  // The list says that it could not be read, and the menu gives no fresh form.
  const unread = page.getByText("Impossible de charger les règlements.");
  await expect(unread).toBeVisible();
  await page.getByRole("link", { name: "Règlements", exact: true }).click();
  await expect(page).toHaveURL(/\/fr\/reglements$/);
  await expect(reference).toBeDisabled();
  await expect(reference).toHaveValue("VIR-713");
  // Starting over waits for the list too.
  await form.getByRole("button", { name: "Actualiser la liste" }).click();
  await expect(page.getByRole("heading", { name: "Derniers règlements" })).toBeFocused();
  await expect(unread).toBeVisible();
  await expect(reference).toHaveValue("");
  await expect(reference).toBeDisabled();
  await expect(form.getByRole("button", { name: "Enregistrer", exact: true })).toBeDisabled();
  // Neither a filter nor Back to one can make it wait for ever.
  const mode = page.getByLabel("Mode").first();
  await expect(mode).toBeDisabled();
  await page.goBack();
  await expect(page).toHaveURL(/mode=check/);
  await expect(mode).toHaveValue("");
  down = false;
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.locator("tr[data-payment]").filter({ hasText: "VIR-713" })).toHaveCount(1);
  await expect(reference).toBeEnabled();
  await mode.selectOption({ label: "Chèque" });
  await expect(reference).toBeEnabled();
});

test("R202 R608 A21: starting over after a lost answer shows the whole list, whatever the filter", async ({
  page,
}) => {
  const api = invoiceApi();
  await signIn(page, api, "accountant");
  await answerLostToA503(page, api, /\/v1\/payments$/);
  await page.goto("/fr/reglements?facture=FAC-2026-0000012&mode=check");
  await expect(page.getByText("Reste dû : 1 638,000 TND.")).toBeVisible();
  const form = page.getByRole("complementary", { name: "Enregistrer un règlement reçu" });
  await form.getByLabel("Montant (TND)").fill("100,000");
  await form.getByLabel("Référence").fill("VIR-714");
  await form.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(form.getByRole("alert")).toContainText(UNSURE);
  const saved = page.locator("tr[data-payment]").filter({ hasText: "VIR-714" });
  await expect(saved).toHaveCount(0);
  await checkPage(page, LOCALES[0]!);
  await form.getByRole("button", { name: "Actualiser la liste" }).click();
  await expect(saved).toHaveCount(1);
  await expect(form.getByLabel("Référence")).toBeEnabled();
  await expect(form.getByLabel("Numéro de facture")).toHaveValue("FAC-2026-0000012");
});

test("R202 R608 A21: a payment refused after a cut can be corrected", async ({ page }) => {
  const api = invoiceApi();
  await signIn(page, api, "accountant");
  let sends = 0;
  let cut = () => {};
  const held = new Promise<void>((resolve) => (cut = resolve));
  await page.route(/\/v1\/payments$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    sends += 1;
    if (sends === 1) {
      await held;
      return route.abort();
    }
    if (sends > 2) return route.fallback();
    const error = { code: "VALIDATION", fields: [{ name: "amount", reason: "exceedsDue" }] };
    return route.fulfill({ status: 422, json: { error } });
  });
  await page.goto("/fr/reglements?facture=FAC-2026-0000012");
  await expect(page.getByText("Reste dû : 1 638,000 TND.")).toBeVisible();
  const form = page.getByRole("complementary", { name: "Enregistrer un règlement reçu" });
  await form.getByLabel("Montant (TND)").fill("200,000");
  await form.getByLabel("Référence").fill("VIR-711");
  const save = form.getByRole("button", { name: "Enregistrer", exact: true });
  await save.click();
  // Nor while it is being sent: what is typed then would not be what was sent.
  await expect(form.getByLabel("Montant (TND)")).not.toBeEditable();
  cut();
  await expect(form.getByRole("alert")).toContainText(UNSURE);
  await expect(form.getByLabel("Montant (TND)")).toBeDisabled();
  await save.click();
  await expect(form.getByRole("alert")).not.toContainText(UNSURE);
  await form.getByLabel("Montant (TND)").fill("100,000");
  await save.click();
  await expect(page.getByText("Le règlement est enregistré.")).toBeVisible();
  expect(sends).toBe(3);
});

test("R202 R608 A21: the form stays while the proof of a saved payment is sent, and a new send clears the old notice", async ({
  page,
}) => {
  const api = invoiceApi();
  await signIn(page, api, "accountant");
  await page.goto("/fr/reglements?facture=FAC-2026-0000012");
  await expect(page.getByText("Reste dû : 1 638,000 TND.")).toBeVisible();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/v1\/payments\/[^/]+\/proof$/, async (route) => {
    await held;
    return route.fallback();
  });
  const form = page.getByRole("complementary", { name: "Enregistrer un règlement reçu" });
  const reference = form.getByLabel("Référence");
  await form.getByLabel("Montant (TND)").fill("100,000");
  await reference.fill("VIR-716");
  await form.locator("input[type=file]").setInputFiles({
    name: "recu.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4"),
  });
  const before = api.state.payments.length;
  await form.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect.poll(() => api.state.payments.length).toBe(before + 1);
  await page.getByRole("link", { name: "Règlements", exact: true }).click();
  await expect(page).toHaveURL(/\/fr\/reglements$/);
  await expect(reference).toHaveValue("VIR-716");
  await expect(reference).not.toBeEditable();
  release();
  const saved = page.getByText("Le règlement est enregistré.");
  await expect(saved).toBeVisible();
  await expect(reference).toHaveValue("");
  await expect(reference).toBeEditable();
  // The next payment's answer is lost: nothing on the page says that one is saved.
  await page.route(/\/v1\/payments$/, (route) =>
    route.request().method() === "POST" ? route.abort() : route.fallback(),
  );
  await form.getByLabel("Numéro de facture").fill("FAC-2026-0000012");
  await expect(form.getByText(/Reste dû/)).toBeVisible();
  await form.getByLabel("Montant (TND)").fill("50,000");
  await reference.fill("VIR-717");
  await form.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(form.getByRole("alert")).toContainText(UNSURE);
  await expect(saved).toBeHidden();
});

test("A21 A20: a refusal after Enter leaves the focus in the field", async ({ page }) => {
  await signIn(page, invoiceApi(), "accountant");
  await page.route(/\/v1\/payments$/, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const error = { code: "VALIDATION", fields: [{ name: "amount", reason: "exceedsDue" }] };
    return route.fulfill({ status: 422, json: { error } });
  });
  await page.goto("/fr/reglements?facture=FAC-2026-0000012");
  await expect(page.getByText("Reste dû : 1 638,000 TND.")).toBeVisible();
  const form = page.getByRole("complementary", { name: "Enregistrer un règlement reçu" });
  await form.getByLabel("Référence").fill("VIR-715");
  await form.getByLabel("Référence").press("Enter");
  await expect(form.getByRole("alert")).toBeVisible();
  await expect(form.getByLabel("Référence")).toBeFocused();
});

test("R202 R803 A20: while a credit note's answer is lost its values cannot change; closing reads the list again", async ({
  page,
}) => {
  const api = invoiceApi({ notes: [] });
  await signIn(page, api, "customer_service");
  await answerLostToA503(page, api, /\/v1\/credit-notes$/);
  await page.goto(`/fr/factures/${INV_UNPAID}`);
  const create = page.getByRole("button", { name: "Créer un avoir" });
  await create.click();
  const amount = page.getByLabel("Montant de l'avoir (TND)");
  await amount.fill("10,000");
  await page.getByLabel("Motif").fill("Geste commercial");
  await page.getByRole("button", { name: "Envoyer pour validation" }).click();
  await expect(page.getByRole("alert").filter({ hasText: UNSURE })).toBeVisible();
  await expect(amount).toBeDisabled();
  await expect(page.getByLabel("Motif")).toBeDisabled();
  // The list cannot be read: no second proposal is offered on a list that may lack the first one.
  let down = true;
  await page.route(/\/v1\/credit-notes\?/, (route) => (down ? route.abort() : route.fallback()));
  await page.getByRole("button", { name: "Annuler", exact: true }).click();
  await expect(page.getByText("Impossible de charger les avoirs.")).toBeVisible();
  await expect(create).toHaveCount(0);
  down = false;
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.locator("[data-credit-note]")).toHaveCount(1);
  await expect(create).toBeVisible();
});

test("R606 R202 A20: a 403 after a lost refund answer keeps the values locked", async ({
  page,
}) => {
  await signIn(page, refundApi(), "accountant");
  await page.goto(PAID_URL);
  await openRefund(page);
  let sends = 0;
  await page.route("**/v1/refunds", (route) => {
    sends += 1;
    return sends === 1 ? route.abort() : route.fulfill({ status: 403, body: "" });
  });
  const dialog = refundDialog(page);
  await dialog.getByLabel("Référence").fill("VIR-712");
  await saveRefund(page);
  await expect(dialog.getByRole("alert")).toContainText("peut-être enregistré");
  await saveRefund(page);
  await expect(dialog.getByRole("alert")).toContainText("n'a pas le droit");
  await expect(dialog.getByLabel("Montant (TND)")).toBeDisabled();
});

test("A21: the Mode filter is in the address; entered by is Système for the cash a driver collected; a canceled payment keeps its reason", async ({
  page,
}) => {
  const api = invoiceApi();
  const fake = await signIn(page, api, "accountant");
  await page.goto("/fr/reglements");
  await expect(page.locator("tr[data-payment]")).toHaveCount(PAYMENTS.length);
  await expect(page.locator(`tr[data-payment="${PAY_CASH}"]`)).toContainText("Système");
  await expect(page.locator(`tr[data-payment="${PAY_CASH}"]`)).toContainText("Espèces");
  const canceled = page.locator("tr[data-payment]").filter({ hasText: "CH-004512" });
  await expect(canceled).toContainText("Annulé");
  await expect(canceled).toContainText("Chèque impayé");
  await page.getByLabel("Mode", { exact: true }).selectOption("check");
  await expect(page).toHaveURL(/mode=check/);
  await expect(page.locator("tr[data-payment]")).toHaveCount(1);
  expect(
    new URLSearchParams(fake.calls.filter((c) => c.path === "/v1/payments").at(-1)!.search).get(
      "method",
    ),
  ).toBe("check");
  await page.reload();
  await expect(page.getByLabel("Mode", { exact: true })).toHaveValue("check");
});

const offset = payment({
  id: PAY_OFFSET,
  method: "codOffset",
  source: "codPayout",
  reference: null,
  entered_by: null,
});

test("FIN-08 A21: a payment taken from a COD payout offers its receipt and no cancel (409 codPayout)", async ({
  page,
}) => {
  const api = invoiceApi({ payments: [offset] });
  await signIn(page, api, "accountant");
  await page.goto("/fr/reglements");
  const row = page.locator(`tr[data-payment="${PAY_OFFSET}"]`);
  await expect(row.getByRole("link", { name: /FAC-2026-0000011/ })).toBeVisible();
  await expect(row.getByRole("button", { name: /Annuler/ })).toHaveCount(0);
});

test("FIN-05 FIN-08 A21: Compensation COD filters the list and is not a mode a person enters", async ({
  page,
}) => {
  const api = invoiceApi({ payments: [...PAYMENTS, offset] });
  const fake = await signIn(page, api, "accountant");
  await page.goto("/fr/reglements");
  await page.getByLabel("Mode", { exact: true }).selectOption("codOffset");
  await expect(page).toHaveURL(/mode=codOffset/);
  const rows = page.locator("tr[data-payment]");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Compensation COD");
  const asked = fake.calls.filter((c) => c.path === "/v1/payments").at(-1)!;
  expect(new URLSearchParams(asked.search).get("method")).toBe("codOffset");
  await page.reload();
  await expect(page.getByLabel("Mode", { exact: true })).toHaveValue("codOffset");
  await expect(page.locator("aside").getByLabel("Mode").locator("option")).toHaveText([
    "Espèces",
    "Virement",
    "Chèque",
  ]);
});

const canceledPayment = (n: number) =>
  payment({
    id: `9f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c0${n}`,
    method: "check",
    reference: `CH-${n}`,
    status: "canceled",
    canceled_at: "2026-11-03T10:00:00Z",
    canceled_by: { id: "acc-accountant", name: "Sana B." },
    cancel_reason: "Chèque impayé",
  });
const olderValid = payment({ id: PAY_VALID, method: "transfer" });
const receiptLink = (page: Page) => page.getByRole("link", { name: /Reçu.*FAC-2026-0000011/ });
const validAsks = (calls: { path: string; search: string }[]) =>
  calls
    .filter((c) => c.path === "/v1/payments")
    .map((c) => new URLSearchParams(c.search))
    .filter((q) => q.get("status") === "valid");

test("FIN-05 A20: a first page of canceled payments does not hide the receipt of an older valid one", async ({
  page,
}) => {
  const api = invoiceApi({ payments: [canceledPayment(1), olderValid], pageSize: 1 });
  const fake = await signIn(page, api, "accountant");
  await page.goto(`/fr/factures/${INV_PARTIAL}`);
  await expect(page.getByText("CH-1")).toBeVisible();
  await expect(receiptLink(page)).toBeVisible();
  const asks = validAsks(fake.calls);
  expect(asks).toHaveLength(1);
  expect(asks[0]!.get("invoice_id")).toBe(INV_PARTIAL);
  expect(asks[0]!.get("limit")).toBe("1");
});

for (const [title, payments, links] of [
  ["a loaded payment is valid", [olderValid, canceledPayment(1)], 1],
  ["there is no next page", [canceledPayment(1)], 0],
] as const)
  test(`FIN-05 A20: no further read for the receipt when ${title}`, async ({ page }) => {
    const api = invoiceApi({ payments: [...payments], pageSize: 1 });
    const fake = await signIn(page, api, "accountant");
    await page.goto(`/fr/factures/${INV_PARTIAL}`);
    await expect(page.getByText(payments[0].reference!)).toBeVisible();
    await expect(receiptLink(page)).toHaveCount(links);
    expect(validAsks(fake.calls)).toEqual([]);
  });

test("FIN-05 A20: the receipt read fails: no link, until Afficher plus shows the valid payment", async ({
  page,
}) => {
  const api = invoiceApi({ payments: [canceledPayment(1), olderValid], pageSize: 1 });
  await signIn(page, api, "accountant");
  let asked = 0;
  await page.route(
    (url) => url.pathname === "/v1/payments" && url.searchParams.get("status") === "valid",
    (route) => {
      asked += 1;
      return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
    },
  );
  await page.goto(`/fr/factures/${INV_PARTIAL}`);
  await expect(page.getByText("CH-1")).toBeVisible();
  await expect.poll(() => asked).toBe(1);
  await expect(receiptLink(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Afficher plus" }).click();
  await expect(receiptLink(page)).toBeVisible();
});

test("A21: with no Mode filter an empty list says no payment yet; with a filter it says none matches", async ({
  page,
}) => {
  const api = invoiceApi({ payments: [] });
  await signIn(page, api, "accountant");
  await page.goto("/fr/reglements");
  await expect(page.getByText("Aucun règlement enregistré pour le moment.")).toBeVisible();
  await page.goto("/fr/reglements?mode=check");
  await expect(page.getByText("Aucun règlement ne correspond à ce filtre.")).toBeVisible();
});

test("A20: the credit-note card follows next_cursor with Afficher plus", async ({ page }) => {
  const second = {
    ...NOTES[0]!,
    id: "7c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a99",
    reason: "Second avoir",
  };
  const api = invoiceApi({ notes: [NOTES[0]!, second], pageSize: 1 });
  await signIn(page, api, "management");
  await page.goto(`/fr/factures/${INV_UNPAID}`);
  await expect(page.getByText("Retard de livraison")).toBeVisible();
  await expect(page.getByText("Second avoir")).toHaveCount(0);
  await page.getByRole("button", { name: "Afficher plus" }).click();
  await expect(page.getByText("Second avoir")).toBeVisible();
  await expect(page.getByRole("button", { name: "Afficher plus" })).toHaveCount(0);
});

test("FIN-05: a proof is attached and downloadable; a too large file is refused before upload", async ({
  page,
}) => {
  const api = invoiceApi();
  const fake = await signIn(page, api, "accountant");
  await page.goto("/fr/reglements");
  const row = page.locator(`tr[data-payment="${PAY_VALID}"]`);
  // A payment that has a proof offers its download; the cash of a driver offers neither.
  await expect(
    page
      .locator(`tr[data-payment="${PAY_PROOF}"]`)
      .getByRole("link", { name: /Télécharger le justificatif/ }),
  ).toHaveAttribute("href", `/v1/payments/${PAY_PROOF}/proof`);
  await expect(
    page.locator(`tr[data-payment="${PAY_CASH}"]`).getByRole("button", { name: /justificatif/ }),
  ).toHaveCount(0);
  // Too large (5 MB + 1): refused before any request.
  await row.locator('input[type="file"]').setInputFiles(proofPng(5 * 1024 * 1024 + 1));
  await expect(row.getByRole("alert")).toHaveText("Le justificatif dépasse 5 Mo.");
  // A type that is not pdf, jpeg or png.
  await row
    .locator('input[type="file"]')
    .setInputFiles({ name: "x.gif", mimeType: "image/gif", buffer: Buffer.alloc(10, 1) });
  await expect(row.getByRole("alert")).toContainText("PDF, un JPEG ou un PNG");
  expect(fake.calls.filter((c) => c.method === "POST" && c.path.endsWith("/proof"))).toEqual([]);
  // A good one: sent as multipart, then downloadable.
  await row.locator('input[type="file"]').setInputFiles(proofPng(1200));
  await expect(page.getByText("Le justificatif est ajouté.")).toBeVisible();
  const upload = fake.calls.find(
    (c) => c.method === "POST" && c.path === `/v1/payments/${PAY_VALID}/proof`,
  )!;
  expect(upload.headers["content-type"]).toMatch(/^multipart\/form-data/);
  expect(upload.headers["idempotency-key"]).toBeTruthy();
  const link = page
    .locator(`tr[data-payment="${PAY_VALID}"]`)
    .getByRole("link", { name: /Télécharger le justificatif/ });
  await expect(link).toHaveAttribute("href", `/v1/payments/${PAY_VALID}/proof`);
  // The link opens the bytes in a new tab (same origin, the cookie goes with it). The popup is another page: its request is answered on the context.
  const asked: string[] = [];
  await page.context().route("**/v1/payments/*/proof", (route) => {
    asked.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 200, contentType: "image/png", body: Buffer.alloc(8, 1) });
  });
  const [popup] = await Promise.all([page.waitForEvent("popup"), link.click()]);
  await popup.waitForLoadState();
  expect(asked).toEqual([`/v1/payments/${PAY_VALID}/proof`]);
});

for (const [reason, message] of [
  ["scanUnavailable", "L'analyse du fichier est indisponible."],
  ["storeUnavailable", "Le stockage des fichiers ne répond pas."],
  ["", "Le service n'est pas disponible pour le moment."],
] as const)
  test(`T59 FIN-05: a proof answered 503 ${reason || "with no reason"} says its cause`, async ({
    page,
  }) => {
    const api = invoiceApi();
    await signIn(page, api, "accountant");
    await page.goto("/fr/reglements");
    const row = page.locator(`tr[data-payment="${PAY_VALID}"]`);
    api.state.refuseProof = reason
      ? error(503, "PROVIDER_UNAVAILABLE", reason)
      : error(503, "PROVIDER_UNAVAILABLE");
    await row.locator('input[type="file"]').setInputFiles(proofPng(1200));
    await expect(row.getByRole("alert")).toContainText(message);
    await row.locator('input[type="file"]').setInputFiles(proofPng(1200));
    await expect(page.getByText("Le justificatif est ajouté.")).toBeVisible();
  });

test("FIN-05: a payment entered with a file whose upload fails stays saved, and its row offers the upload again", async ({
  page,
}) => {
  const api = invoiceApi();
  const fake = await signIn(page, api, "accountant");
  await page.goto("/fr/reglements?facture=FAC-2026-0000009");
  await expect(page.getByText("Client : Boutique Yasmine.")).toBeVisible();
  await page.getByRole("textbox", { name: "Référence" }).fill("CH-777");
  await page.locator("aside").getByLabel("Mode").selectOption("check");
  await page.locator("aside").locator('input[type="file"]').setInputFiles(proofPng(1200));
  api.state.refuseProof = error(503, "PROVIDER_UNAVAILABLE");
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(
    page.getByText("Le règlement est enregistré, mais son justificatif n'a pas été envoyé"),
  ).toBeVisible();
  const row = page.locator("tr[data-payment]").filter({ hasText: "CH-777" });
  await expect(row).toContainText("Valide");
  await expect(
    row.getByRole("button", { name: "Ajouter le justificatif du règlement CH-777" }),
  ).toBeVisible();
  expect(fake.calls.filter((c) => c.method === "POST" && c.path === "/v1/payments")).toHaveLength(
    1,
  );
  await row.locator('input[type="file"]').setInputFiles(proofPng(1200));
  await expect(page.getByText("Le justificatif est ajouté.")).toBeVisible();
  await expect(
    page
      .locator("tr[data-payment]")
      .filter({ hasText: "CH-777" })
      .getByRole("link", { name: /Télécharger/ }),
  ).toBeVisible();
});

test("A20: the accountant sees the payments of the invoice and the link to enter one; INVOICES and NOTES stay typed", async ({
  page,
}) => {
  const api = invoiceApi();
  const fake = await signIn(page, api, "accountant");
  await page.goto(`/fr/factures/${INV_PARTIAL}`);
  await expect(page.getByRole("heading", { name: "Règlements" })).toBeVisible();
  await expect(page.getByText("VIR-88213")).toBeVisible();
  const asked = fake.calls.filter((c) => c.path === "/v1/payments").at(-1)!;
  expect(new URLSearchParams(asked.search).get("invoice_id")).toBe(INV_PARTIAL);
  await page.getByRole("link", { name: "Enregistrer un règlement reçu" }).click();
  await expect(page).toHaveURL(/\/reglements\?facture=FAC-2026-0000011/);
  await expect(page.getByLabel("Numéro de facture")).toHaveValue("FAC-2026-0000011");
  expect(INVOICES.length).toBeGreaterThan(0);
  expect(NOTES.length).toBeGreaterThan(0);
});

// ---- ESP-05: the PDFs (INV7) --------------------------------------------------------------------------------------------------------

for (const role of [
  "management",
  "operations",
  "customer_service",
  "accountant",
  "admin",
] as const) {
  test(`ESP-05 DR25 the ${role} has the PDF of an invoice, on A20 and on A19`, async ({ page }) => {
    const api = invoiceApi();
    await signIn(page, api, role);
    for (const locale of LOCALES) {
      await page.goto(`/${locale.code}/factures/${INV_UNPAID}`);
      const link = page.getByRole("link", { name: "PDF FAC-2026-0000012" });
      await expect(link).toHaveAttribute(
        "href",
        `/v1/invoices/${INV_UNPAID}/pdf?lang=${locale.code}`,
      );
      await expect(link).toHaveAttribute("download", "");
    }
    await page.goto("/fr/factures");
    await expect(page.getByRole("link", { name: "PDF FAC-2026-0000011" })).toHaveAttribute(
      "href",
      `/v1/invoices/${INV_PARTIAL}/pdf?lang=fr`,
    );
    await expect(page.getByRole("link", { name: /^PDF FAC-/ })).toHaveCount(INVOICES.length);
  });
}

test("ESP-05 DR25: only an issued credit note has a PDF, on A20 and in the credit-note view", async ({
  page,
}) => {
  const api = invoiceApi();
  await signIn(page, api, "management");
  const href = `/v1/credit-notes/${NOTE_ISSUED}/pdf?lang=fr`;
  await page.goto(`/fr/factures/${INV_PAID}`);
  await expect(
    page.locator("[data-credit-note]").getByRole("link", { name: "PDF AV-2026-0000001" }),
  ).toHaveAttribute("href", href);
  // Proposed (first invoice) and approved (second): listed, without a PDF.
  for (const id of [INV_UNPAID, INV_PARTIAL]) {
    await page.goto(`/fr/factures/${id}`);
    await expect(page.locator("[data-credit-note]")).toHaveCount(1);
    await expect(page.locator("[data-credit-note]").getByRole("link")).toHaveCount(0);
  }
  await page.goto("/fr/factures?vue=credit");
  await expect(page.getByRole("row").filter({ hasText: "FAC-2026-" })).toHaveCount(3);
  await expect(page.getByRole("link", { name: /^PDF / })).toHaveCount(1);
  await expect(page.getByRole("link", { name: "PDF AV-2026-0000001" })).toHaveAttribute(
    "href",
    href,
  );
});

test("ESP-05 DR26: the receipt is the accountant's, on the payments of A20 and on the valid rows of A21", async ({
  page,
}) => {
  const api = invoiceApi();
  await signIn(page, api, "accountant");
  const href = `/v1/invoices/${INV_PARTIAL}/receipt?lang=fr`;
  await page.goto(`/fr/factures/${INV_PARTIAL}`);
  await expect(page.getByRole("link", { name: "Reçu FAC-2026-0000011" })).toHaveAttribute(
    "href",
    href,
  );
  await page.goto("/fr/reglements");
  await expect(
    page.locator(`tr[data-payment="${PAY_VALID}"]`).getByRole("link", { name: /^Reçu / }),
  ).toHaveAttribute("href", href);
  await expect(page.locator(`tr[data-payment="${PAY_CANCELED}"]`)).toBeVisible();
  await expect(
    page.locator(`tr[data-payment="${PAY_CANCELED}"]`).getByRole("link", { name: /^Reçu / }),
  ).toHaveCount(0);
});

test("ESP-05 DR26: no receipt without a valid payment, and none for another role", async ({
  page,
}) => {
  const canceled = PAYMENTS.filter((p) => p.status === "canceled");
  await signIn(page, invoiceApi({ payments: canceled }), "accountant");
  await page.goto(`/fr/factures/${INV_PARTIAL}`);
  await expect(page.getByText("CH-004512")).toBeVisible();
  await expect(page.getByRole("link", { name: /^Reçu / })).toHaveCount(0);
  await page.goto("/fr/reglements");
  await expect(page.locator("tr[data-payment]")).toHaveCount(1);
  await expect(page.getByRole("link", { name: /^Reçu / })).toHaveCount(0);

  for (const role of ["management", "operations", "customer_service", "admin"] as const) {
    await page.unroute("**/v1/**");
    await signIn(page, invoiceApi(), role);
    await page.goto(`/fr/factures/${INV_PARTIAL}`);
    await expect(page.getByRole("link", { name: "PDF FAC-2026-0000011" })).toBeVisible();
    await expect(page.getByRole("link", { name: /^Reçu / })).toHaveCount(0);
  }
});

test("ESP-05 DR25: a click on the A20 PDF link starts a download of that address", async ({
  page,
}) => {
  await signIn(page, invoiceApi(), "management");
  await page.goto(`/fr/factures/${INV_UNPAID}`);
  // Chromium does not pass the request of an `<a download>` to page.route, so the fake cannot answer the file: the test stops at the
  // download being started, on the right address, with the page left in place. The bytes and the file name are the API's (INV7 tests).
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "PDF FAC-2026-0000012" }).click(),
  ]);
  const url = new URL(download.url());
  expect(url.pathname + url.search).toBe(`/v1/invoices/${INV_UNPAID}/pdf?lang=fr`);
  await expect(page.locator("main h1")).toContainText("FAC-2026-0000012");
});

for (const [id, kind, label] of [
  ["T43 R505", "travelFee", "Frais de déplacement"],
  ["R504", "retryFee", "Nouvelle tentative de livraison"],
] as const) {
  test(`${id} R601 A20: a ${kind} line has its own label, not the freight or the cancellation one`, async ({
    page,
  }) => {
    const body = detailOf(INVOICES.find((i) => i.id === INV_UNPAID)!);
    body.lines.push({
      order_id: "7d1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c03",
      tracking_number: "FG-D7WS-3KCN",
      kind,
      parcel_index: null,
      service: "express",
      net_millimes: 5000,
      vat_rate: null,
    });
    await signIn(page, invoiceApi(), "management");
    // Registered last, so it answers before the fake API.
    await page.route(`**/v1/invoices/${INV_UNPAID}`, (route) => route.fulfill({ json: body }));
    await page.goto(`/fr/factures/${INV_UNPAID}`);
    const row = page.getByRole("row", { name: /FG-D7WS-3KCN/ });
    await expect(row).toContainText(label);
    await expect(row).not.toContainText("Livraison");
    await expect(row).not.toContainText("annulation");
  });
}

test("FIN-04 R604: an issued credit note shows where it is with TTN on A20, in fr, ar and en at 360 px", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page, invoiceApi(), "accountant");
  const row = page.locator("[data-credit-note]");
  await page.goto(`/fr/factures/${INV_PAID}`);
  await expect(row).toContainText("El Fatoora");
  await expect(row).toContainText("Accepté");
  await expect(row).toContainText("TTN-TEST-AV-0001");
  await checkPage(page, LOCALES[0]);
  await page.goto(`/ar/factures/${INV_PAID}`);
  await expect(row).toContainText("مقبول");
  await checkPage(page, LOCALES[1]);
  await page.goto(`/en/factures/${INV_PAID}`);
  await expect(row).toContainText("Accepted");
  await checkPage(page, LOCALES[2]);
  // not issued yet: nothing to say about TTN
  await page.goto(`/fr/factures/${INV_UNPAID}`);
  await expect(row).toContainText("Retard de livraison");
  await expect(row).not.toContainText("El Fatoora");
});

// ---- A20, a credit note TTN refused (FIN-03, R604) -------------------------------------------------------------------------------

const resends = (calls: { method: string; path: string }[]) =>
  calls.filter((c) => c.method === "POST" && c.path.endsWith("/resend"));
const refusedApi = () => invoiceApi({ notes: [REJECTED_NOTE] });

test("FIN-03 R604 A20: the accountant sends a refused credit note to TTN again, once", async ({
  page,
}) => {
  const api = refusedApi();
  const fake = await signIn(page, api, "accountant");
  await page.goto(`/fr/factures/${INV_PAID}`);
  const row = page.locator("[data-credit-note]");
  await expect(row).toContainText("Refusé");
  await expect(row).toContainText("Code de TTN TTN-E042");
  await expect(row).toContainText("il n'est donc jamais enregistré deux fois");
  const button = row.getByRole("button", { name: "Renvoyer à TTN l'avoir AV-2026-0000003" });
  await expect(button).toHaveText("Renvoyer à TTN");
  await button.click();
  await expect(page.getByText("Avoir remis en file pour TTN.")).toBeVisible();
  await expect(row).toContainText("En attente d'envoi");
  await expect(row).not.toContainText("TTN-E042");
  await expect(row.getByRole("button", { name: /^Renvoyer/ })).toHaveCount(0);
  const posts = resends(fake.calls);
  expect(posts).toHaveLength(1);
  expect(posts[0]!.path).toBe(`/v1/credit-notes/${REJECTED_NOTE.id}/resend`);
  expect(
    fake.calls.find((c) => c.path.endsWith("/resend"))!.headers["idempotency-key"],
  ).toBeTruthy();
  expect(fake.unexpected).toEqual([]);
});

for (const role of ["management", "operations", "customer_service"]) {
  test(`FIN-03 R604 DR25 A20: the ${role} reads TTN's code and has no resend button`, async ({
    page,
  }) => {
    await signIn(page, refusedApi(), role);
    await page.goto(`/fr/factures/${INV_PAID}`);
    const row = page.locator("[data-credit-note]");
    await expect(row).toContainText("Code de TTN TTN-E042");
    await expect(row.getByRole("button", { name: /^Renvoyer/ })).toHaveCount(0);
    await expect(row).not.toContainText("deux fois");
  });
}

test("FIN-03 R604 A20: a refused resend (409) says the state moved, never the server's text", async ({
  page,
}) => {
  const api = refusedApi();
  const fake = await signIn(page, api, "accountant");
  api.state.refuse = error(409, "STATE_CONFLICT", "notRejected");
  await page.goto(`/fr/factures/${INV_PAID}`);
  await page.getByRole("button", { name: /^Renvoyer à TTN/ }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "L'état a changé entre-temps." }),
  ).toBeVisible();
  await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
  await expect(page.getByText("Avoir remis en file pour TTN.")).toHaveCount(0);
  expect(resends(fake.calls)).toHaveLength(1);
});

for (const [locale, label, notice] of [
  [LOCALES[0], /^Renvoyer à TTN/, "Avoir remis en file pour TTN."],
  [LOCALES[1], /^إعادة الإرسال إلى TTN/, "أُعيد وضع إشعار الدائن في قائمة الإرسال إلى TTN."],
] as const) {
  test(`FIN-03 R604 A20 in ${locale.code} at 360 px: a refused credit note, then sent again: no horizontal scroll, axe`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await signIn(page, refusedApi(), "accountant");
    await page.goto(`/${locale.code}/factures/${INV_PAID}`);
    const button = page.getByRole("button", { name: label });
    await expect(button).toBeVisible();
    await checkPage(page, locale);
    await button.click();
    await expect(page.getByText(notice)).toBeVisible();
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    await checkPage(page, locale);
  });
}

// ---- A19, RA17: columns, chips, totals and export ------------------------------------------------------------------------------------

const RA17 = "FIN-03 FIN-07 DR25 RA17";
const rowOf = (page: Page, number: string) => page.getByRole("row").filter({ hasText: number });
const invoiceRows = (page: Page) => page.getByRole("row").filter({ hasText: "FAC-2026-" });
/** Text with every kind of space as a plain one (amounts and dates carry no-break spaces). */
const plain = (text: string) => text.replace(/\s+/g, " ").trim();

async function openRa17(
  page: Page,
  { role = "accountant", path = "/fr/factures", ...init }: Ra17Init = {},
) {
  const api = invoiceApi({ invoices: RA17_INVOICES, ...init });
  const fake = await signIn(page, api, role);
  await page.clock.setFixedTime(RA17_NOW);
  await page.goto(path);
  return { api, fake };
}
type Ra17Init = { role?: Role; path?: string; pageSize?: number };

test(`${RA17} columns: customer, due date, days late, badges, and a dash for a field the API does not send`, async ({
  page,
}) => {
  await openRa17(page);
  await expect(page.getByRole("columnheader")).toHaveText([
    "Numéro",
    "Client",
    "Date",
    "Échéance",
    "Montant TTC",
    "Reste dû",
    "Règlement",
    "El Fatoora",
    "Action",
  ]);
  const late = rowOf(page, "FAC-2026-0000912");
  await expect(late).toContainText("Boutique Nour");
  await expect(late).toContainText("Dépassée de 34 j");
  await expect(late.getByText("En retard", { exact: true })).toBeVisible();
  await expect(late.getByText("À régler")).toHaveCount(0);
  await expect(late.getByText("Acceptée")).toBeVisible();
  const partial = rowOf(page, "FAC-2026-0001127");
  await expect(partial.getByText("Partielle")).toBeVisible();
  await expect(partial.getByText("En retard", { exact: true })).toBeVisible();
  await expect(partial).toContainText("Dépassée de 1 j");
  await expect(partial.getByText("Refusée")).toBeVisible();
  const queued = rowOf(page, "FAC-2026-0001290");
  await expect(queued.getByText("En attente", { exact: true })).toBeVisible();
  await expect(queued.getByText("À régler")).toBeVisible();
  await expect(queued).not.toContainText("Dépassée");
  // No due date: a dash, never a guess.
  await expect(rowOf(page, "FAC-2026-0001284").getByRole("cell").nth(3)).toContainText("–");
  // A20 says it too.
  await page.goto(`/fr/factures/${INV_PARTIAL}`);
  await expect(page.locator("main h1")).toContainText("FAC-2026-0001127");
  await expect(page.getByText("En retard", { exact: true })).toBeVisible();
  await expect(page.getByText("Partielle", { exact: true })).toBeVisible();
});

test(`${RA17} a row from an API without the new fields shows dashes and no late badge`, async ({
  page,
}) => {
  await signIn(page, invoiceApi(), "accountant");
  await page.goto("/fr/factures");
  const cells = rowOf(page, "FAC-2026-0000012").getByRole("cell");
  for (const column of [1, 3, 7]) await expect(cells.nth(column)).toContainText("–");
  await expect(cells.nth(6)).toContainText("À régler");
});

test(`${RA17} the new chips send their query, keep it after a reload and show their counts`, async ({
  page,
}) => {
  const { fake } = await openRa17(page);
  const lastQuery = () =>
    new URLSearchParams(fake.calls.filter((c) => c.path === "/v1/invoices").at(-1)!.search);
  for (const [chip, vue, key, value, rows] of [
    ["En attente TTN (2)", "ttn", "el_fatoora_status", "queued", 1],
    ["Refusées TTN (1)", "ttnRefused", "el_fatoora_status", "rejected", 1],
    ["En retard (7)", "late", "overdue", "true", 2],
  ] as const) {
    await page.getByRole("button", { name: chip }).click();
    await expect(page).toHaveURL(new RegExp(`vue=${vue}$`));
    await expect(invoiceRows(page)).toHaveCount(rows);
    expect(lastQuery().getAll(key)).toEqual([value]);
    await page.reload();
    await expect(page.getByRole("button", { name: chip, pressed: true })).toBeVisible();
    await expect(invoiceRows(page)).toHaveCount(rows);
    expect(lastQuery().getAll(key)).toEqual([value]);
  }
  expect(fake.unexpected).toEqual([]);
});

test(`${RA17} "Refusées TTN" is shown only when there is one, or when it is the current view`, async ({
  page,
}) => {
  const api = invoiceApi();
  api.state.totals.el_fatoora.rejected = 0;
  await signIn(page, api, "accountant");
  await page.goto("/fr/factures");
  await expect(page.getByRole("button", { name: "En attente TTN (2)" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Refusées TTN/ })).toHaveCount(0);
  await expect(page.getByText(/refusée/)).toHaveCount(0);
  await page.goto("/fr/factures?vue=ttnRefused");
  await expect(page.getByRole("button", { name: "Refusées TTN (0)", pressed: true })).toBeVisible();
});

test(`${RA17} the four tiles show the totals, and their details lead to the chips`, async ({
  page,
}) => {
  await openRa17(page);
  const tiles = page.getByRole("group", { name: "Totaux des factures" });
  await expect(tiles).not.toHaveAttribute("aria-busy", "true");
  const text = plain(await tiles.innerText());
  for (const part of [
    "Facturé ce mois",
    "48 620,000 TND",
    "31 factures",
    "En retard",
    "3 420,000 TND",
    "7 factures",
    "À recevoir",
    "11 208,500 TND",
    "19 factures",
    "El Fatoora",
    "envois en attente de TTN",
    "1 refusée",
  ])
    expect(text).toContain(part);
  await tiles.getByRole("link", { name: "7 factures" }).click();
  await expect(page).toHaveURL(/vue=late$/);
  await tiles.getByRole("link", { name: "envois en attente de TTN" }).click();
  await expect(page).toHaveURL(/vue=ttn$/);
  await tiles.getByRole("link", { name: "1 refusée" }).click();
  await expect(page).toHaveURL(/vue=ttnRefused$/);
});

test(`${RA17} when the totals cannot be read the list still works, and Retry brings the tiles`, async ({
  page,
}) => {
  const api = invoiceApi();
  api.state.totalsFail = true;
  await signIn(page, api, "accountant");
  await page.goto("/fr/factures");
  await expect(page.getByText("Impossible de charger les totaux.")).toBeVisible();
  await expect(invoiceRows(page)).toHaveCount(4);
  await expect(page.getByRole("button", { name: "En retard", exact: true })).toBeVisible();
  await expect(page.getByRole("group", { name: "Totaux des factures" })).toHaveCount(0);
  api.state.totalsFail = false;
  await page.getByRole("button", { name: "Réessayer" }).click();
  await expect(page.getByRole("group", { name: "Totaux des factures" })).toContainText("31");
  await expect(page.getByRole("button", { name: "En retard (7)" })).toBeVisible();
});

test(`${RA17} the accountant downloads every page of the filter, with the values the rows show`, async ({
  page,
}) => {
  const { fake } = await openRa17(page, { pageSize: 2 });
  await expect(invoiceRows(page)).toHaveCount(2);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Exporter" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("gofast-factures-2026-12-04.csv");
  const text = await readFile((await file.path())!, "utf8");
  expect(text.startsWith("\uFEFF")).toBe(true);
  const lines = text.slice(1, -2).split("\r\n");
  expect(lines[0]).toBe(
    "Numéro;Client;Date;Échéance;Jours de retard;Montant TTC (millimes);Montant TTC;Reste dû (millimes);Reste dû;Règlement;El Fatoora",
  );
  expect(lines.slice(1).map((line) => line.split(";")[0])).toEqual(
    RA17_INVOICES.map((i) => i.number),
  );
  expect(plain(lines[3]!)).toBe(
    "FAC-2026-0000912;Boutique Nour;2026-10-01;2026-10-31;34;1180000;1 180,000 TND;1180000;1 180,000 TND;En retard;Acceptée",
  );
  expect(plain(lines[4]!)).toContain(";Partielle / En retard;Refusée");
  const asked = fake.calls.filter(
    (c) => c.path === "/v1/invoices" && c.search.includes("limit=100"),
  );
  expect(asked.map((c) => new URLSearchParams(c.search).get("cursor"))).toEqual([null, "2"]);
  // The same values as on screen, once every row is shown.
  await page.getByRole("button", { name: "Afficher plus" }).click();
  await expect(invoiceRows(page)).toHaveCount(4);
  for (const line of lines.slice(1)) {
    const [number, customer] = line.split(";");
    const shown = plain(await rowOf(page, number!).innerText());
    expect(shown).toContain(customer!);
    for (const amount of plain(line).matchAll(/(?<=;)([^;]+ TND)(?=;)/g))
      expect(shown).toContain(amount[1]!);
  }
});

test(`${RA17} a failed page downloads nothing and says so`, async ({ page }) => {
  await openRa17(page);
  await expect(invoiceRows(page)).toHaveCount(4);
  await page.route("**/v1/invoices?*limit=100*", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: "{}" }),
  );
  let downloads = 0;
  page.on("download", () => downloads++);
  await page.getByRole("button", { name: "Exporter" }).click();
  await expect(page.getByText("L'export a échoué. Aucun fichier n'a été créé.")).toBeVisible();
  expect(downloads).toBe(0);
});

test(`${RA17} an export stopped at the cap downloads what it read and says it is cut`, async ({
  page,
}) => {
  await openRa17(page);
  await expect(invoiceRows(page)).toHaveCount(4);
  // Every page names a next one: the export stops at its cap of 50 pages.
  await page.route("**/v1/invoices?*limit=100*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ items: [RA17_INVOICES[0]], next_cursor: "again" }),
    }),
  );
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Exporter" }).click();
  const csv = await readFile(await (await download).path(), "utf8");
  expect(parseCsv(csv)).toHaveLength(1 + 50);
  await expect(page.getByText("Export limité aux 5000 premières factures.")).toBeVisible();
});

test(`${RA17} a 401 during the export sends the person to sign-in, with no file`, async ({
  page,
}) => {
  const { fake } = await openRa17(page);
  await expect(invoiceRows(page)).toHaveCount(4);
  let downloads = 0;
  page.on("download", () => downloads++);
  await page.route("**/v1/invoices?*limit=100*", (route) => {
    fake.me = null; // the session ended: GET /v1/me says 401 from now on
    return route.fulfill({ status: 401, contentType: "application/json", body: "{}" });
  });
  await page.getByRole("button", { name: "Exporter" }).click();
  await expect(page).toHaveURL(/\/fr\/connexion/);
  expect(downloads).toBe(0);
});

test(`${RA17} the export follows the views: off on Brouillons, Avoirs and an empty list`, async ({
  page,
}) => {
  await openRa17(page);
  const button = page.getByRole("button", { name: "Exporter" });
  for (const vue of ["", "?vue=ttn", "?vue=ttnRefused", "?vue=late", "?vue=unpaid", "?vue=paid"]) {
    await page.goto(`/fr/factures${vue}`);
    await expect(button).toBeEnabled();
  }
  for (const vue of ["?vue=draft", "?vue=credit", "?numero=FAC-2026-9999999"]) {
    await page.goto(`/fr/factures${vue}`);
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    await expect(button).toBeDisabled();
  }
});

test(`${RA17} DR02 customer service reads the list, not the company totals: no tile, no count, no call`, async ({
  page,
}) => {
  const { fake } = await openRa17(page, { role: "customer_service" });
  await expect(invoiceRows(page)).toHaveCount(4);
  await expect(page.getByRole("button", { name: "En retard", exact: true })).toBeVisible();
  await expect(page.getByRole("group", { name: "Totaux des factures" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Exporter" })).toHaveCount(0);
  expect(fake.calls.filter((c) => c.path === "/v1/invoice-totals")).toEqual([]);
});

for (const role of ["management", "operations", "admin"] as const) {
  test(`${RA17} the ${role} reads the list and the totals but has no Exporter button`, async ({
    page,
  }) => {
    await openRa17(page, { role });
    await expect(invoiceRows(page)).toHaveCount(4);
    await expect(page.getByRole("group", { name: "Totaux des factures" })).toContainText("31");
    await expect(page.getByRole("button", { name: "Exporter" })).toHaveCount(0);
  });
}

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`${RA17} an 80-character name in ${locale.code} at ${viewport.width}px: two lines, full name in the title, no sideways scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await openRa17(page, { path: `/${locale.code}/factures` });
      const name = page.getByTitle(LONG_NAME);
      await expect(name).toBeVisible();
      // A Latin name keeps its own direction, so the ellipsis falls at its end in Arabic too.
      await expect(name).toHaveCSS("direction", "ltr");
      // Names line up with their column: at 1440 the short Latin ones start where the long one starts, on the side the page reads from.
      if (viewport.width === 1440) {
        const edge = async (el: Locator) => {
          const b = (await el.boundingBox())!;
          return locale.code === "ar" ? b.x + b.width : b.x;
        };
        const short = page.getByTitle("Boutique Nour");
        expect(Math.abs((await edge(short)) - (await edge(name)))).toBeLessThanOrEqual(1);
      }
      await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
      const box = (await name.boundingBox())!;
      const line = await name.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
      expect(box.height).toBeLessThanOrEqual(line * 2 + 1);
      await checkPage(page, locale);
      if (viewport.width === 1440)
        expect(
          await page
            .locator("table")
            .evaluate((t) => t.parentElement!.scrollWidth - t.parentElement!.clientWidth),
          "the table scrolls sideways",
        ).toBeLessThanOrEqual(0);
    });
  }
}

test(`${RA17} A19 screenshots`, async ({ browser }) => {
  const shots = process.env.SHOTS_DIR ?? "test-results/shots";
  for (const [name, path, width, height] of [
    ["A19-fr", "/fr/factures", 1440, 900],
    ["A19-ar", "/ar/factures", 1440, 900],
    ["A19-late-fr", "/fr/factures?vue=late", 1440, 900],
    ["A19-phone-fr", "/fr/factures", 360, 800],
    ["A19-phone-ar", "/ar/factures", 360, 800],
  ] as const) {
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    await openRa17(page, { path });
    await expect(page.getByText("FAC-2026-0000912")).toBeVisible();
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });
    await context.close();
  }
});

// ---- FIN-07: the automatic reminders on A20 ----------------------------------------------------------------------------------------

const DUE_INVOICES = INVOICES.map((i) =>
  i.id === INV_UNPAID ? { ...i, due_on: "2026-12-01", overdue: true } : i,
);
const reminderRows = (page: Page) => page.locator("main [data-reminder]");

const REMINDER_TEXTS = [
  {
    locale: LOCALES[0],
    title: "Relances",
    rows: [
      ["Jour de l'échéance", "Envoi : 2 e-mails et 1 SMS"],
      ["15 jours après l'échéance", "Envoi : 1 e-mail", "2 messages n'ont pas pu partir."],
      ["30 jours après l'échéance", "3 messages n'ont pas pu partir."],
    ],
  },
  {
    locale: LOCALES[1],
    title: "التذكيرات",
    rows: [
      ["يوم الاستحقاق", "المُرسَل: رسالتان إلكترونيتان ورسالة قصيرة واحدة"],
      ["بعد 15 يومًا من الاستحقاق", "المُرسَل: رسالة إلكترونية واحدة", "تعذّر إرسال رسالتين."],
      ["بعد 30 يومًا من الاستحقاق", "تعذّر إرسال 3 رسائل."],
    ],
  },
  {
    locale: LOCALES[2],
    title: "Reminders",
    rows: [
      ["Due date", "Sent: 2 emails and 1 SMS"],
      ["15 days after the due date", "Sent: 1 email", "2 messages could not be sent."],
      ["30 days after the due date", "3 messages could not be sent."],
    ],
  },
] as const;

for (const { locale, title, rows } of REMINDER_TEXTS) {
  for (const viewport of VIEWPORTS) {
    test(`FIN-07 A20 reminders in ${locale.code} at ${viewport.width}px: one row per step, failures, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const api = invoiceApi({ invoices: DUE_INVOICES, reminders: { [INV_UNPAID]: REMINDERS } });
      const fake = await signIn(page, api, "accountant");
      await page.goto(`/${locale.code}/factures/${INV_UNPAID}`);
      await expect(page.getByRole("heading", { name: title })).toBeVisible();
      await expect(reminderRows(page)).toHaveCount(3);
      for (const [index, texts] of rows.entries())
        for (const text of texts) await expect(reminderRows(page).nth(index)).toContainText(text);
      // A step that sent nothing shows no SMS or e-mail count, one that sent only e-mails no SMS.
      await expect(reminderRows(page).nth(1)).not.toContainText(/SMS|قصيرة/);
      await expect(reminderRows(page).nth(2)).not.toContainText(/Envoi :|المُرسَل|Sent:/);
      await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
      await checkPage(page, locale);
      if (viewport.width === 1440 || locale.code === "fr")
        await page.screenshot({
          path: `${process.env.SHOTS_DIR ?? "test-results/shots"}/A20-relances-${viewport.width}-${locale.code}.png`,
          fullPage: true,
        });
      expect(fake.unexpected).toEqual([]);
    });
  }
}

for (const [name, id, invoices, reminders, expected] of [
  ["no `reminders` field", INV_UNPAID, DUE_INVOICES, undefined, "none"],
  ["none sent yet, due and unpaid", INV_UNPAID, DUE_INVOICES, [], "empty"],
  ["none sent, no due date", INV_UNPAID, INVOICES, [], "none"],
  ["none sent, paid", INV_PAID, INVOICES.map((i) => ({ ...i, due_on: "2026-12-01" })), [], "none"],
  ["paid with past reminders", INV_PAID, INVOICES, REMINDERS, "rows"],
] as const) {
  test(`FIN-07 A20 reminders card: ${name}`, async ({ page }) => {
    const api = invoiceApi({
      invoices: [...invoices],
      reminders: reminders ? { [id]: [...reminders] } : {},
    });
    await signIn(page, api, "accountant");
    await page.goto(`/fr/factures/${id}`);
    await expect(page.getByRole("heading", { name: "Avoirs" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Relances" })).toHaveCount(
      expected === "none" ? 0 : 1,
    );
    await expect(page.getByText("Aucune relance envoyée pour le moment.")).toHaveCount(
      expected === "empty" ? 1 : 0,
    );
    await expect(reminderRows(page)).toHaveCount(expected === "rows" ? 3 : 0);
  });
}

// ---- ZA1 (R606, R608, DR26): refunds of an issued credit note on A20 ---------------------------------------------------------------

/** INV_PAID paid in full by transfer, with a credit note of 3,000 TND at the step `status`. */
const REFUND_NUMBER = "AV-2026-0000002";
function refundApi(status: "approved" | "issued" = "issued") {
  return invoiceApi({
    notes: [
      note({
        id: NOTE_ISSUED,
        status,
        invoice_id: INV_PAID,
        invoice_number: "FAC-2026-0000010",
        total_millimes: 3000,
        proposed_by: "acc-customer_service",
        approved_by: "acc-operations",
        approved_at: "2026-10-30T09:00:00Z",
        ...(status === "issued"
          ? { number: REFUND_NUMBER, issued_at: "2026-10-31T09:00:00Z" }
          : {}),
      }),
    ],
    payments: [
      payment({
        id: PAY_VALID,
        method: "transfer",
        invoice_id: INV_PAID,
        invoice_number: "FAC-2026-0000010",
        amount_millimes: 9520,
      }),
    ],
  });
}
const PAID_URL = `/fr/factures/${INV_PAID}`;
const refundsCard = (page: Page) => page.locator("main [data-refunds]");
const refundDialog = (page: Page) => page.getByRole("dialog");
const refundPosts = (fake: Awaited<ReturnType<typeof signIn>>) =>
  fake.calls.filter((c) => c.method === "POST" && c.path === "/v1/refunds");
const openRefund = async (page: Page) => {
  await page.getByRole("button", { name: `Rembourser l'avoir ${REFUND_NUMBER}` }).click();
  await expect(refundDialog(page)).toBeVisible();
};
const saveRefund = (page: Page) =>
  refundDialog(page).getByRole("button", { name: "Enregistrer le remboursement" }).click();

test("R606 R608 DR26 A20: the accountant issues a note on a paid invoice, then records the refund, without a reload", async ({
  page,
}) => {
  const api = refundApi("approved");
  const fake = await signIn(page, api, "accountant");
  await page.goto(PAID_URL);
  await expect(page.locator("[data-credit-note]")).toContainText("À émettre");
  await expect(page.getByRole("heading", { name: "Règlements" })).toBeVisible();
  await expect(refundsCard(page)).toHaveCount(0);
  await page.getByRole("button", { name: /^Émettre l'avoir/ }).click();
  const card = refundsCard(page);
  await expect(card).toContainText(/Peut être remboursé : 3,000\sTND/);
  await expect(card).toContainText("Aucun remboursement.");

  await openRefund(page);
  const dialog = refundDialog(page);
  await expect(dialog).toContainText("ne peut être ni modifié ni annulé");
  await expect(dialog).toContainText(/Au plus 3,000\sTND/);
  await expect(dialog.getByLabel("Montant (TND)")).toHaveValue("3,000");
  await expect(dialog.getByLabel("Date du remboursement")).toHaveValue(today());
  await dialog.getByLabel("Mode").selectOption("check");
  await dialog.getByLabel("Référence").fill("  CH-556  ");
  // Enter in a field neither closes the dialog nor loses the typing.
  await dialog.getByLabel("Référence").press("Enter");
  await expect(dialog.getByLabel("Référence")).toHaveValue("  CH-556  ");
  await saveRefund(page);

  await expect(dialog).toBeHidden();
  await expect(card.getByText("Le remboursement est enregistré.")).toBeVisible();
  const row = card.locator("[data-refund]");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Chèque");
  await expect(row).toContainText("CH-556");
  await expect(row).toContainText(/3,000\sTND/);
  await expect(row).toContainText(`Avoir ${REFUND_NUMBER}`);
  await expect(row).toContainText("Sana B.");
  await expect(row).toContainText(
    new Intl.DateTimeFormat("fr-TN", { dateStyle: "long", timeZone: "UTC" }).format(
      new Date(`${today()}T00:00:00Z`),
    ),
  );
  await expect(card.getByRole("button", { name: /^Rembourser/ })).toHaveCount(0);
  await expect(card).toContainText("Il n'y a rien à rembourser.");
  // The invoice was read again: still paid, nothing due.
  await expect(page.locator("main h1").locator("..")).toContainText("Réglée");
  await expect(page.locator("dl").filter({ hasText: "Total TTC" })).toContainText(/0,000\sTND/);
  const posts = refundPosts(fake);
  expect(posts).toHaveLength(1);
  expect(posts[0]!.headers["idempotency-key"]).toBeTruthy();
  expect(posts[0]!.body).toEqual({
    credit_note_id: NOTE_ISSUED,
    amount_millimes: 3000,
    method: "check",
    reference: "CH-556",
    refunded_on: today(),
  });
});

test("R606 R202 A20: the answer of a saved refund is lost, the dialog stays and the retry sends the same key", async ({
  page,
}) => {
  const api = refundApi();
  const fake = await signIn(page, api, "accountant");
  const keys: string[] = [];
  await page.route("**/v1/refunds", async (route) => {
    const request = route.request();
    keys.push(request.headers()["idempotency-key"]!);
    if (keys.length === 2) return route.fulfill({ status: 503, body: "" });
    if (keys.length > 2) return route.fallback();
    // The fake saves the refund, and the answer never arrives.
    api.handler({
      method: "POST",
      path: "/v1/refunds",
      search: "",
      body: request.postDataJSON(),
      headers: request.headers(),
    });
    return route.abort();
  });
  await page.goto(PAID_URL);
  await openRefund(page);
  const dialog = refundDialog(page);
  await dialog.getByLabel("Référence").fill("VIR-700");
  await saveRefund(page);
  await expect(dialog.getByRole("alert")).toContainText(
    "le remboursement est peut-être enregistré",
  );
  // Read again behind the dialog: the refund shows and its row is gone, the dialog keeps its values.
  await expect(refundsCard(page).locator("[data-refund]")).toHaveCount(1);
  await expect(page.locator("[data-refundable]")).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Montant (TND)")).toHaveValue("3,000");
  await expect(dialog.getByLabel("Référence")).toHaveValue("VIR-700");
  // A proxy without its API answers 503: still nothing known, the key and the values stay.
  await saveRefund(page);
  await expect.poll(() => keys.length).toBe(2);
  await expect(dialog.getByRole("alert")).toContainText(
    "le remboursement est peut-être enregistré",
  );
  // A refund cannot be canceled: nothing can be changed into a second one, and the figure is still the one of the opening.
  for (const label of ["Montant (TND)", "Mode", "Date du remboursement", "Référence"])
    await expect(dialog.getByLabel(label)).toBeDisabled();
  await expect(dialog).toContainText(/Au plus 3,000\sTND/);
  await saveRefund(page);
  await expect(dialog).toBeHidden();
  await expect(refundsCard(page).getByText("Le remboursement est enregistré.")).toBeVisible();
  await expect(refundsCard(page).locator(":focus")).toContainText(
    "Le remboursement est enregistré.",
  );
  await expect(refundsCard(page).locator("[data-refund]")).toHaveCount(1);
  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(1);
  expect(api.state.refunds).toHaveLength(1);
  // Only the retry reached the recorded fake: the first one was answered here.
  expect(refundPosts(fake)).toHaveLength(1);
});

test("R606 R202 A20: after a cut answer, closing reads the refunds again, and a failed read offers no refund", async ({
  page,
}) => {
  await signIn(page, refundApi(), "accountant");
  await page.goto(PAID_URL);
  await openRefund(page);
  let down = true;
  await page.route(/\/refunds$/, (route) => (down ? route.abort() : route.fallback()));
  const dialog = refundDialog(page);
  await dialog.getByLabel("Référence").fill("VIR-702");
  await saveRefund(page);
  await expect(dialog.getByRole("alert")).toContainText("peut-être enregistré");
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await expect(refundsCard(page)).toContainText("Les remboursements n'ont pas pu être chargés.");
  await expect(refundsCard(page).getByRole("heading", { name: "Remboursements" })).toBeFocused();
  await expect(page.locator("[data-refundable]")).toHaveCount(0);
  down = false;
  await refundsCard(page).getByRole("button", { name: "Réessayer" }).click();
  await openRefund(page);
  await expect(dialog.getByLabel("Référence")).toBeEnabled();
  await expect(dialog.getByLabel("Référence")).toHaveValue("");
});

test("R606 A20: a colleague refunds first, the refusal comes with what is left now", async ({
  page,
}) => {
  const api = refundApi();
  await signIn(page, api, "accountant");
  await page.goto(PAID_URL);
  await openRefund(page);
  const dialog = refundDialog(page);
  api.state.refunds.push(...partlyRefunded("VIR-COLL").state.refunds);
  await dialog.getByLabel("Référence").fill("VIR-703");
  await saveRefund(page);
  await expect(dialog.getByRole("alert")).toHaveText(
    "Le montant dépasse ce qui peut être remboursé.",
  );
  await expect(dialog).toContainText(/Au plus 2,000\sTND/);
  await expect(dialog.getByLabel("Montant (TND)")).toBeEnabled();
});

test("R606 R608 A20: an empty reference, a future date and a zero amount stay in the dialog; exceedsRefundable is translated", async ({
  page,
}) => {
  const api = refundApi();
  const fake = await signIn(page, api, "accountant");
  await page.goto(PAID_URL);
  await openRefund(page);
  const dialog = refundDialog(page);
  const reference = dialog.getByLabel("Référence");
  await expect(reference).toHaveAttribute("maxlength", "64");
  await saveRefund(page);
  await expect(dialog).toContainText("La référence est obligatoire.");
  await reference.fill("VIR-701");
  await dialog.getByLabel("Date du remboursement").fill("2999-01-01");
  await saveRefund(page);
  await expect(dialog).toContainText("Choisissez une date qui n'est pas dans le futur.");
  await dialog.getByLabel("Date du remboursement").fill(today());
  await dialog.getByLabel("Montant (TND)").fill("0");
  await saveRefund(page);
  await expect(dialog).toContainText("Saisissez un montant supérieur à zéro");
  expect(refundPosts(fake)).toEqual([]);
  // More than what is left: the API says so, nothing typed is lost.
  await dialog.getByLabel("Montant (TND)").fill("3,001");
  await saveRefund(page);
  await expect(dialog.getByRole("alert")).toHaveText(
    "Le montant dépasse ce qui peut être remboursé.",
  );
  await expect(dialog.getByLabel("Montant (TND)")).toHaveValue("3,001");
  await expect(reference).toHaveValue("VIR-701");
  expect(refundPosts(fake)).toHaveLength(1);
  expect(api.state.refunds).toEqual([]);
  // Closed and opened again: fresh values.
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await openRefund(page);
  await expect(dialog.getByLabel("Montant (TND)")).toHaveValue("3,000");
  await expect(reference).toHaveValue("");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

test("R606 A20: an issued note on an unpaid invoice has nothing to refund", async ({ page }) => {
  const api = invoiceApi({
    notes: [
      note({ id: NOTE_ISSUED, status: "issued", number: REFUND_NUMBER, total_millimes: 3000 }),
    ],
  });
  await signIn(page, api, "accountant");
  await page.goto(`/fr/factures/${INV_UNPAID}`);
  await expect(refundsCard(page)).toContainText("Il n'y a rien à rembourser.");
  await expect(refundsCard(page).getByRole("button")).toHaveCount(0);
});

test("R606 A20: a failed read of the refunds says so and Réessayer reads again", async ({
  page,
}) => {
  const api = refundApi();
  await signIn(page, api, "accountant");
  let fail = true;
  await page.route("**/v1/invoices/*/refunds", (route) =>
    fail ? route.abort() : route.fallback(),
  );
  await page.goto(PAID_URL);
  await expect(refundsCard(page)).toContainText("Les remboursements n'ont pas pu être chargés.");
  fail = false;
  await refundsCard(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(refundsCard(page)).toContainText(REFUND_NUMBER);
});

for (const role of ["management", "operations", "customer_service", "admin"] as const) {
  test(`DR26 R606 A20: the ${role} has no refunds card and never asks for them`, async ({
    page,
  }) => {
    const api = refundApi();
    const fake = await signIn(page, api, role);
    await page.goto(PAID_URL);
    await expect(page.locator("[data-credit-note]")).toContainText(REFUND_NUMBER);
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    await expect(refundsCard(page)).toHaveCount(0);
    expect(fake.calls.filter((c) => c.path.includes("refunds"))).toEqual([]);
  });
}

const REFUND_UI = [
  { locale: LOCALES[0], open: /^Rembourser l'avoir/, save: "Enregistrer le remboursement" },
  { locale: LOCALES[1], open: /^استرجاع المبلغ للإشعار/, save: "تسجيل الاسترجاع" },
] as const;
const LONG_REFERENCE = "VIR-2026-000000000000000000000000000000000000000000000000000001";

/** A refund of 1,000 TND already made, so the page has both the row to refund and the list. */
function partlyRefunded(reference = LONG_REFERENCE) {
  const api = refundApi();
  api.state.refunds.push({
    id: "ab1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0901",
    credit_note_id: NOTE_ISSUED,
    credit_note_number: REFUND_NUMBER,
    invoice_id: INV_PAID,
    invoice_number: "FAC-2026-0000010",
    amount_millimes: 1000,
    method: "transfer",
    reference,
    refunded_on: "2026-11-02",
    entered_by: { id: "acc-accountant", name: "Sana B." },
    entered_at: "2026-11-02T10:00:00Z",
  });
  return api;
}

for (const { locale, open, save } of REFUND_UI) {
  for (const viewport of VIEWPORTS) {
    test(`R606 DR26 A20 refunds in ${locale.code} at ${viewport.width}px: list and dialog, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await signIn(page, partlyRefunded(), "accountant");
      await page.goto(`/${locale.code}/factures/${INV_PAID}`);
      await expect(refundsCard(page).locator("[data-refund]")).toContainText(LONG_REFERENCE);
      await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
      await checkPage(page, locale);
      await refundsCard(page).getByRole("button", { name: open }).click();
      // An empty reference, so the error text is checked too.
      await refundDialog(page).getByRole("button", { name: save }).click();
      await expect(refundDialog(page).locator('[aria-invalid="true"]')).toHaveCount(1);
      await checkPage(page, locale);
    });
  }
}

test("R606 A20 refunds screenshots", async ({ browser }) => {
  const shots = process.env.SHOTS_DIR ?? "test-results/shots";
  for (const { locale, open } of REFUND_UI) {
    for (const scheme of ["light", "dark"] as const) {
      for (const width of [1440, 360]) {
        const context = await browser.newContext({
          viewport: { width, height: width === 360 ? 800 : 900 },
          deviceScaleFactor: 2,
          colorScheme: scheme,
        });
        const page = await context.newPage();
        await signIn(page, partlyRefunded("VIR-90412"), "accountant");
        await page.goto(`/${locale.code}/factures/${INV_PAID}`);
        await expect(refundsCard(page).locator("[data-refund]")).toBeVisible();
        await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
        const name = `A20-refunds-${locale.code}-${scheme}-${width}`;
        await page.screenshot({ path: `${shots}/${name}-page.png`, fullPage: true });
        await refundsCard(page).getByRole("button", { name: open }).click();
        await expect(refundDialog(page)).toBeVisible();
        await page.screenshot({ path: `${shots}/${name}-dialog.png` });
        await context.close();
      }
    }
  }
});

// ZB5 FIN-03 R604: the tries of the sending to TTN, on the invoice card and on each credit note of A20.
const ZB5 = "ZB5 FIN-03 R604";
const NEXT = "2026-12-12T08:30:00Z"; // 09 h 30 in Africa/Tunis
type Sending = NonNullable<InvoiceDetail["el_fatoora_sending"]>;
const sendingOf = (attempts: number, next: string | null = null, code: string | null = null) => ({
  attempts,
  next_attempt_at: next,
  reject_code: code,
});
const fatooraOf = (status: ElFatoora["status"]) => ({
  status,
  ttn_reference: status === "accepted" ? "TTN-77120" : null,
  qr_payload: null,
  accepted_at: status === "accepted" ? "2026-12-11T08:00:00Z" : null,
});
/** A20 of the paid invoice with this El Fatoora state and, when given, these credit notes. */
async function openSending(
  page: Page,
  status: ElFatoora["status"],
  sending: Sending | null | undefined,
  notes: CreditNote[] = [],
  locale = "fr",
) {
  await onToday(page);
  const api = invoiceApi({ notes });
  const found = INVOICES.find((i) => i.id === INV_PAID)!;
  await fakeApi(page, {
    me: me("accountant", { name: "Sana B." }),
    handlers: [
      (call) =>
        call.method === "GET" && call.path === `/v1/invoices/${INV_PAID}`
          ? {
              status: 200,
              body: {
                ...detailOf(found),
                el_fatoora: fatooraOf(status),
                ...(sending === undefined ? {} : { el_fatoora_sending: sending }),
              },
            }
          : undefined,
      api.handler,
    ],
  });
  await page.goto(`/${locale}/factures/${INV_PAID}`);
  await expect(page.locator("main h1")).toBeVisible();
}
const fatooraCard = (page: Page) =>
  page.locator("main h2", { hasText: /^El Fatoora$/ }).locator("xpath=../..");
const valueOf = (card: Locator, term: string) =>
  card.locator("dt", { hasText: term }).locator("xpath=following-sibling::dd[1]");
const NO_TRY = "Aucune tentative d'envoi pour l'instant.";

test(`${ZB5} a queued invoice gives its tries and the next one, in Tunis time`, async ({
  page,
}) => {
  await openSending(page, "queued", sendingOf(3, NEXT));
  const card = fatooraCard(page);
  await expect(valueOf(card, "Tentatives")).toHaveText("3");
  await expect(valueOf(card, "Tentatives").locator('[dir="ltr"]')).toHaveText("3");
  await expect(valueOf(card, "Prochaine tentative")).toContainText("12 décembre 2026");
  await expect(valueOf(card, "Prochaine tentative")).toContainText("09 h 30");
  await expect(card).not.toContainText(NO_TRY);
});

test(`${ZB5} queued with no try yet says so`, async ({ page }) => {
  await openSending(page, "queued", sendingOf(0));
  await expect(fatooraCard(page)).toContainText(NO_TRY);
  await expect(fatooraCard(page)).not.toContainText("Tentatives");
  await expect(fatooraCard(page)).not.toContainText("Prochaine tentative");
});

test(`${ZB5} accepted after two tries has no next one`, async ({ page }) => {
  await openSending(page, "accepted", sendingOf(2));
  await expect(valueOf(fatooraCard(page), "Tentatives")).toHaveText("2");
  await expect(fatooraCard(page)).toContainText("TTN-77120");
  await expect(fatooraCard(page)).not.toContainText("Prochaine tentative");
});

test(`${ZB5} rejected shows TTN's code`, async ({ page }) => {
  await openSending(page, "rejected", sendingOf(1, null, "TTN-E042"));
  await expect(valueOf(fatooraCard(page), "Code de TTN")).toHaveText("TTN-E042");
  await expect(valueOf(fatooraCard(page), "Tentatives")).toHaveText("1");
});

for (const [title, status, sending] of [
  ["not sent", "notSent", sendingOf(3, NEXT)],
  ["no field", "queued", undefined],
  ["a null field", "queued", null],
] as const) {
  test(`${ZB5} ${title}: nothing about the sending`, async ({ page }) => {
    await openSending(page, status, sending);
    const card = fatooraCard(page);
    await expect(card).toBeVisible();
    await expect(card).not.toContainText("tentative", { ignoreCase: true });
    await expect(card.locator("dt")).toHaveCount(0);
  });
}

const SENDING_NOTES: CreditNote[] = [
  { ...REJECTED_NOTE },
  {
    ...REJECTED_NOTE,
    id: NOTE_ISSUED,
    number: "AV-2026-0000004",
    el_fatoora: fatooraOf("queued"),
    el_fatoora_sending: sendingOf(3, NEXT),
  },
];
const SENDING_UI = {
  fr: { attempts: "Tentatives", next: "Prochaine tentative" },
  ar: { attempts: "محاولات الإرسال", next: "المحاولة الآلية القادمة" },
  en: { attempts: "Attempts", next: "Next attempt" },
} as const;

for (const locale of LOCALES) {
  test(`${ZB5} a waiting and a refused credit note in ${locale.code} at 360 px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await openSending(page, "queued", sendingOf(3, NEXT), SENDING_NOTES, locale.code);
    const ui = SENDING_UI[locale.code];
    const rows = page.locator("[data-credit-note]");
    const refused = rows.filter({ hasText: "AV-2026-0000003" });
    const waiting = rows.filter({ hasText: "AV-2026-0000004" });
    await expect(waiting).toContainText(`${ui.attempts} 3`);
    await expect(waiting).toContainText(ui.next);
    await expect(waiting).toContainText(locale.code === "fr" ? "09 h 30" : "9:30");
    await expect(refused).toContainText(`${ui.attempts} 1`);
    await expect(refused).toContainText("TTN-E042");
    await expect(refused).not.toContainText(ui.next);
    await checkPage(page, locale);
  });
}

test(`${ZB5} A20 screenshots at 1440 px in fr and ar`, async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const shots = process.env.SHOTS_DIR ?? "test-results/shots";
  for (const code of ["fr", "ar"]) {
    await openSending(page, "queued", sendingOf(3, NEXT), [REJECTED_NOTE], code);
    await expect(page.locator("[data-credit-note]")).toBeVisible();
    await page.screenshot({ path: `${shots}/a20-sending-${code}.png`, fullPage: true });
    await page.unroute("**/v1/**");
  }
});
