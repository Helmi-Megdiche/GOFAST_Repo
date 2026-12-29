import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import { NOUR, OLD_CONTRACT, RIM, YASMINE, merchantApi } from "./merchant-fixtures";
import { pricingApi } from "./pricing-fixtures";
import { onToday } from "./today";

// MER9 R104 R211, T36, DR12 DR14 DR15 DR16 (A25 Contrats, A11 Fiche client), against a stateful fake /v1 (merchant-fixtures.ts).

type Role = Parameters<typeof me>[0] & string;

async function signIn(page: Page, api: ReturnType<typeof merchantApi>, role: Role) {
  api.state.actor = `acc-${role}`;
  await onToday(page);
  return fakeApi(page, { me: me(role), handlers: [api.handler, pricingApi().handler] });
}
const rows = (page: Page) => page.locator("main tr[data-contract]");

/** Picks the company by typing, fills the terms and sends. */
async function prepare(page: Page, name: string, limit: string, days: string) {
  await page.getByRole("button", { name: "Nouveau contrat" }).click();
  const dialog = page.getByRole("dialog", { name: "Nouveau contrat" });
  await dialog.getByRole("textbox", { name: "Société" }).fill(name.slice(0, 7));
  const result = dialog.getByRole("button", { name: new RegExp(name) });
  await result.focus();
  await page.keyboard.press("Enter");
  await dialog.getByRole("textbox", { name: "Plafond d'encours (TND)" }).fill(limit);
  await dialog.getByRole("textbox", { name: "Délai de paiement (jours)" }).fill(days);
  await expect(
    dialog.getByRole("checkbox", { name: "Déduire les factures en retard" }),
  ).not.toBeChecked();
  await dialog.getByRole("button", { name: "Préparer le contrat" }).click();
  await expect(dialog).toBeHidden();
}

test("T36 R104 DR15 DR16: admin prepares a draft, operations approves it and the earlier contract ends", async ({
  page,
  browser,
}) => {
  const api = merchantApi();
  const admin = await signIn(page, api, "admin");
  // Maison Rim has no contract yet.
  await page.goto(`/fr/clients/${RIM}?onglet=conditions`);
  await expect(page.locator("main h1")).toHaveText("Maison Rim");
  await expect(page.getByText("Aucun contrat en vigueur")).toBeVisible();
  await page.goto("/fr/contrats?onglet=contrats");
  await prepare(page, "Maison Rim", "2 500", "45");
  await expect(page.getByText("Contrat préparé. Il reste à le valider.")).toBeVisible();
  await expect(rows(page).filter({ hasText: "Maison Rim" })).toContainText("À valider");
  await expect(page.getByRole("button", { name: /^Valider le contrat/ })).toHaveCount(0);
  const sent = admin.calls.find((c) => c.method === "POST" && c.path === "/v1/contracts")!;
  expect(sent.body).toEqual({
    company_id: RIM,
    credit_limit_millimes: 2_500_000,
    payment_terms_days: 45,
    cod_cycle: "weekly",
    cod_offsets_overdue: false,
  });
  expect(sent.headers["idempotency-key"]).toBeTruthy();
  await page.goto(`/fr/clients/${RIM}?onglet=conditions`);
  await expect(page.getByText("Aucun contrat en vigueur")).toBeVisible();

  // A second draft for Yasmine, who has a contract in force.
  await page.goto(`/fr/clients/${YASMINE}?onglet=conditions`);
  await page.getByRole("button", { name: "Nouveau contrat" }).click();
  const dialog = page.getByRole("dialog", { name: "Nouveau contrat" });
  await dialog.getByRole("textbox", { name: "Plafond d'encours (TND)" }).fill("3000");
  await dialog.getByRole("textbox", { name: "Délai de paiement (jours)" }).fill("15");
  await dialog.getByRole("button", { name: "Préparer le contrat" }).click();
  await expect(rows(page)).toHaveCount(2);

  const context = await browser.newContext();
  const ops = await context.newPage();
  await signIn(ops, api, "operations");
  await ops.goto("/fr/contrats?vue=draft");
  await expect(rows(ops)).toHaveCount(2);
  for (const company of ["Maison Rim", "Boutique Yasmine"]) {
    await ops.getByRole("button", { name: `Valider le contrat de ${company}` }).click();
    const confirm = ops.getByRole("dialog", { name: "Valider le contrat" });
    await expect(confirm).toContainText(`${company} pourra payer ses commandes en compte`);
    await expect(confirm).toContainText("Son contrat en vigueur, s'il y en a un, prend fin.");
    await confirm.getByRole("button", { name: "Valider le contrat" }).click();
    await expect(confirm).toBeHidden();
    await expect(rows(ops).filter({ hasText: company })).toHaveCount(0);
  }
  await ops.getByRole("button", { name: "Terminés" }).click();
  await expect(ops).toHaveURL(/onglet=contrats&vue=ended/);
  await expect(rows(ops)).toHaveAttribute("data-contract", OLD_CONTRACT);
  await ops.goto(`/fr/clients/${RIM}?onglet=conditions`);
  await expect(ops.getByText("Plafond 2 500,000")).toBeVisible();
  await expect(ops.getByText("Aucun contrat en vigueur")).toHaveCount(0);
  await expect(rows(ops)).toContainText("En vigueur");
  await context.close();
});

test("DR12 DR14 DR15 DR16: what each role sees on A25 and A11, with no refused call", async ({
  browser,
}) => {
  const draft = () => {
    const api = merchantApi();
    api.state.contracts.unshift({
      ...api.state.contracts[0]!,
      id: "bb1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0b02",
      status: "draft",
      approved_at: null,
      approved_by: null,
    });
    return api;
  };
  const cases = [
    { role: "management", list: true, create: false, approve: false, client: true },
    { role: "operations", list: true, create: true, approve: true, client: true },
    { role: "admin", list: true, create: true, approve: false, client: true },
    { role: "accountant", list: true, create: false, approve: false, client: true },
    { role: "agent", list: false, create: false, approve: false, client: true },
    { role: "customer_service", list: false, create: false, approve: false, client: true },
    { role: "logistics", list: false, create: false, approve: false, client: false },
    { role: "cashier", list: false, create: false, approve: false, client: false },
  ] as const;
  for (const c of cases) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const fake = await signIn(page, draft(), c.role);
    await page.goto("/fr/contrats?onglet=contrats");
    await expect(page.locator("main h1")).toHaveText(
      c.list ? "Contrats et tarifs" : "Accès refusé",
    );
    if (c.list) await expect(rows(page)).toHaveCount(2);
    await expect(page.getByRole("button", { name: "Nouveau contrat" })).toHaveCount(
      c.create ? 1 : 0,
    );
    await expect(page.getByRole("button", { name: /^Valider le contrat de/ })).toHaveCount(
      c.approve ? 1 : 0,
    );
    await page.goto(`/fr/clients/${YASMINE}?onglet=conditions`);
    await expect(page.locator("main h1")).toHaveText(
      c.client ? "Boutique Yasmine" : "Accès refusé",
    );
    if (c.client) {
      await expect(page.getByRole("heading", { name: "Conditions" })).toHaveCount(c.list ? 1 : 0);
      await expect(page.getByRole("region", { name: "Chiffres clés" })).toBeVisible();
      await expect(page.locator("main").getByText("Encours", { exact: true })).toHaveCount(
        c.list ? 1 : 0,
      );
      await expect(page.locator("main").getByRole("link", { name: "Clients" })).toBeVisible();
      await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    }
    if (!c.list)
      expect(
        fake.calls.filter((x) => /contracts|credit-balance|cod-/.test(x.path)),
        c.role,
      ).toEqual([]);
    expect(fake.unexpected, c.role).toEqual([]);
    await context.close();
  }
});

test("DR12 A11: a company without a tax number, and an unknown one", async ({ page }) => {
  const api = merchantApi();
  await signIn(page, api, "agent");
  await page.goto(`/fr/clients/${NOUR}`);
  await expect(page.getByText("Matricule fiscal non renseigné")).toBeVisible();
  await expect(page.getByText("client depuis septembre 2026")).toBeVisible();
  await page.goto("/fr/clients/aa1d7c1e-0a52-4c0e-9b6a-1c1a1f5b9999");
  await expect(page.locator("main h1")).toHaveText("Client introuvable");
});

test("R104 A25: unavailable offers a retry, a 403 is no access, a refusal is translated", async ({
  page,
}) => {
  const api = merchantApi();
  let answer: 500 | 403 | null = 500;
  await onToday(page);
  await fakeApi(page, {
    me: me("operations"),
    handlers: [
      (call) =>
        answer && call.path === "/v1/contracts" && call.method === "GET"
          ? { status: answer, body: {} }
          : call.path.endsWith("/approve")
            ? {
                status: 409,
                body: { error: { code: "STATE_CONFLICT", fields: [{ reason: "companyClosed" }] } },
              }
            : api.handler(call),
      pricingApi().handler,
    ],
  });
  await page.goto("/fr/contrats?onglet=contrats");
  await expect(page.getByText("Impossible de charger les contrats.")).toBeVisible();
  answer = null;
  api.state.contracts[0]!.status = "draft";
  await page.getByRole("button", { name: "Réessayer" }).click();
  await page.getByRole("button", { name: /^Valider le contrat de/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Valider le contrat" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Le compte de cette société est fermé.");
  answer = 403;
  await page.reload();
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
});

for (const [screen, path] of [
  ["A25", "/contrats?onglet=contrats"],
  ["A11", `/clients/${YASMINE}?onglet=conditions`],
] as const) {
  for (const locale of LOCALES) {
    for (const viewport of VIEWPORTS) {
      test(`DR14 ${screen} in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const api = merchantApi();
        const sign = await signIn(page, api, "operations");
        await page.goto(`/${locale.code}${path}`);
        await expect(page.locator("main h1")).toBeVisible();
        await expect(rows(page)).toHaveCount(1);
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

for (const [locale, add, submit, missing] of [
  [LOCALES[1], "عقد جديد", "إعداد العقد", "اختر شركة."],
  [LOCALES[2], "New contract", "Prepare contract", "Choose a company."],
] as const) {
  test(`DR15 A25 the new contract dialog at 360 px in ${locale.code} with its errors: no horizontal scroll, axe`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await signIn(page, merchantApi(), "admin");
    await page.goto(`/${locale.code}/contrats?onglet=contrats`);
    await page.getByRole("button", { name: add }).click();
    await page.getByRole("button", { name: submit }).click();
    await expect(page.getByText(missing)).toBeVisible();
    await checkPage(page, locale);
  });
}

// The list is read again after a dialog, so its buttons are mounted anew.
test('DR16 A25 an approval refused then "Annuler": the focus is back on "Valider"', async ({
  page,
}) => {
  const api = merchantApi();
  api.state.contracts[0]!.status = "draft";
  api.state.actor = "acc-operations";
  await onToday(page);
  await fakeApi(page, {
    me: me("operations"),
    handlers: [
      (call) =>
        call.path.endsWith("/approve")
          ? { status: 409, body: { error: { code: "STATE_CONFLICT", fields: [] } } }
          : api.handler(call),
      pricingApi().handler,
    ],
  });
  await page.goto("/fr/contrats?onglet=contrats");
  const approve = page.getByRole("button", { name: /^Valider le contrat de/ });
  await approve.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Valider le contrat" }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await expect(approve).toBeFocused();
});

test("DR16 A25 after an approval the button is gone: the focus is on the card's title", async ({
  page,
}) => {
  const api = merchantApi();
  api.state.contracts[0]!.status = "draft";
  await signIn(page, api, "operations");
  await page.goto("/fr/contrats?onglet=contrats");
  await page.getByRole("button", { name: /^Valider le contrat de/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Valider le contrat" }).click();
  await expect(page.getByRole("button", { name: /^Valider le contrat/ })).toHaveCount(0);
  await expect(page.locator("#contracts-title")).toBeFocused();
});

test("R211 A25 after a new ceiling is asked, the focus is back on the contract's button", async ({
  page,
}) => {
  const api = merchantApi();
  await signIn(page, api, "admin");
  await page.goto("/fr/contrats?onglet=contrats");
  const button = page.locator("main tr[data-contract] button");
  await button.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("9 000");
  await dialog.getByRole("button", { name: "Envoyer la demande" }).click();
  await expect(page.getByText("Demande envoyée.")).toBeVisible();
  await expect(button).toBeFocused();
});

test('DR16 A11 an approval refused then "Annuler": the focus is back on "Valider"', async ({
  page,
}) => {
  const api = merchantApi();
  api.state.contracts[0]!.status = "draft";
  api.state.actor = "acc-operations";
  await onToday(page);
  await fakeApi(page, {
    me: me("operations"),
    handlers: [
      (call) =>
        call.path.endsWith("/approve")
          ? { status: 409, body: { error: { code: "STATE_CONFLICT", fields: [] } } }
          : api.handler(call),
      pricingApi().handler,
    ],
  });
  await page.goto(`/fr/clients/${YASMINE}?onglet=conditions`);
  const approve = page.getByRole("button", { name: /^Valider le contrat de/ });
  await approve.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Valider le contrat" }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await expect(approve).toBeFocused();
});

test("DR16 A11 after an approval the button is gone: the focus is on the card's title", async ({
  page,
}) => {
  const api = merchantApi();
  api.state.contracts[0]!.status = "draft";
  await signIn(page, api, "operations");
  await page.goto(`/fr/clients/${YASMINE}?onglet=conditions`);
  await page.getByRole("button", { name: /^Valider le contrat de/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Valider le contrat" }).click();
  await expect(page.getByRole("button", { name: /^Valider le contrat/ })).toHaveCount(0);
  await expect(page.locator("#conditions-title")).toBeFocused();
});
