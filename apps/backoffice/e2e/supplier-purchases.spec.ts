import { expect, test, type Page } from "@playwright/test";
import { BLANK_PNG } from "./documents-fixtures";
import { errorReply } from "./drivers-fixtures";
import { LOCALES, VIEWPORTS, axe, checkPage, fakeApi, me, overflow } from "./helpers";
import {
  D_INVOICE,
  E_FUEL,
  E_OIL,
  E_TYRES,
  P_CLOSED,
  P_GARAGE,
  purchaseFiles,
  purchasesFake,
} from "./supplier-purchases-fixtures";
import { TODAY, onToday } from "./today";

// GES-10 (A35, DR02): the supplier purchases, against a faked /v1. The page clock is fixed.

async function open(page: Page, role: string, path = "/fr/achats") {
  const fake = purchasesFake();
  await onToday(page);
  const api = await fakeApi(page, { me: me(role), handlers: [fake.handler] });
  const files = await purchaseFiles(page, fake);
  await page.goto(path);
  return { api, state: fake.state, files };
}

const main = (page: Page) => page.locator("main");
const rows = (page: Page) => page.locator("main tbody tr");
const row = (page: Page, text: string) => rows(page).filter({ hasText: text });
const dialog = (page: Page) => page.getByRole("dialog");
const inDialog = (page: Page, name: string) =>
  dialog(page).getByRole("button", { name, exact: true });
const field = (page: Page, label: RegExp | string) =>
  dialog(page).getByLabel(label, { exact: typeof label === "string" });
const boxes = (page: Page) => dialog(page).getByRole("checkbox");
const box = (page: Page, amount: string) =>
  dialog(page).getByRole("checkbox", { name: new RegExp(amount) });
const group = (page: Page) =>
  dialog(page).getByRole("group", { name: "Dépenses de flotte couvertes" });
const said = (page: Page, text: string) => page.getByRole("status").filter({ hasText: text });
const add = (page: Page) =>
  main(page).getByRole("button", { name: "Ajouter un achat", exact: true });

async function fill(page: Page, amount = "450,000") {
  await add(page).click();
  await field(page, /^Fournisseur/).fill("Garage Ben Salah");
  await field(page, /^Montant/).fill(amount);
}

test("GES-10 the accountant adds a purchase covering two expenses: list, total and the Dépenses line", async ({
  page,
}) => {
  const { api, state } = await open(page, "accountant");
  await expect(rows(page)).toHaveCount(2);
  await expect(page.getByTestId("purchase-total")).toContainText("1 694,750 TND");
  await expect(page.getByTestId("purchase-count")).toHaveText("2 achats");

  await add(page).click();
  await expect(field(page, /^Date de l'achat/)).toHaveValue(TODAY);
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page)).toContainText("Indiquez le fournisseur.");
  await expect(dialog(page)).toContainText("Montant invalide");
  await expect(field(page, /^Fournisseur/)).toBeFocused();
  expect(state.writes).toEqual([]);
  await expect(dialog(page).locator("datalist option")).toHaveCount(2);

  await field(page, /^Fournisseur/).fill("Garage Ben Salah");
  await field(page, /^Numéro de facture/).fill(" GB-118 ");
  await field(page, /^Montant/).fill("450,000");
  await field(page, /^Ce qui a été acheté/).fill("Pneus et vidange");
  await expect(boxes(page)).toHaveCount(3);
  await box(page, "320,000").check();
  await box(page, "85,500").check();
  await expect(page.getByTestId("ticked")).toContainText("2 dépenses cochées");
  await expect(page.getByTestId("ticked")).toContainText("405,500 TND");
  await inDialog(page, "Ajouter").click();

  await expect(said(page, "Achat ajouté.")).toBeFocused();
  await expect(rows(page)).toHaveCount(3);
  await expect(row(page, "Garage Ben Salah")).toContainText("GB-118");
  await expect(row(page, "Garage Ben Salah")).toContainText("2 dépenses");
  await expect(row(page, "Garage Ben Salah")).toContainText("405,500 TND");
  await expect(row(page, "Garage Ben Salah")).toContainText("450,000 TND");
  await expect(page.getByTestId("purchase-total")).toContainText("2 144,750 TND");
  expect(state.writes.map((w) => w.body)).toEqual([
    {
      supplier: "Garage Ben Salah",
      reference: "GB-118",
      bought_on: TODAY,
      amount_millimes: 450_000,
      note: "Pneus et vidange",
      expense_ids: [E_TYRES, E_OIL],
    },
  ]);

  await page.goto("/fr/flotte?vue=depenses");
  const line = main(page).getByRole("link", { name: "Achat : Garage Ben Salah · GB-118" });
  await expect(line).toHaveCount(2);
  await line.first().click();
  await expect(page).toHaveURL(/\/fr\/achats\?q=GB-118$/);
  await expect(rows(page)).toHaveCount(1);
  expect(api.unexpected).toEqual([]);
});

test("GES-10 the accountant corrects a purchase, then removes it after confirmation", async ({
  page,
}) => {
  const { api, state } = await open(page, "accountant");
  await row(page, "Papeterie")
    .getByRole("button", { name: /^Modifier/ })
    .click();
  await expect(field(page, /^Montant/)).toHaveValue("214,750");
  await field(page, /^Montant/).fill("500,000");
  await box(page, "60,000").check();
  await inDialog(page, "Enregistrer").click();
  await expect(said(page, "Achat enregistré.")).toBeFocused();
  await expect(row(page, "Papeterie")).toContainText("500,000 TND");
  expect(state.writes.at(-1)).toMatchObject({
    method: "PATCH",
    path: `/v1/supplier-purchases/${P_GARAGE}`,
  });
  expect(state.writes.at(-1)!.body).toEqual({
    amount_millimes: 500_000,
    add_expense_ids: [E_FUEL],
  });

  // The covered one stays offered, ticked; unticked it is let go.
  await row(page, "Papeterie")
    .getByRole("button", { name: /^Modifier/ })
    .click();
  await expect(boxes(page)).toHaveCount(3);
  await expect(box(page, "60,000")).toBeChecked();
  await box(page, "60,000").uncheck();
  await inDialog(page, "Enregistrer").click();
  await expect(dialog(page)).toHaveCount(0);
  expect(state.writes.at(-1)!.body).toEqual({ remove_expense_ids: [E_FUEL] });

  await row(page, "Papeterie")
    .getByRole("button", { name: /^Retirer/ })
    .click();
  await expect(dialog(page)).toContainText("Retirer cet achat ?");
  await inDialog(page, "Annuler").click();
  await expect(rows(page)).toHaveCount(2);
  await row(page, "Papeterie")
    .getByRole("button", { name: /^Retirer/ })
    .click();
  await expect(inDialog(page, "Retirer")).toHaveClass(/border-danger/);
  await inDialog(page, "Retirer").click();
  await expect(said(page, "Achat retiré.")).toBeFocused();
  await expect(rows(page)).toHaveCount(1);
  await expect(page.getByTestId("purchase-total")).toContainText("1 480,000 TND");
  expect(api.unexpected).toEqual([]);
});

test("GES-10 each refusal of the form is said at its field, and what was typed stays", async ({
  page,
}) => {
  const { state } = await open(page, "accountant");
  await fill(page);
  const refused = [
    ["bought_on", "futureDate", /^Date de l'achat/, /dans le futur/],
    ["bought_on", "monthClosed", /^Date de l'achat/, /est clôturé/],
    ["reference", "referenceTaken", /^Numéro de facture/, /a déjà un achat avec ce numéro/],
  ] as const;
  for (const [name, reason, label, text] of refused) {
    state.answers.push(errorReply(422, "RULE_REFUSED", [{ name, reason }]));
    await inDialog(page, "Ajouter").click();
    await expect(field(page, label)).toHaveAccessibleDescription(text);
    await expect(field(page, label)).toBeFocused();
  }
  await expect(field(page, /^Fournisseur/)).toHaveValue("Garage Ben Salah");
  await expect(field(page, /^Montant/)).toHaveValue("450,000");
  // A refusal ends the attempt: the next one has another key.
  expect(new Set(state.writes.map((w) => w.key)).size).toBe(3);
});

for (const reason of ["expenseTaken", "expenseNotFound"] as const) {
  test(`GES-10 ${reason}: the expenses are read again, the one gone is unticked, the rest stays`, async ({
    page,
  }) => {
    const { state } = await open(page, "accountant");
    await fill(page);
    await box(page, "320,000").check();
    await box(page, "85,500").check();
    // Somebody else takes the tyres, or removes them.
    state.expenses = state.expenses.filter((e) => e.id !== E_TYRES);
    state.answers.push(errorReply(422, "RULE_REFUSED", [{ name: "expense_ids", reason }]));
    await inDialog(page, "Ajouter").click();
    await expect(group(page)).toHaveAccessibleDescription(/La liste est actualisée/);
    await expect(boxes(page)).toHaveCount(2);
    await expect(box(page, "85,500")).toBeChecked();
    await expect(page.getByTestId("ticked")).toContainText("85,500 TND");
    await expect(field(page, /^Fournisseur/)).toHaveValue("Garage Ben Salah");
    await inDialog(page, "Ajouter").click();
    await expect(said(page, "Achat ajouté.")).toBeVisible();
    expect(state.writes.at(-1)!.body).toMatchObject({ expense_ids: [E_OIL] });
  });
}

/** The purchase of the first row covers this expense, or no longer does, by a colleague's hand. */
function colleague(state: Awaited<ReturnType<typeof open>>["state"], expense: string, on: boolean) {
  const mine = state.purchases.find((p) => p.id === P_GARAGE)!;
  const e = state.expenses.find((one) => one.id === expense)!;
  e.purchase = on ? { id: mine.id, supplier: mine.supplier, reference: mine.reference } : null;
  const { id, category, amount_millimes, spent_on, vehicle, supplier } = e;
  mine.expenses = mine.expenses.filter((one) => one.id !== expense);
  if (on) mine.expenses.push({ id, category, amount_millimes, spent_on, vehicle, supplier });
}
const refuseTicks = () =>
  errorReply(422, "RULE_REFUSED", [{ name: "add_expense_ids", reason: "expenseNotFound" }]);
const edit = (page: Page) =>
  row(page, "Papeterie")
    .getByRole("button", { name: /^Modifier/ })
    .click();

test("GES-10 an expense a colleague let go is unticked after a refusal, and only one's own tick is sent", async ({
  page,
}) => {
  const { state } = await open(page, "accountant");
  colleague(state, E_FUEL, true);
  await page.reload();
  await edit(page);
  await expect(box(page, "60,000")).toBeChecked();
  await box(page, "85,500").check();
  colleague(state, E_FUEL, false);
  state.answers.push(refuseTicks());
  await inDialog(page, "Enregistrer").click();
  await expect(box(page, "60,000")).not.toBeChecked();
  await expect(box(page, "85,500")).toBeChecked();
  await inDialog(page, "Enregistrer").click();
  await expect(dialog(page)).toHaveCount(0);
  expect(state.writes.at(-1)!.body).toEqual({ add_expense_ids: [E_OIL] });
});

test("GES-10 an expense a colleague added, seen after a refusal, can be unticked", async ({
  page,
}) => {
  const { state } = await open(page, "accountant");
  await edit(page);
  await box(page, "85,500").check();
  colleague(state, E_FUEL, true);
  state.answers.push(refuseTicks());
  await inDialog(page, "Enregistrer").click();
  await expect(box(page, "60,000")).toBeChecked();
  await box(page, "60,000").uncheck();
  await inDialog(page, "Enregistrer").click();
  await expect(dialog(page)).toHaveCount(0);
  expect(state.writes.at(-1)!.body).toEqual({
    add_expense_ids: [E_OIL],
    remove_expense_ids: [E_FUEL],
  });
});

for (const covered of [false, true]) {
  test(`GES-10 a lost answer, then ${covered ? "an unticked expense ticked back" : "a ticked expense unticked"}: the last choice wins`, async ({
    page,
  }) => {
    const { state } = await open(page, "accountant");
    if (covered) {
      colleague(state, E_FUEL, true);
      await page.reload();
    }
    await edit(page);
    await box(page, "60,000").setChecked(!covered);
    state.answers.push("abort");
    await inDialog(page, "Enregistrer").click();
    await expect(dialog(page)).toContainText("l'enregistrement n'est pas confirmé");
    await box(page, "60,000").setChecked(covered);
    await inDialog(page, "Enregistrer").click();
    await expect(dialog(page)).toHaveCount(0);
    const mine = state.purchases.find((p) => p.id === P_GARAGE)!;
    expect(mine.expenses.map((e) => e.id)).toEqual(covered ? [E_FUEL] : []);
  });
}

test("GES-10 an expense ticked while the list is read again stays ticked", async ({ page }) => {
  const { state } = await open(page, "accountant");
  state.expensePage = 2;
  await fill(page);
  await box(page, "320,000").check();
  await inDialog(page, "Afficher plus de dépenses").click();
  await expect(boxes(page)).toHaveCount(3);
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  await page.route("**/v1/fleet-expenses?*", async (route) => {
    await held;
    await route.fallback();
  });
  state.answers.push(
    errorReply(422, "RULE_REFUSED", [{ name: "expense_ids", reason: "expenseTaken" }]),
  );
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page)).toContainText("Chargement des dépenses");
  await box(page, "60,000").check();
  release();
  await expect(dialog(page)).not.toContainText("Chargement des dépenses");
  await expect(box(page, "60,000")).toBeChecked();
  await expect(page.getByTestId("ticked")).toContainText("380,000 TND");
});

test("GES-10 a second refusal while the list is read again: no false error", async ({ page }) => {
  const { state } = await open(page, "accountant");
  await fill(page);
  await box(page, "320,000").check();
  const waiting: (() => void)[] = [];
  await page.route("**/v1/fleet-expenses?*", async (route) => {
    await new Promise<void>((done) => waiting.push(done));
    await route.fallback();
  });
  const taken = errorReply(422, "RULE_REFUSED", [{ name: "expense_ids", reason: "expenseTaken" }]);
  state.answers.push(taken, taken);
  await inDialog(page, "Ajouter").click();
  await expect.poll(() => waiting.length).toBe(1);
  await inDialog(page, "Ajouter").click();
  await expect.poll(() => waiting.length).toBe(2);
  // The newer read answers first, the older one last.
  waiting[1]!();
  await expect(dialog(page)).not.toContainText("Chargement des dépenses");
  const late = page.waitForResponse(/\/v1\/fleet-expenses\?/);
  waiting[0]!();
  await late;
  await expect(box(page, "320,000")).toBeChecked();
  await expect(dialog(page)).not.toContainText("Impossible de charger les dépenses.");
});

test("GES-10 a removal in a month closed meanwhile says so", async ({ page }) => {
  const { state } = await open(page, "accountant");
  await row(page, "Papeterie")
    .getByRole("button", { name: /^Retirer/ })
    .click();
  state.answers.push(errorReply(409, "STATE_CONFLICT", [{ name: "id", reason: "monthClosed" }]));
  await inDialog(page, "Retirer").click();
  await expect(dialog(page)).toContainText("est clôturé en comptabilité");
  await inDialog(page, "Annuler").click();
  await expect(rows(page)).toHaveCount(2);
});

test("GES-10 expenses above the amount warn, in the form and the list, and save", async ({
  page,
}) => {
  const { state } = await open(page, "accountant");
  await fill(page, "300,000");
  const warning = dialog(page).getByText("dépassent le montant de l'achat");
  await box(page, "85,500").check();
  await expect(warning).toHaveCount(0);
  await box(page, "320,000").check();
  await expect(warning).toBeVisible();
  await inDialog(page, "Ajouter").click();
  await expect(said(page, "Achat ajouté.")).toBeVisible();
  await expect(row(page, "Garage Ben Salah")).toContainText("Dépasse l'achat");
  await expect(row(page, "Papeterie")).not.toContainText("Dépasse");
  expect(state.writes).toHaveLength(1);
});

test("GES-10 more expenses are loaded page by page, and the ticked ones stay ticked", async ({
  page,
}) => {
  const { state } = await open(page, "accountant");
  state.expensePage = 2;
  await fill(page);
  await expect(boxes(page)).toHaveCount(2);
  await box(page, "320,000").check();
  await inDialog(page, "Afficher plus de dépenses").click();
  await expect(boxes(page)).toHaveCount(3);
  await expect(box(page, "320,000")).toBeChecked();
  await expect(inDialog(page, "Afficher plus de dépenses")).toHaveCount(0);
  await box(page, "60,000").check();
  // After a refusal only the first page is read again, and the ticked one that is not on it.
  const reads = state.reads.length;
  state.answers.push(
    errorReply(422, "RULE_REFUSED", [{ name: "expense_ids", reason: "expenseTaken" }]),
  );
  await inDialog(page, "Ajouter").click();
  await expect(group(page)).toHaveAccessibleDescription(/actualisée/);
  await expect(inDialog(page, "Afficher plus de dépenses")).toBeEnabled();
  expect(state.reads.slice(reads).map((r) => r.path)).toEqual([
    "/v1/fleet-expenses",
    `/v1/fleet-expenses/${E_FUEL}`,
  ]);
  await expect(boxes(page)).toHaveCount(3);
  await expect(box(page, "60,000")).toBeChecked();
});

test("GES-10 the expenses cannot be read after a refusal: trying again unticks the one gone", async ({
  page,
}) => {
  const { state } = await open(page, "accountant");
  await fill(page);
  await box(page, "320,000").check();
  await box(page, "85,500").check();
  state.expenses = state.expenses.filter((e) => e.id !== E_TYRES);
  state.expensesDown = true;
  state.answers.push(
    errorReply(422, "RULE_REFUSED", [{ name: "expense_ids", reason: "expenseTaken" }]),
  );
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page)).toContainText("Impossible de charger les dépenses.");
  state.expensesDown = false;
  await inDialog(page, "Réessayer").click();
  await expect(boxes(page)).toHaveCount(2);
  await expect(page.getByTestId("ticked")).toContainText("85,500 TND");
});

test("GES-10 an expense a colleague covers meanwhile with the same purchase is kept", async ({
  page,
}) => {
  const { state } = await open(page, "accountant");
  await expect(rows(page)).toHaveCount(2);
  const mine = state.purchases.find((p) => p.id === P_GARAGE)!;
  const fuel = state.expenses.find((e) => e.id === E_FUEL)!;
  fuel.purchase = { id: mine.id, supplier: mine.supplier, reference: mine.reference };
  const { id, category, amount_millimes, spent_on, vehicle, supplier } = fuel;
  mine.expenses = [{ id, category, amount_millimes, spent_on, vehicle, supplier }];
  await row(page, "Papeterie")
    .getByRole("button", { name: /^Modifier/ })
    .click();
  await box(page, "85,500").check();
  state.answers.push(
    errorReply(422, "RULE_REFUSED", [{ name: "add_expense_ids", reason: "expenseNotFound" }]),
  );
  await inDialog(page, "Enregistrer").click();
  await expect(group(page)).toHaveAccessibleDescription(/actualisée/);
  await expect(box(page, "60,000")).toBeChecked();
  await inDialog(page, "Enregistrer").click();
  await expect(dialog(page)).toHaveCount(0);
  expect(state.writes.at(-1)!.body).toEqual({ add_expense_ids: [E_OIL] });
  expect(state.purchases.find((p) => p.id === P_GARAGE)!.expenses).toHaveLength(2);
});

test("GES-10 the list is loaded page by page", async ({ page }) => {
  const { state } = await open(page, "accountant", "/fr/flotte?vue=depenses");
  state.purchasePage = 1;
  await page.goto("/fr/achats");
  await expect(rows(page)).toHaveCount(1);
  await expect(page.getByTestId("purchase-count")).toHaveText("2 achats");
  await main(page).getByRole("button", { name: "Afficher plus" }).click();
  await expect(rows(page)).toHaveCount(2);
});

for (const role of ["management", "operations", "admin"] as const) {
  test(`GES-10 the ${role} reads and writes nothing`, async ({ page }) => {
    const { api, state } = await open(page, role);
    await expect(rows(page)).toHaveCount(2);
    await expect(add(page)).toHaveCount(0);
    await expect(main(page).getByRole("button", { name: /^(Modifier|Retirer)/ })).toHaveCount(0);
    await row(page, "Papeterie").getByRole("button", { name: /^Voir/ }).click();
    await expect(dialog(page)).toContainText("FA-2026-0412");
    await expect(dialog(page)).toContainText("214,750 TND");
    await expect(dialog(page).locator("input, textarea, select")).toHaveCount(0);
    await inDialog(page, "Fermer").click();
    await expect(dialog(page)).toHaveCount(0);
    expect(state.writes).toEqual([]);
    expect(api.unexpected).toEqual([]);
  });
}

test("GES-10 logistics has no access, no menu item, and the Dépenses line is no link", async ({
  page,
}) => {
  const { api, state } = await open(page, "logistics");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
  await expect(
    page.getByRole("navigation", { name: "Back-office" }).getByRole("link", { name: "Achats" }),
  ).toHaveCount(0);
  expect(api.calls.filter((c) => c.path.startsWith("/v1/supplier"))).toEqual([]);
  state.expenses[0]!.purchase = { id: P_GARAGE, supplier: "Papeterie El Amen", reference: null };
  await page.goto("/fr/flotte?vue=depenses");
  await expect(main(page)).toContainText("Achat : Papeterie El Amen");
  await expect(main(page).getByRole("link", { name: /^Achat/ })).toHaveCount(0);
});

test("GES-10 a closed month is locked: read only, also for the accountant", async ({ page }) => {
  await open(page, "accountant");
  const closed = row(page, "Emballages");
  await expect(closed).toContainText("Mois clôturé");
  await expect(closed.getByRole("button", { name: /^(Modifier|Retirer)/ })).toHaveCount(0);
  await closed.getByRole("button", { name: /^Voir/ }).click();
  await expect(dialog(page)).toContainText("ne peut plus être modifié");
});

test("GES-10 filters picked quickly one after the other are all kept", async ({ page }) => {
  const { state } = await open(page, "management");
  await expect(rows(page)).toHaveCount(2);
  await main(page).getByLabel("Fournisseur ou numéro").fill("778");
  await main(page).getByLabel("Du", { exact: true }).fill("2026-10-01");
  await main(page).getByLabel("Au", { exact: true }).fill("2026-10-31");
  await expect(page).toHaveURL(/q=778&du=2026-10-01&au=2026-10-31/);
  await expect(rows(page)).toHaveCount(1);
  await expect(page.getByTestId("purchase-total")).toContainText("1 480,000 TND");
  const last = state.reads.filter((r) => r.path === "/v1/supplier-purchases").at(-1)!.query;
  expect(Object.fromEntries(last)).toEqual({ q: "778", from: "2026-10-01", to: "2026-10-31" });
  await main(page).getByLabel("Au", { exact: true }).fill("2026-09-01");
  await expect(main(page)).toContainText("La date de fin est avant la date de début.");
  await main(page).getByRole("button", { name: "Effacer les filtres" }).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(main(page).getByLabel("Fournisseur ou numéro")).toHaveValue("");
});

test("GES-10 a lost answer: sent again with the same key, one purchase", async ({ page }) => {
  const { state } = await open(page, "accountant");
  state.answers.push("abort");
  await fill(page);
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page)).toContainText("l'enregistrement n'est pas confirmé");
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page)).toHaveCount(0);
  expect(state.writes).toHaveLength(2);
  expect(state.writes[1]!.key).toBe(state.writes[0]!.key);
  await expect(rows(page)).toHaveCount(3);
});

test("GES-10 a correction whose answer was lost: a value put back is sent too", async ({
  page,
}) => {
  const { state } = await open(page, "accountant");
  await row(page, "Papeterie")
    .getByRole("button", { name: /^Modifier/ })
    .click();
  await field(page, /^Montant/).fill("500,000");
  state.answers.push("abort");
  await inDialog(page, "Enregistrer").click();
  await expect(dialog(page)).toContainText("l'enregistrement n'est pas confirmé");
  await field(page, /^Montant/).fill("214,750");
  await inDialog(page, "Enregistrer").click();
  await expect(dialog(page)).toHaveCount(0);
  expect(state.writes).toHaveLength(2);
  expect(state.writes[1]!.body).toMatchObject({ amount_millimes: 214_750 });
  await expect(row(page, "Papeterie")).toContainText("214,750 TND");
});

const png = { name: "bon-livraison.png", mimeType: "image/png", buffer: BLANK_PNG };
const pick = (page: Page) => dialog(page).locator('input[type="file"]').setInputFiles(png);
const attach = (page: Page, supplier: string) =>
  row(page, supplier).getByRole("button", { name: /^Joindre un fichier/ });
const tiles = (page: Page, supplier: string) =>
  row(page, supplier).getByRole("button", { name: /\.(pdf|png)/ });
const refusedByScan = {
  status: 422,
  body: {
    error: {
      code: "RULE_REFUSED",
      message: "SERVER TEXT, never shown",
      fields: [{ name: "file", reason: "infected" }],
      trace_id: "tr-e2e",
    },
  },
};

for (const [month, supplier, id] of [
  ["an open month", "Papeterie", P_GARAGE],
  ["a closed month", "Emballages", P_CLOSED],
] as const) {
  test(`GES-10 DR31 the accountant attaches a file to a purchase of ${month}`, async ({ page }) => {
    const { api, state, files } = await open(page, "accountant");
    const before = id === P_GARAGE ? 1 : 0;
    await expect(tiles(page, supplier)).toHaveCount(before);
    const reads = state.reads.length;
    await attach(page, supplier).click();
    await inDialog(page, "Envoyer le fichier").click();
    await expect(dialog(page)).toContainText("Choisissez un fichier.");
    expect(files.uploads).toEqual([]);
    await pick(page);
    await inDialog(page, "Envoyer le fichier").click();
    await expect(said(page, "Fichier ajouté.")).toBeFocused();
    await expect(tiles(page, supplier)).toHaveCount(before + 1);
    expect(state.reads.length).toBeGreaterThan(reads);
    expect(files.uploads).toHaveLength(1);
    expect(files.uploads[0]!.body).toContain("purchase_document");
    expect(files.uploads[0]!.body).toContain(id);
    expect(state.writes).toEqual([]);
    expect(api.unexpected).toEqual([]);
  });
}

test("GES-10 add with a file: the purchase first, then the file", async ({ page }) => {
  const { state, files } = await open(page, "accountant");
  await fill(page);
  await pick(page);
  await inDialog(page, "Ajouter").click();
  await expect(said(page, "Achat ajouté.")).toBeFocused();
  await expect(tiles(page, "Garage Ben Salah")).toHaveCount(1);
  expect(state.writes).toHaveLength(1);
  expect(files.uploads).toHaveLength(1);
  expect(files.uploads[0]!.body).toContain(state.purchases.at(-1)!.id);
});

test("GES-10 the file refused by the scan is sent again, and the purchase is not created twice", async ({
  page,
}) => {
  const { state, files } = await open(page, "accountant");
  files.answers.push(refusedByScan);
  await fill(page);
  await pick(page);
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page)).toContainText("L'achat est enregistré, mais le fichier");
  await expect(field(page, /^Montant/)).toHaveCount(0);
  await expect(rows(page)).toHaveCount(3);
  await pick(page);
  await inDialog(page, "Renvoyer le fichier").click();
  await expect(said(page, "Achat ajouté.")).toBeFocused();
  expect(state.writes).toHaveLength(1);
  expect(files.uploads).toHaveLength(2);
  await expect(tiles(page, "Garage Ben Salah")).toHaveCount(1);
});

test("GES-10 the file can be given up: the purchase stays, once", async ({ page }) => {
  const { state, files } = await open(page, "accountant");
  files.answers.push({ status: 503, body: {} });
  await fill(page);
  await pick(page);
  await inDialog(page, "Ajouter").click();
  await inDialog(page, "Terminer sans fichier").click();
  await expect(said(page, "Achat ajouté sans fichier.")).toBeFocused();
  await expect(rows(page)).toHaveCount(3);
  expect(state.writes).toHaveLength(1);
});

test("GES-10 while the file is on its way nothing says that it was not sent", async ({ page }) => {
  const { files } = await open(page, "accountant");
  let release = () => {};
  files.held = new Promise((done) => (release = done));
  await fill(page);
  await pick(page);
  await inDialog(page, "Ajouter").click();
  await expect.poll(() => files.uploads.length).toBe(1);
  await expect(inDialog(page, "Envoi et analyse antivirus…")).toBeVisible();
  await expect(dialog(page)).not.toContainText("n'a pas été envoyé");
  release();
  await expect(said(page, "Achat ajouté.")).toBeFocused();
});

test("GES-10 R202 a file whose answer was lost, given up: the notice asks to check the list", async ({
  page,
}) => {
  const { files } = await open(page, "accountant");
  files.answers.push("abort");
  await fill(page);
  await pick(page);
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page)).toContainText("nous ne savons pas si le fichier est arrivé");
  await expect(dialog(page)).not.toContainText("n'a pas été envoyé");
  await expect(
    dialog(page).getByRole("alert").filter({
      hasText:
        "Nous ne savons pas si le fichier est arrivé. Renvoyez le même fichier : il ne sera pas ajouté deux fois.",
    }),
  ).toBeVisible();
  await expect(dialog(page)).not.toContainText("L'envoi n'a pas abouti");
  // the same file sent again keeps its key
  files.answers.push("abort");
  await inDialog(page, "Renvoyer le fichier").click();
  await expect.poll(() => files.uploads.length).toBe(2);
  expect(files.uploads[1]!.key).toBe(files.uploads[0]!.key);
  // another file is chosen, then given up: the first one may still be stored
  await pick(page);
  await expect(dialog(page)).toContainText("nous ne savons pas si le fichier est arrivé");
  await inDialog(page, "Terminer sans fichier").click();
  await expect(
    said(page, "Achat ajouté. Vérifiez dans la liste si le fichier est arrivé."),
  ).toBeFocused();
});

test("GES-10 the correction form has no file field", async ({ page }) => {
  await open(page, "accountant");
  await row(page, "Papeterie")
    .getByRole("button", { name: /^Modifier/ })
    .click();
  await expect(field(page, /^Montant/)).toBeVisible();
  await expect(dialog(page).locator('input[type="file"]')).toHaveCount(0);
});

test("GES-10 DR31 operations opens the files, in the list and in the record, and attaches none", async ({
  page,
}) => {
  const { api, files } = await open(page, "operations");
  await expect(rows(page)).toHaveCount(2);
  await expect(main(page).getByRole("button", { name: /^Joindre/ })).toHaveCount(0);
  await expect(tiles(page, "Emballages")).toHaveCount(0);
  expect(files.opened).toEqual([]);
  // The API gives no size: the tile names the format alone, never a made-up one.
  await expect(tiles(page, "Papeterie")).toHaveText("facture-el-amen.pdfPDF");
  const first = page.waitForEvent("download");
  await tiles(page, "Papeterie").click();
  expect((await first).suggestedFilename()).toBe("facture-el-amen.pdf");
  expect(files.opened).toEqual([`/v1/documents/upload/${D_INVOICE}/file`]);
  await row(page, "Papeterie").getByRole("button", { name: /^Voir/ }).click();
  await expect(dialog(page).getByRole("button", { name: /facture-el-amen\.pdf/ })).toBeVisible();
  expect(api.unexpected).toEqual([]);
});

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
  for (const size of VIEWPORTS) {
    test(`GES-10 ${locale.code} ${size.width}: the list, the form and the record pass axe without sideways scroll`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      const { state } = await open(page, "accountant", "/fr/flotte?vue=depenses");
      state.purchases[0]!.supplier = "Société Tunisienne des Fournitures Industrielles";
      state.purchases[0]!.expenses_total_millimes = 900_000;
      state.purchases[0]!.expenses = [
        {
          id: E_TYRES,
          category: "maintenance",
          amount_millimes: 900_000,
          spent_on: "2026-12-19",
          vehicle: null,
          supplier: null,
        },
      ];
      await page.goto(`/${locale.code}/achats`);
      await expect(rows(page)).toHaveCount(2);
      await checkPage(page, locale);
      // The first button of the page is the add; in a row it is edit (open month) or view (closed).
      await rows(page)
        .first()
        .getByRole("button", { name: /^(Modifier|Voir|تعديل|عرض)/ })
        .click();
      await expect(boxes(page).first()).toBeVisible();
      expect(await axe(page), "axe violations in the form").toEqual([]);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      await page.keyboard.press("Escape");
      await rows(page)
        .nth(1)
        .getByRole("button", { name: /^(Modifier|Voir|تعديل|عرض)/ })
        .click();
      await expect(dialog(page)).toBeVisible();
      expect(await axe(page), "axe violations in the record").toEqual([]);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      await page.keyboard.press("Escape");
      await rows(page)
        .first()
        .getByRole("button", { name: /^(Joindre|إرفاق)/ })
        .click();
      await expect(dialog(page)).toBeVisible();
      expect(await axe(page), "axe violations in the attach dialog").toEqual([]);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    });
  }
}
