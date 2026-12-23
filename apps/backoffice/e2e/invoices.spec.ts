import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import {
  INVOICES,
  INV_PAID,
  INV_PARTIAL,
  INV_UNPAID,
  NOTES,
  NOTE_APPROVED,
  NOTE_ISSUED,
  NOTE_PROPOSED,
  PAYMENTS,
  PAY_CANCELED,
  PAY_CASH,
  PAY_PROOF,
  PAY_VALID,
  error,
  detailOf,
  invoiceApi,
  note,
} from "./invoices-fixtures";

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
  return fakeApi(page, { me: me(role, { name: api.state.actorName }), handlers: [api.handler] });
}
const proofPng = (bytes: number) => ({
  name: "recu.png",
  mimeType: "image/png",
  buffer: Buffer.alloc(bytes, 1),
});
const today = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Tunis",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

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

test("A20 in fr at 360 px with the credit note form open: no horizontal scroll, axe", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const api = invoiceApi();
  await signIn(page, api, "customer_service");
  await page.goto(`/fr/factures/${INV_UNPAID}`);
  await page.getByRole("button", { name: "Créer un avoir" }).click();
  await page.getByRole("button", { name: "Envoyer pour validation" }).click();
  await expect(page.getByText("Saisissez un montant supérieur à zéro")).toBeVisible();
  await checkPage(page, LOCALES[0]);
});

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

  // The invoice is the same, on screen and in the store (R602).
  expect(await totalsOf(acc)).toBe(totalsBefore);
  expect(api.state.invoices).toEqual(before);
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
  const tomorrow = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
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

test("FIN-04 R604: an issued credit note shows where it is with TTN on A20, in fr and ar at 360 px", async ({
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
  // not issued yet: nothing to say about TTN
  await page.goto(`/fr/factures/${INV_UNPAID}`);
  await expect(row).toContainText("Retard de livraison");
  await expect(row).not.toContainText("El Fatoora");
});
