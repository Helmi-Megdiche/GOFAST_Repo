import { expect, test, type Page } from "@playwright/test";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import { YASMINE, merchantApi } from "./merchant-fixtures";
import { ID_B, ORDER_RECEIVED } from "./orders-fixtures";
import { ZONE_LAC, draft, grid, line, pricingApi } from "./pricing-fixtures";
import { onToday } from "./today";

// ADM8 GES-01 BO-13 R206 T52 T54 CC4, DR14 DR15 DR17 (A25 Contrats et tarifs, grids), against a stateful fake /v1.

type Role = Parameters<typeof me>[0] & string;
type Api = ReturnType<typeof pricingApi>;

function fakes(init: Parameters<typeof pricingApi>[0] = {}) {
  const merchants = merchantApi();
  const api = pricingApi({ contracts: () => merchants.state.contracts, ...init });
  return { api, merchants };
}
async function signIn(page: Page, f: ReturnType<typeof fakes>, role: Role) {
  f.api.state.actor = `acc-${role}`;
  f.merchants.state.actor = `acc-${role}`;
  await onToday(page);
  return fakeApi(page, { me: me(role), handlers: [f.api.handler, f.merchants.handler] });
}
const card = (page: Page) => page.locator("main [data-grid]");
const rows = (page: Page) => page.locator("main tr[data-price-list]");
const created = (api: Api) => api.state.grids[api.state.grids.length - 1]!;

test("T54 CC4 DR15 DR17: operations prepares and cannot approve, management approves", async ({
  page,
  browser,
}) => {
  const f = fakes();
  const ops = await signIn(page, f, "operations");
  await page.goto("/fr/contrats");
  await expect(card(page)).toContainText("Grille générale v1");
  await expect(card(page)).toContainText("Fournie avec la plateforme");
  await page.getByRole("link", { name: "Nouvelle grille" }).click();
  const first = page.getByRole("group", { name: "Ligne 1" });
  await expect(first.getByRole("textbox", { name: "Base (TND)" })).toHaveValue("6,000");
  await first.getByRole("textbox", { name: "Base (TND)" }).fill("7");
  await page.getByLabel("Date de départ").fill("2027-02-01");
  await page.getByRole("button", { name: "Préparer la grille" }).click();
  await expect(page.getByText("Grille préparée. Il reste à la valider.")).toBeVisible();
  await expect(card(page)).toContainText("Grille générale v2");
  await expect(card(page)).toContainText("au lieu de 6,000");
  await expect(card(page)).toContainText("Sami T.");
  await expect(page.getByRole("button", { name: "Valider la grille" })).toHaveCount(0);
  expect(ops.unexpected).toEqual([]);

  const context = await browser.newContext();
  const boss = await context.newPage();
  await signIn(boss, f, "management");
  await boss.goto("/fr/contrats");
  await boss.getByRole("button", { name: "Voir : Grille générale v2" }).click();
  await expect(card(boss).getByRole("heading", { level: 2 })).toBeFocused();
  await boss.getByRole("button", { name: "Valider la grille" }).click();
  const dialog = boss.getByRole("dialog", { name: "Valider la grille" });
  await expect(dialog).toContainText("La grille commencera le");
  await expect(dialog).toContainText("Les commandes déjà passées gardent leur prix.");
  await dialog.getByRole("button", { name: "Valider la grille" }).click();
  await expect(dialog).toBeHidden();
  await expect(boss.getByText("Grille validée.")).toBeVisible();
  await expect(card(boss)).toContainText("À venir");
  await expect(card(boss)).toContainText("Leila M.");
  expect(created(f.api).status).toBe("approved");
  await context.close();
});

test("T54 CC4: the person who prepared has no button, and a 403 SAME_ACTOR is said in words", async ({
  page,
}) => {
  const own = draft({ created_by: "acc-management", created_by_name: "Leila M." });
  const other = draft({
    id: "bd1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0003",
    version: 3,
    effective_on: "2026-12-01",
  });
  const f = fakes({ grids: [grid(), own, other] });
  const fake = await signIn(page, f, "management");
  await page.goto("/fr/contrats");
  await page.getByRole("button", { name: "Voir : Grille générale v2" }).click();
  await expect(card(page)).toContainText("Votre grille : une autre personne la valide.");
  await expect(page.getByRole("button", { name: "Valider la grille" })).toHaveCount(0);

  await page.getByRole("button", { name: "Voir : Grille générale v3" }).click();
  f.api.state.forceSameActor = true;
  await page.getByRole("button", { name: "Valider la grille" }).click();
  const dialog = page.getByRole("dialog", { name: "Valider la grille" });
  await expect(dialog).toContainText("la grille commence dès la validation");
  await dialog.getByRole("button", { name: "Valider la grille" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "Vous avez préparé cette grille : une autre personne doit la valider.",
  );
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await expect(card(page)).toContainText("À valider");
  expect(f.api.state.grids.map((g) => g.status)).toEqual(["approved", "draft", "draft"]);
  expect(fake.unexpected).toEqual([]);
});

test("T52 R206: an order made before the new grid is approved shows the same total after it", async ({
  page,
  browser,
}) => {
  // Management approves; operations reads the order (management has no order screen).
  const f = fakes({ grids: [grid(), draft({ effective_on: "2026-12-01" })] });
  await onToday(page);
  await fakeApi(page, {
    me: me("operations"),
    order: { status: 200, body: { ...ORDER_RECEIVED, id: ID_B } },
    handlers: [f.api.handler],
  });
  const total = page.locator("main").getByText(/16,660/);
  await page.goto(`/fr/commandes/${ID_B}`);
  await expect(total.first()).toBeVisible();
  const amounts = page.locator("main").getByText(/TND/);
  const before = await amounts.allInnerTexts();

  const context = await browser.newContext();
  const boss = await context.newPage();
  await signIn(boss, f, "management");
  await boss.goto("/fr/contrats");
  await boss.getByRole("button", { name: "Voir : Grille générale v2" }).click();
  await boss.getByRole("button", { name: "Valider la grille" }).click();
  await boss.getByRole("dialog").getByRole("button", { name: "Valider la grille" }).click();
  await expect(card(boss)).toContainText("En vigueur depuis le");
  await context.close();

  await page.reload();
  await expect(total.first()).toBeVisible();
  expect(await amounts.allInnerTexts()).toEqual(before);
});

test("GES-01 R206: a draft is compared with the grid in force", async ({ page }) => {
  const f = fakes({ grids: [grid(), draft()] });
  await signIn(page, f, "accountant");
  await page.goto("/fr/contrats?grille=" + created(f.api).id);
  await expect(card(page)).toContainText("Brouillon, départ demandé le");
  await expect(card(page)).toContainText("au lieu de 6,000");
  await expect(card(page)).toContainText("Nouveau");
  await expect(card(page)).toContainText("Offres retirées : Programmée (Toutes les zones)");
  await page.getByRole("button", { name: "Validées" }).click();
  await expect(page).toHaveURL(/etat=validees/);
  await expect(rows(page)).toHaveCount(1);
});

test("GES-01 DR15: errors, then the exact body, and the same key after a cut", async ({ page }) => {
  const f = fakes();
  const fake = await signIn(page, f, "admin");
  await page.goto("/fr/contrats/grilles/nouvelle");
  const group = (n: number) => page.getByRole("group", { name: `Ligne ${n}`, exact: true });
  await expect(group(4)).toBeVisible();
  await expect(group(3).getByRole("textbox", { name: "Emballage GOFAST (TND)" })).toHaveValue(
    "0,500",
  );
  await expect(page.getByRole("textbox", { name: "Poids inclus (kg)" })).toHaveValue("5");
  const submit = page.getByRole("button", { name: "Préparer la grille" });
  await group(1).getByRole("textbox", { name: "Base (TND)" }).fill("abc");
  await group(2).getByRole("combobox", { name: "Zone d'arrivée" }).selectOption("");
  await page.getByRole("textbox", { name: "Poids inclus (kg)" }).fill("1000");
  await submit.click();
  await expect(page.getByText("Choisissez une date de départ.")).toBeVisible();
  await expect(page.getByText("Saisissez un montant valide.")).toBeVisible();
  await expect(page.getByText("Cette offre a déjà un prix pour cette zone.")).toBeVisible();
  await expect(page.getByText("Saisissez un nombre entier de 1 à 999.")).toBeVisible();
  await expect(page.getByLabel("Date de départ")).toBeFocused();
  await page.getByLabel("Date de départ").fill("2026-01-01");
  await submit.click();
  await expect(page.getByText("La date de départ ne peut pas être passée.")).toBeVisible();

  // The scheduled offer leaves, a zone line comes.
  await page.getByRole("button", { name: "Retirer la ligne 4" }).click();
  await expect(page.getByText("La formule Programmée sera retirée de l'offre.")).toBeVisible();
  await group(1).getByRole("textbox", { name: "Base (TND)" }).fill("6,500");
  await group(2).getByRole("combobox", { name: "Zone d'arrivée" }).selectOption(ZONE_LAC);
  await page.getByRole("textbox", { name: "Poids inclus (kg)" }).fill("10");
  await page.getByLabel("Date de départ").fill("2027-03-01");
  expect(fake.calls.filter((c) => c.method === "POST")).toEqual([]);
  f.api.state.loseNext = true;
  await submit.click();
  await expect(page.locator("main").getByRole("alert")).toContainText("Le service ne répond pas.");
  await submit.click();
  await expect(page.getByText("Grille préparée. Il reste à la valider.")).toBeVisible();
  const posts = fake.calls.filter((c) => c.method === "POST");
  expect(posts).toHaveLength(2);
  expect(posts[0]!.headers["idempotency-key"]).toBeTruthy();
  expect(posts[1]!.headers["idempotency-key"]).toBe(posts[0]!.headers["idempotency-key"]);
  expect(posts[1]!.body).toEqual({
    effective_on: "2027-03-01",
    prices: [
      line("express", 6500),
      line("express", 8000, null, ZONE_LAC),
      line("standard", 4000, 500),
    ],
    fees: {
      distance_millimes: null,
      weight_included_g: 10_000,
      weight_per_kg_millimes: 300,
      fragile_millimes: null,
    },
  });
  expect(f.api.state.grids).toHaveLength(2);
  expect(fake.unexpected).toEqual([]);
});

test("R206: a grid for one contract starts from the general grid", async ({ page }) => {
  const f = fakes();
  const fake = await signIn(page, f, "operations");
  await page.goto("/fr/contrats/grilles/nouvelle");
  await page.getByRole("radio", { name: "Un contrat" }).check();
  await page.getByRole("button", { name: "Préparer la grille" }).click();
  await expect(page.getByText("Choisissez une société et un contrat.")).toBeVisible();
  await page.getByRole("textbox", { name: "Société" }).fill("Boutique Y");
  await page.getByRole("button", { name: /Boutique Yasmine/ }).click();
  await page.getByRole("combobox", { name: "Contrat" }).selectOption({ index: 1 });
  await page.getByLabel("Date de départ").fill("2027-03-01");
  await expect(page.getByRole("group", { name: "Ligne 1" })).toBeVisible();
  await page.getByRole("button", { name: "Préparer la grille" }).click();
  await expect(card(page)).toContainText("Boutique Yasmine v1");
  await expect(page).toHaveURL(/portee=contrat/);
  const sent = fake.calls.find((c) => c.method === "POST")!.body as Record<string, unknown>;
  expect(sent.contract_id).toBe(f.merchants.state.contracts[0]!.id);
  expect(f.merchants.state.contracts[0]!.company_id).toBe(YASMINE);
  expect(fake.unexpected).toEqual([]);
});

test("R206: a change of scope or contract drops the edits, so a contract's prices never reach another grid", async ({
  page,
}) => {
  const f = fakes({ grids: [grid()] });
  const own = f.merchants.state.contracts.find((c) => c.company_id === YASMINE)!;
  f.api.state.grids.push(
    grid({
      id: ID_B,
      contract_id: own.id,
      company_id: YASMINE,
      company_name: "Boutique Yasmine",
      prices: [line("express", 1111), line("standard", 2222)],
    }),
  );
  const fake = await signIn(page, f, "operations");
  await page.goto("/fr/contrats/grilles/nouvelle");
  const base = (n: number) =>
    page
      .getByRole("group", { name: `Ligne ${n}`, exact: true })
      .getByRole("textbox", { name: "Base (TND)" });
  const submit = page.getByRole("button", { name: "Préparer la grille" });

  // From the general grid to a contract.
  await expect(base(1)).toHaveValue("6,000");
  await base(1).fill("6,500");
  await page.getByRole("radio", { name: "Un contrat" }).check();
  await page.getByRole("textbox", { name: "Société" }).fill("Boutique Y");
  await page.getByRole("button", { name: /Boutique Yasmine/ }).click();
  await page.getByRole("combobox", { name: "Contrat" }).selectOption(own.id);
  await expect(base(1)).toHaveValue("1,111");

  // And back, with an edit and an error on the contract's form.
  await base(2).fill("abc");
  await submit.click();
  await expect(page.getByText("Saisissez un montant valide.")).toBeVisible();
  await page.getByRole("radio", { name: "Grille générale" }).check();
  await expect(base(1)).toHaveValue("6,000");
  await expect(page.getByText("Saisissez un montant valide.")).toHaveCount(0);
  await page.getByLabel("Date de départ").fill("2027-03-01");
  await submit.click();
  await expect(page.getByText("Grille préparée. Il reste à la valider.")).toBeVisible();
  const sent = fake.calls.find((c) => c.method === "POST")!.body as Record<string, unknown>;
  expect(sent.contract_id ?? null).toBeNull();
  expect(sent.prices).toEqual(grid().prices);
});

test("DR14 DR15 DR17: what each role sees on the three tabs and the new grid page", async ({
  browser,
}) => {
  const cases = [
    { role: "management", read: true, prepare: false, approve: true },
    { role: "operations", read: true, prepare: true, approve: false },
    { role: "admin", read: true, prepare: true, approve: false },
    { role: "accountant", read: true, prepare: false, approve: false },
    { role: "agent", read: false, prepare: false, approve: false },
    { role: "customer_service", read: false, prepare: false, approve: false },
    { role: "logistics", read: false, prepare: false, approve: false },
    { role: "cashier", read: false, prepare: false, approve: false },
  ] as const;
  for (const c of cases) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const f = fakes({ grids: [grid(), draft({ created_by: "acc-x" })] });
    const fake = await signIn(page, f, c.role);
    const title = c.read ? "Contrats et tarifs" : "Accès refusé";
    await page.goto(`/fr/contrats?grille=${created(f.api).id}`);
    await expect(page.locator("main h1")).toHaveText(title);
    if (c.read) await expect(card(page)).toContainText("Grille générale v2");
    await expect(page.getByRole("link", { name: "Nouvelle grille" })).toHaveCount(
      c.prepare ? 1 : 0,
    );
    await expect(page.getByRole("button", { name: "Valider la grille" })).toHaveCount(
      c.approve ? 1 : 0,
    );
    for (const [tab, shown] of [
      ["contrats", "main tr[data-contract]"],
      ["majorations", "main [data-surcharge]"],
    ] as const) {
      await page.goto(`/fr/contrats?onglet=${tab}`);
      await expect(page.locator("main h1")).toHaveText(title);
      if (c.read) await expect(page.locator(shown).first()).toBeVisible();
    }
    await page.goto("/fr/contrats/grilles/nouvelle");
    await expect(page.locator("main h1")).toHaveText(
      c.prepare ? "Nouvelle grille" : "Accès refusé",
    );
    if (c.prepare) await expect(page.getByRole("group", { name: "Ligne 1" })).toBeVisible();
    if (!c.read)
      expect(
        fake.calls.filter((x) => !["/v1/me", "/v1/alerts"].includes(x.path)),
        c.role,
      ).toEqual([]);
    expect(fake.unexpected, c.role).toEqual([]);
    await context.close();
  }
});

const PAGES = [
  {
    name: "A25-grilles",
    path: "/contrats?grille=bd1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0002",
    ready: "main [data-grid]",
  },
  { name: "A25-contrats", path: "/contrats?onglet=contrats", ready: "main tr[data-contract]" },
  { name: "A25-majorations", path: "/contrats?onglet=majorations", ready: "main [data-surcharge]" },
  { name: "A25-nouvelle", path: "/contrats/grilles/nouvelle", ready: "main [data-line]" },
];
for (const spec of PAGES) {
  for (const locale of LOCALES) {
    for (const viewport of VIEWPORTS) {
      test(`DR14 ${spec.name} in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const f = fakes({ grids: [grid(), draft()] });
        const fake = await signIn(page, f, "admin");
        await page.goto(`/${locale.code}${spec.path}`);
        await expect(page.locator(spec.ready).first()).toBeVisible();
        await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
        await checkPage(page, locale);
        const shot =
          (viewport.width === 1440 && locale.code !== "en") ||
          (viewport.width === 360 && locale.code === "fr");
        if (shot && process.env.SHOTS_DIR)
          await page.screenshot({
            path: `${process.env.SHOTS_DIR}/${spec.name}-${locale.code}-${viewport.width}.png`,
            fullPage: true,
          });
        expect(fake.unexpected).toEqual([]);
      });
    }
  }
}

for (const [locale, approve] of [
  [LOCALES[1], "الموافقة على الجدول"],
  [LOCALES[2], "Approve the grid"],
] as const) {
  test(`DR17 CC4 the approval dialog at 360 px in ${locale.code}: no horizontal scroll, axe`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    const f = fakes({ grids: [grid(), draft()] });
    await signIn(page, f, "management");
    await page.goto(`/${locale.code}/contrats?grille=${created(f.api).id}`);
    await page.getByRole("button", { name: approve }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await checkPage(page, locale);
  });
}

test("GES-01: a new grid can bring an offer that the grid in force does not have", async ({
  page,
}) => {
  const f = fakes();
  f.api.state.actor = "acc-operations";
  const none = {
    status: 200,
    body: { offers: [], parcel_types: [], forbidden_objects: null, extras: [], zones: [] },
  };
  await onToday(page);
  await fakeApi(page, {
    me: me("operations"),
    handlers: [
      (call) => (call.path === "/v1/services" ? none : undefined),
      f.api.handler,
      f.merchants.handler,
    ],
  });
  await page.goto("/fr/contrats/grilles/nouvelle");
  const offers = page
    .getByRole("group", { name: "Ligne 1" })
    .getByRole("combobox", { name: "Offre" })
    .locator("option");
  await expect(offers).toHaveText(["Express", "Standard", "Programmée"]);
});

test("CC4: an approver is told when the comparison with the grid in force is missing", async ({
  page,
}) => {
  const f = fakes({ grids: [grid(), draft()] });
  f.api.state.actor = "acc-management";
  let reads = 0;
  await onToday(page);
  await fakeApi(page, {
    me: me("management"),
    handlers: [
      (call) =>
        call.path === "/v1/price-lists" && call.search.includes("in_force=true") && ++reads > 1
          ? { status: 500 }
          : undefined,
      f.api.handler,
      f.merchants.handler,
    ],
  });
  await page.goto(`/fr/contrats?grille=${draft().id}`);
  await expect(card(page)).toContainText("Comparaison avec la grille en vigueur indisponible.");
});

test("CC4 R202: after an approval whose answer is lost, the card shows what the server has, not the old draft", async ({
  page,
}) => {
  const f = fakes({ grids: [grid(), draft()] });
  f.api.state.actor = "acc-management";
  await onToday(page);
  await fakeApi(page, {
    me: me("management"),
    handlers: [
      (call) => {
        if (!call.path.endsWith("/approve")) return undefined;
        f.api.handler(call);
        return "abort";
      },
      f.api.handler,
      f.merchants.handler,
    ],
  });
  await page.goto("/fr/contrats?onglet=grilles&etat=a-valider");
  await page.getByRole("button", { name: "Voir : Grille générale v2" }).click();
  await page.getByRole("button", { name: "Valider la grille" }).click();
  const dialog = page.getByRole("dialog", { name: "Valider la grille" });
  await dialog.getByRole("button", { name: "Valider la grille" }).click();
  await expect(dialog).toContainText("Le service ne répond pas. Réessayez.");
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await expect(rows(page)).toHaveCount(0);
  await expect(card(page)).toContainText("Grille générale v2");
  await expect(card(page)).not.toContainText("À valider");
  await expect(page.getByRole("button", { name: "Valider la grille" })).toHaveCount(0);
});

test("R206: an approved grid of a contract still to approve waits for the contract", async ({
  page,
  context,
}) => {
  const f = fakes();
  const contract = f.merchants.state.contracts[0]!;
  Object.assign(contract, { status: "draft", approved_at: null, approved_by: null });
  f.api.state.grids.push(
    draft({
      contract_id: contract.id,
      company_id: contract.company_id,
      company_name: contract.company_name,
      version: 1,
      effective_on: "2026-12-01",
    }),
  );
  await signIn(page, f, "management");
  await page.goto("/fr/contrats?onglet=grilles&portee=contrat");
  await rows(page).getByRole("button").click();
  await page.getByRole("button", { name: "Valider la grille" }).click();
  const dialog = page.getByRole("dialog", { name: "Valider la grille" });
  await expect(dialog).toContainText("Le contrat n'est pas encore validé");
  await expect(dialog).not.toContainText("dès la validation");
  await dialog.getByRole("button", { name: "Valider la grille" }).click();
  await expect(card(page)).toContainText("Attend le contrat");
  await expect(card(page)).toContainText("Elle comptera quand le contrat sera validé.");

  // Operations approves the contract in the next tab: the grids tab, which stays mounted, reads again.
  const ops = await context.newPage();
  await signIn(ops, f, "operations");
  await ops.goto("/fr/contrats?onglet=grilles&portee=contrat");
  await expect(rows(ops)).toContainText("Attend le contrat");
  await ops.getByRole("tab", { name: "Contrats clients" }).click();
  await ops.getByRole("button", { name: /^Valider le contrat de/ }).click();
  await ops
    .getByRole("dialog", { name: "Valider le contrat" })
    .getByRole("button", { name: "Valider le contrat" })
    .click();
  await ops.getByRole("tab", { name: "Grilles tarifaires" }).click();
  await expect(rows(ops)).not.toContainText("Attend le contrat");
});

test("GES-01: removing a line of a refused form does not move its error to another line", async ({
  page,
}) => {
  await signIn(page, fakes(), "operations");
  await page.goto("/fr/contrats/grilles/nouvelle");
  const base = (n: number) =>
    page.getByRole("group", { name: `Ligne ${n}` }).getByRole("textbox", { name: "Base (TND)" });
  await base(2).fill("abc");
  await page.getByRole("button", { name: "Préparer la grille" }).click();
  await expect(base(2)).toHaveAttribute("aria-invalid", "true");
  await page.getByRole("button", { name: "Retirer la ligne 1" }).click();
  await expect(base(1)).toHaveValue("abc");
  await expect(page.locator('main fieldset [aria-invalid="true"]')).toHaveCount(0);
});

test("BO-14 GES-01 a created grid is not created again while its page loads", async ({ page }) => {
  const f = fakes();
  const api = await signIn(page, f, "operations");
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    (url) => url.pathname === "/fr/contrats" && url.searchParams.has("_rsc"),
    async (route) => {
      await held;
      await route.continue().catch(() => {});
    },
  );
  await page.goto("/fr/contrats/grilles/nouvelle");
  await page.getByLabel(/^Date de départ/).fill("2027-01-01");
  const submit = page.locator("main form > button[type=submit]");
  const posts = () => api.calls.filter((c) => c.method === "POST" && c.path === "/v1/price-lists");
  const navigation = page.waitForRequest((r) => r.url().includes("nouvelle=1"));
  await submit.click();
  await navigation;
  await expect(submit).toBeDisabled();
  await submit.click({ force: true });
  release();
  await expect(page).toHaveURL(/\/fr\/contrats\?.*nouvelle=1/);
  expect(posts()).toHaveLength(1);
});
