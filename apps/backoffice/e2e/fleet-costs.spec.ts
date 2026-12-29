import { writeFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { JOURNAL, MONTHS } from "./accounting-fixtures";
import { documents, library } from "./documents-fixtures";
import { errorReply, SAMI } from "./drivers-fixtures";
import {
  E_CLOSED,
  E_FUEL,
  M_BRAKES,
  NOW,
  V_MEHDI,
  V_SAMI,
  costsFake,
  receipts,
} from "./fleet-costs-fixtures";
import { fleetFake } from "./fleet-fixtures";
import { LOCALES, VIEWPORTS, axe, checkPage, fakeApi, me, overflow } from "./helpers";

// GES-07 (A27, A24, DR19, DR31): mileage, maintenance, equipment and expenses of the fleet, against a faked /v1. The page clock is fixed.

const TODAY = "2026-12-23";

async function open(page: Page, role: string, path = "/fr/flotte") {
  const costs = costsFake();
  const fleet = fleetFake();
  await page.clock.setFixedTime(new Date(NOW));
  const api = await fakeApi(page, {
    me: me(role),
    handlers: [costs.handler, fleet.handler],
  });
  const docs = await receipts(page, costs);
  await page.goto(path);
  return { api, costs: costs.state, fleet: fleet.state, docs };
}

const UNSURE =
  "Nous ne savons pas si le fichier est arrivé. Renvoyez le même fichier : il ne sera pas ajouté deux fois.";
const rows = (page: Page) => page.locator("main tbody tr");
const row = (page: Page, text: string) => rows(page).filter({ hasText: text });
const dialog = (page: Page) => page.getByRole("dialog");
const tabs = (page: Page) => page.getByRole("tablist").getByRole("tab");
const main = (page: Page) => page.locator("main");
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });
const inDialog = (page: Page, name: string) =>
  dialog(page).getByRole("button", { name, exact: true });
const field = (page: Page, label: RegExp | string) =>
  dialog(page).getByLabel(label, { exact: typeof label === "string" });
const pdf = { name: "facture.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4") };
const pick = (page: Page, file = pdf) =>
  dialog(page).locator('input[type="file"]').setInputFiles(file);
const writesTo = <T extends { method: string; path: string }>(
  writes: T[],
  path: string,
  method = "POST",
) => writes.filter((w) => w.path === path && w.method === method);
/** The button of the page's header: the add of the tab on screen. */
const headerAdd = (page: Page) =>
  page.locator("main h1").locator("xpath=../..").getByRole("button").first();

const ALL_TABS = ["Véhicules", "Entretiens", "Matériel", "Dépenses"];

for (const role of ["management", "operations", "logistics", "admin"] as const) {
  const writes = role === "logistics" || role === "admin";
  test(`GES-07 DR19 the ${role} reads every tab and ${writes ? "writes" : "changes nothing"}`, async ({
    page,
  }) => {
    const { api } = await open(page, role);
    await expect(tabs(page)).toHaveText(ALL_TABS);
    const views = [
      ["Entretiens", "Ajouter un entretien", "vue=entretiens"],
      ["Matériel", "Ajouter du matériel", "vue=materiel"],
      ["Dépenses", "Ajouter une dépense", "vue=depenses"],
    ] as const;
    for (const [name, add, search] of views) {
      await page.getByRole("tab", { name }).click();
      await expect(page).toHaveURL(new RegExp(`\\?${search}$`));
      await expect(rows(page).first()).toBeVisible();
      await expect(button(page, add)).toHaveCount(writes ? 1 : 0);
      await expect(main(page).getByRole("button", { name: /^Modifier/ })).toHaveCount(
        writes ? (await rows(page).count()) - (name === "Dépenses" ? 1 : 0) : 0,
      );
    }
    expect(api.unexpected).toEqual([]);
  });
}

test("GES-07 DR31 the accountant has Flotte in the menu and the expenses only, and asks nothing else of the fleet", async ({
  page,
}) => {
  const { api, docs, costs } = await open(page, "accountant");
  await expect(
    page.getByRole("navigation", { name: "Back-office" }).getByRole("link", { name: "Flotte" }),
  ).toBeVisible();
  await expect(tabs(page)).toHaveText(["Dépenses"]);
  await expect(rows(page)).toHaveCount(3);
  await expect(main(page).getByLabel("Véhicule", { exact: true })).toHaveCount(0);
  await expect(rows(page).getByRole("link")).toHaveCount(0);
  await expect(button(page, "Ajouter une dépense")).toHaveCount(0);
  await expect(main(page).getByRole("button", { name: /^(Modifier|Retirer)/ })).toHaveCount(0);

  // A receipt added later, also on the month that is closed.
  await row(page, "Assurance")
    .getByRole("button", { name: /^Joindre un justificatif/ })
    .click();
  await inDialog(page, "Envoyer le justificatif").click();
  await expect(dialog(page)).toContainText("Choisissez un fichier.");
  expect(docs.uploads).toEqual([]);
  await pick(page);
  await inDialog(page, "Envoyer le justificatif").click();
  await expect(page.getByRole("status").filter({ hasText: "Justificatif ajouté." })).toBeFocused();
  await expect(row(page, "Assurance")).not.toContainText("Sans justificatif");
  expect(docs.uploads).toHaveLength(1);
  expect(docs.uploads[0]!.body).toContain("expense_receipt");

  await page.goto(`/fr/flotte/${V_SAMI}`);
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
  await page.goto("/fr/flotte?vue=materiel");
  await expect(tabs(page)).toHaveText(["Dépenses"]);
  await expect(rows(page)).toHaveCount(3);
  const asked = [...new Set(api.calls.map((c) => c.path))];
  expect(
    asked.filter((p) => /vehicle|equipment|drivers/.test(p)),
    "routes of DR19",
  ).toEqual([]);
  expect(costs.writes).toEqual([]);
  expect(api.unexpected).toEqual([]);
});

test("GES-07 DR19 the cashier gets no access and no expense is asked", async ({ page }) => {
  const { api } = await open(page, "cashier", "/fr/flotte?vue=depenses");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
  expect(api.calls.filter((c) => c.path.startsWith("/v1/fleet"))).toEqual([]);
});

test("GES-07 A27 the vehicles: mileage, next maintenance with its state, and the two banners", async ({
  page,
}) => {
  await open(page, "management");
  await expect(main(page)).toContainText("2 entretiens à faire bientôt ou en retard.");
  await expect(row(page, "123 TU 4567")).toContainText("18 240 km");
  await expect(row(page, "123 TU 4567")).toContainText("20 000 km");
  await expect(row(page, "123 TU 4567")).not.toContainText(/En retard|Bientôt/);
  await expect(row(page, "118 TU 9921")).toContainText("En retard");
  await expect(row(page, "215 TU 8730")).toContainText("Bientôt");
  await expect(row(page, "215 TU 8730")).toContainText("10 janv. 2027");
  await expect(row(page, "Utilitaire léger")).toContainText("Non relevé");
  await expect(row(page, "Utilitaire léger")).toContainText("Aucun prévu");
  await page.getByRole("link", { name: "Voir les entretiens" }).click();
  await expect(page).toHaveURL(/vue=entretiens$/);
});

test("GES-07 A27 maintenance: done view, mark as done with the day and km, then remove after confirmation", async ({
  page,
}) => {
  const { api, costs } = await open(page, "logistics", "/fr/flotte?vue=entretiens");
  await expect(rows(page)).toHaveCount(3);
  await expect(row(page, "Freins avant")).toContainText("En retard");
  await button(page, "Marquer comme fait : Freins avant").click();
  await expect(field(page, /^Fait le/)).toHaveValue(TODAY);
  await field(page, "Kilométrage à la réalisation (km)").fill("22 910");
  await inDialog(page, "Marquer comme fait").click();
  await expect(page.getByRole("status").filter({ hasText: "Entretien enregistré." })).toBeFocused();
  await expect(rows(page)).toHaveCount(2);
  expect(costs.writes.at(-1)).toMatchObject({
    method: "PATCH",
    path: `/v1/vehicle-maintenance/${M_BRAKES}`,
    body: { done_on: TODAY, done_km: 22_910 },
  });
  await button(page, "Faits").click();
  await expect(page).toHaveURL(/etat=faits/);
  await expect(row(page, "Freins avant")).toContainText("22 910 km");

  await button(page, "Retirer : Chaîne").click();
  await expect(dialog(page)).toContainText("Retirer cet entretien ?");
  await inDialog(page, "Annuler").click();
  expect(writesTo(costs.writes, `/v1/vehicle-maintenance/a1aa`, "DELETE")).toEqual([]);
  await button(page, "Retirer : Chaîne").click();
  await expect(inDialog(page, "Retirer")).toHaveClass(/border-danger/);
  await inDialog(page, "Retirer").click();
  await expect(row(page, "Chaîne")).toHaveCount(0);
  expect(api.unexpected).toEqual([]);
});

test("GES-07 A27 maintenance: the rules of the form, and an odometer refusal said under the km", async ({
  page,
}) => {
  const { costs } = await open(page, "admin", "/fr/flotte?vue=entretiens");
  await button(page, "Ajouter un entretien").click();
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page)).toContainText("Choisissez un véhicule.");
  await expect(dialog(page)).toContainText("Indiquez le travail à faire.");
  await expect(dialog(page)).toContainText("Indiquez une date ou un kilométrage prévu.");
  await expect(field(page, /^Véhicule/)).toBeFocused();
  expect(costs.writes).toEqual([]);

  await field(page, /^Véhicule/).selectOption(V_SAMI);
  await field(page, /^Travail/).fill("Courroie");
  await field(page, /^Fait le/).fill("2026-12-01");
  await field(page, "Kilométrage à la réalisation (km)").fill("100");
  costs.answers.maintenance.push(
    errorReply(422, "RULE_REFUSED", [{ name: "done_km", reason: "mileageBelowEarlier" }]),
  );
  await inDialog(page, "Ajouter").click();
  await expect(field(page, "Kilométrage à la réalisation (km)")).toHaveAccessibleDescription(
    /inférieur à un relevé d'un jour antérieur/,
  );
  await expect(field(page, "Kilométrage à la réalisation (km)")).toBeFocused();
  await expect(dialog(page)).not.toContainText("SERVER TEXT");
  await field(page, "Kilométrage à la réalisation (km)").fill("18 300");
  await inDialog(page, "Ajouter").click();
  await expect(page.getByRole("status").filter({ hasText: "Entretien ajouté." })).toBeVisible();
  const [first, second] = writesTo(costs.writes, "/v1/vehicle-maintenance");
  expect(second).toMatchObject({ body: { done_km: 18_300, done_on: "2026-12-01" } });
  // A refusal ends the attempt: another content, another key.
  expect((first as { key?: string }).key).not.toBe((second as { key?: string }).key);
});

test("GES-07 A27 equipment: filters in the address, the holder changes, a lost item has none, a taken reference", async ({
  page,
}) => {
  const { api, costs } = await open(page, "logistics", "/fr/flotte?vue=materiel");
  await expect(rows(page)).toHaveCount(3);
  await expect(row(page, "Casque")).toContainText("Sami T.");
  await expect(row(page, "Gilet")).toContainText("Personne");

  await button(page, "Modifier : Casque").click();
  await field(page, "Détenu par").selectOption("vehicle");
  await field(page, /^Véhicule/).selectOption(V_MEHDI);
  await inDialog(page, "Enregistrer").click();
  await expect(row(page, "Casque")).toContainText("118 TU 9921");
  expect(costs.writes.at(-1)!.body).toEqual({ driver_id: null, vehicle_id: V_MEHDI });

  await button(page, "Modifier : Casque").click();
  await field(page, "État").selectOption("lost");
  await expect(field(page, "Détenu par")).toHaveCount(0);
  await expect(dialog(page)).toContainText("n'est détenu par personne");
  await inDialog(page, "Enregistrer").click();
  await expect(row(page, "Casque")).toContainText("Perdu");
  expect(costs.writes.at(-1)!.body).toEqual({ vehicle_id: null, condition: "lost" });

  await button(page, "Ajouter du matériel").click();
  await field(page, /^Nom/).fill("Sac");
  await field(page, "Référence (facultative)").fill("CAI-002");
  await field(page, "Détenu par").selectOption("driver");
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page)).toContainText("Choisissez un livreur.");
  await field(page, /^Livreur/).selectOption(SAMI.driver_id);
  costs.answers.equipment.push(
    errorReply(422, "RULE_REFUSED", [{ name: "reference", reason: "referenceTaken" }]),
  );
  await inDialog(page, "Ajouter").click();
  await expect(field(page, "Référence (facultative)")).toHaveAccessibleDescription(
    /a déjà cette référence/,
  );
  await field(page, "Référence (facultative)").fill("SAC-1");
  await inDialog(page, "Ajouter").click();
  await expect(row(page, "SAC-1")).toContainText("Sami T.");

  await main(page).getByLabel("État").selectOption("toRepair");
  await expect(page).toHaveURL(/etat=toRepair/);
  await expect(rows(page)).toHaveCount(1);
  await main(page).getByLabel("Nom ou référence").fill("zzz");
  await expect(page).toHaveURL(/q=zzz/);
  await expect(main(page)).toContainText("Aucun matériel ne correspond à ces filtres.");
  expect(api.unexpected).toEqual([]);
});

test("GES-07 A27 expenses: the filters live in the address, the total and count come from the server", async ({
  page,
}) => {
  const { costs } = await open(page, "operations", "/fr/flotte?vue=depenses");
  await expect(rows(page)).toHaveCount(3);
  await expect(page.getByTestId("expense-total")).toContainText("1 785,500 TND");
  await expect(page.getByTestId("expense-count")).toHaveText("3 dépenses");
  await expect(row(page, "Carburant")).toContainText("40,50 L");
  await expect(row(page, "Carburant")).toContainText("85,500 TND");
  await expect(row(page, "Carburant").getByRole("button", { name: /ticket-agil/ })).toBeVisible();

  await main(page).getByRole("checkbox", { name: "Sans justificatif seulement" }).click();
  await expect(page).toHaveURL(/justificatif=manquant/);
  await expect(rows(page)).toHaveCount(2);
  await main(page).getByLabel("Catégorie").selectOption("maintenance");
  await main(page).getByLabel("Véhicule", { exact: true }).selectOption(V_MEHDI);
  await main(page).getByLabel("Du").fill("2026-12-01");
  await expect(page).toHaveURL(/du=2026-12-01&vehicule=.*&categorie=maintenance/);
  await expect(rows(page)).toHaveCount(1);
  await expect(page.getByTestId("expense-total")).toContainText("1 240,000 TND");
  const last = costs.reads.filter((r) => r.path === "/v1/fleet-expenses").at(-1)!.query;
  expect(Object.fromEntries(last)).toEqual({
    from: "2026-12-01",
    vehicle_id: V_MEHDI,
    category: "maintenance",
    receipt: "missing",
  });
  await page.reload();
  await expect(main(page).getByLabel("Catégorie")).toHaveValue("maintenance");
  await main(page).getByLabel("Au").fill("2026-11-01");
  await expect(main(page)).toContainText("La date de fin est avant la date de début.");
  await button(page, "Effacer les filtres").click();
  await expect(rows(page)).toHaveCount(3);
});

/** The server never answers a page change, and a reload would be seen: filters must need neither. */
async function noPageChange(page: Page) {
  await page.route(
    (url) => url.searchParams.has("_rsc"),
    () => {}, // left without an answer
  );
  await page.evaluate(() => Object.assign(window, { sameDocument: true }));
  return () => page.evaluate(() => "sameDocument" in window);
}

test("GES-07 A27 expenses: filters picked quickly one after the other are all kept", async ({
  page,
}) => {
  await open(page, "operations", "/fr/flotte?vue=depenses");
  await expect(rows(page)).toHaveCount(3);
  const sameDocument = await noPageChange(page);
  await main(page).getByLabel("Catégorie").selectOption("maintenance");
  await main(page).getByLabel("Véhicule", { exact: true }).selectOption(V_MEHDI);
  await main(page).getByRole("checkbox", { name: "Sans justificatif seulement" }).click();
  await expect(page).toHaveURL(/vehicule=.*&categorie=maintenance&justificatif=manquant/);
  await expect(main(page).getByLabel("Catégorie")).toHaveValue("maintenance");
  await expect(main(page).getByLabel("Véhicule", { exact: true })).toHaveValue(V_MEHDI);
  await expect(rows(page)).toHaveCount(1);
  await button(page, "Effacer les filtres").click();
  await expect(rows(page)).toHaveCount(3);
  await page.goBack();
  await expect(main(page).getByLabel("Catégorie")).toHaveValue("maintenance");
  await expect(rows(page)).toHaveCount(1);
  expect(await sameDocument()).toBe(true);
});

test("GES-07 A27 equipment: filters picked quickly one after the other are all kept", async ({
  page,
}) => {
  await open(page, "logistics", "/fr/flotte?vue=materiel");
  await expect(rows(page).first()).toBeVisible();
  const sameDocument = await noPageChange(page);
  await main(page).getByLabel("État").selectOption("toRepair");
  await main(page).getByLabel("Détenu par le véhicule").selectOption(V_MEHDI);
  await main(page).getByLabel("Nom ou référence").fill("zzz");
  await expect(page).toHaveURL(/etat=toRepair&vehicule=.*&q=zzz/);
  expect(await sameDocument()).toBe(true);
});

test("GES-07 A27 maintenance: a vehicle picked right after the view keeps the view", async ({
  page,
}) => {
  await open(page, "logistics", "/fr/flotte?vue=entretiens");
  await expect(rows(page).first()).toBeVisible();
  const sameDocument = await noPageChange(page);
  await button(page, "Faits").click();
  await main(page).getByLabel("Véhicule", { exact: true }).selectOption(V_MEHDI);
  await expect(page).toHaveURL(/etat=faits&vehicule=/);
  expect(await sameDocument()).toBe(true);
});

async function fillFuel(page: Page) {
  await button(page, "Ajouter une dépense").click();
  await field(page, /^Catégorie/).selectOption("fuel");
  await field(page, /^Montant/).fill("72,300");
  await field(page, /^Mode de paiement/).selectOption("cash");
  await field(page, /^Véhicule/).selectOption(V_SAMI);
  await field(page, "Litres (facultatif)").fill("31,25");
}

test("GES-07 A27 add a fuel expense with its receipt: the expense first, then the file", async ({
  page,
}) => {
  const { api, costs, docs } = await open(page, "logistics", "/fr/flotte?vue=depenses");
  await button(page, "Ajouter une dépense").click();
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page)).toContainText("Choisissez une catégorie.");
  await expect(dialog(page)).toContainText("Montant invalide");
  await inDialog(page, "Annuler").click();

  await fillFuel(page);
  await expect(field(page, /^Date de la dépense/)).toHaveValue(TODAY);
  await pick(page, { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("x") });
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page).getByRole("alert")).toBeVisible();
  expect(costs.writes).toEqual([]);
  await pick(page);
  await inDialog(page, "Ajouter").click();
  await expect(page.getByRole("status").filter({ hasText: "Dépense ajoutée." })).toBeFocused();
  const [post] = writesTo(costs.writes, "/v1/fleet-expenses");
  expect(post!.body).toEqual({
    category: "fuel",
    amount_millimes: 72_300,
    spent_on: TODAY,
    vehicle_id: V_SAMI,
    payment_method: "cash",
    fuel_ml: 31_250,
    mileage_km: null,
    supplier: null,
    note: null,
  });
  expect(docs.uploads).toHaveLength(1);
  expect(docs.uploads[0]!.body).toContain(costs.expenses[0]!.id);
  await expect(rows(page)).toHaveCount(4);
  await expect(page.getByTestId("expense-total")).toContainText("1 857,800 TND");
  expect(api.unexpected).toEqual([]);
});

test("GES-07 A27 the receipt fails: the dialog stays on the receipt and the expense is never created twice", async ({
  page,
}) => {
  const { costs, docs } = await open(page, "logistics", "/fr/flotte?vue=depenses");
  docs.answers.push({ status: 503, body: {} });
  await fillFuel(page);
  await pick(page);
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page)).toContainText("La dépense est enregistrée, mais le justificatif");
  await expect(dialog(page)).toContainText("Le service n'est pas disponible pour le moment");
  await expect(field(page, /^Montant/)).toHaveCount(0);
  await inDialog(page, "Renvoyer le justificatif").click();
  await expect(page.getByRole("status").filter({ hasText: "Dépense ajoutée." })).toBeVisible();
  expect(writesTo(costs.writes, "/v1/fleet-expenses")).toHaveLength(1);
  expect(docs.uploads).toHaveLength(2);
  expect(docs.uploads[0]!.key).toBe(docs.uploads[1]!.key);
});

for (const [title, answer, notice] of [
  ["not stored", { status: 503, body: {} }, "Dépense ajoutée sans justificatif."],
  [
    "answer lost",
    "abort",
    "Dépense ajoutée. Vérifiez dans la liste si le justificatif est arrivé.",
  ],
] as const)
  test(`GES-07 A27 the receipt can be given up (${title}): the expense stays, once, and says it has none`, async ({
    page,
  }) => {
    const { costs, docs } = await open(page, "logistics", "/fr/flotte?vue=depenses");
    docs.answers.push(answer);
    await fillFuel(page);
    await pick(page);
    await inDialog(page, "Ajouter").click();
    await inDialog(page, "Terminer sans justificatif").click();
    await expect(page.getByRole("status").filter({ hasText: notice })).toBeVisible();
    await expect(rows(page)).toHaveCount(4);
    await expect(rows(page).first()).toContainText("Sans justificatif");
    expect(writesTo(costs.writes, "/v1/fleet-expenses")).toHaveLength(1);
  });

test("GES-07 A27 a lost answer to the create: sent again unchanged, with the same key, one expense", async ({
  page,
}) => {
  const { costs } = await open(page, "logistics", "/fr/flotte?vue=depenses");
  costs.answers.expenses.push("abort");
  await fillFuel(page);
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page)).toContainText("l'enregistrement n'est pas confirmé");
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page)).toHaveCount(0);
  const posts = writesTo(costs.writes, "/v1/fleet-expenses") as { key?: string }[];
  expect(posts).toHaveLength(2);
  expect(posts[0]!.key).toBe(posts[1]!.key);
  await expect(rows(page)).toHaveCount(4);
});

for (const width of [1280, 360]) {
  test(`R202 GH-438 A27 a lost answer is said over the expense form at ${width} px, and the retry keeps its key`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 780 });
    const { costs } = await open(page, "logistics", "/fr/flotte?vue=depenses");
    costs.answers.expenses.push(
      errorReply(409, "STATE_CONFLICT", [{ name: "request", reason: "answerLost" }]),
    );
    await fillFuel(page);
    const form = page.getByRole("dialog", { name: "Ajouter une dépense" });
    const notice = page.getByRole("dialog", { name: "Demande déjà reçue" });
    await inDialog(page, "Ajouter").click();
    await expect(notice.getByRole("alert")).toContainText(
      "Votre première demande nous est bien parvenue",
    );
    await expect(notice.getByRole("button", { name: "Recharger la page" })).toBeVisible();
    expect(await axe(page), "axe violations").toEqual([]);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    // Escape closes the notice alone: what was typed stays.
    await page.keyboard.press("Escape");
    await expect(notice).toHaveCount(0);
    await expect(form.getByLabel(/^Montant/)).toHaveValue("72,300");
    // the form does not say that nothing was saved
    await expect(form.getByText("l'enregistrement n'est pas confirmé")).toBeVisible();
    await form.getByRole("button", { name: "Ajouter", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Dépense ajoutée" })).toBeVisible();
    const posts = writesTo(costs.writes, "/v1/fleet-expenses") as { key?: string }[];
    expect(posts).toHaveLength(2);
    expect(posts[1]!.key).toBe(posts[0]!.key);
  });
}

test("GES-07 A27 a closed month: no edit nor removal there, and a refusal is said under the date", async ({
  page,
}) => {
  const { costs } = await open(page, "admin", "/fr/flotte?vue=depenses");
  const closed = row(page, "Assurance");
  await expect(closed).toContainText("Mois clôturé");
  await expect(closed.getByRole("button", { name: /^(Modifier|Retirer)/ })).toHaveCount(0);
  await expect(closed.getByRole("button", { name: /^Joindre/ })).toBeVisible();

  await row(page, "Carburant")
    .getByRole("button", { name: /^Modifier/ })
    .click();
  await field(page, /^Date de la dépense/).fill("2026-10-02");
  costs.answers.expenses.push(
    errorReply(422, "RULE_REFUSED", [{ name: "spent_on", reason: "monthClosed" }]),
  );
  await inDialog(page, "Enregistrer").click();
  await expect(field(page, /^Date de la dépense/)).toHaveAccessibleDescription(/est clôturé/);
  await field(page, /^Date de la dépense/).fill("2026-12-19");
  await field(page, "Fournisseur (facultatif)").fill("Total Ariana");
  await inDialog(page, "Enregistrer").click();
  await expect(row(page, "Carburant")).toContainText("Total Ariana");
  expect(costs.writes.at(-1)).toMatchObject({
    method: "PATCH",
    path: `/v1/fleet-expenses/${E_FUEL}`,
    body: { spent_on: "2026-12-19", supplier: "Total Ariana" },
  });
  expect(Object.keys(costs.writes.at(-1)!.body as object)).toEqual(["spent_on", "supplier"]);

  await row(page, "Carburant")
    .getByRole("button", { name: /^Retirer/ })
    .click();
  costs.answers.expenses.push(
    errorReply(409, "STATE_CONFLICT", [{ name: "id", reason: "monthClosed" }]),
  );
  await inDialog(page, "Retirer").click();
  await expect(dialog(page)).toContainText("est clôturé en comptabilité");
  await inDialog(page, "Annuler").click();
  await row(page, "Carburant")
    .getByRole("button", { name: /^Retirer/ })
    .click();
  await inDialog(page, "Retirer").click();
  await expect(page.getByRole("status").filter({ hasText: "Dépense retirée." })).toBeFocused();
  await expect(rows(page)).toHaveCount(2);
});

test("GES-07 A27 the receipt opens the file of the document library", async ({ page }) => {
  const { docs } = await open(page, "management", "/fr/flotte?vue=depenses");
  const download = page.waitForEvent("download");
  await row(page, "Carburant")
    .getByRole("button", { name: /ticket-agil/ })
    .click();
  expect((await download).suggestedFilename()).toBe("ticket-agil.pdf");
  expect(docs.opened).toHaveLength(1);
  expect(docs.opened[0]).toMatch(/\/v1\/documents\/upload\/.+\/file$/);
});

test("GES-07 A27 a vehicle's page: the mileage, a refused and a removed reading, the maintenance and expense links", async ({
  page,
}) => {
  const { api, costs } = await open(page, "logistics", `/fr/flotte/${V_SAMI}`);
  await expect(page.getByTestId("mileage-current")).toContainText("18 240 km");
  await expect(page.getByTestId("mileage-current")).toContainText("12 déc. 2026");
  const mileage = page.getByRole("region", { name: "Kilométrage" });
  await expect(mileage.locator("li")).toHaveCount(2);
  await expect(mileage.getByRole("button", { name: /^Retirer le relevé/ })).toHaveCount(1);
  await expect(page.getByRole("region", { name: "Entretiens à faire" })).toContainText("Vidange");
  await expect(
    page.getByRole("link", { name: "Voir les entretiens de ce véhicule" }),
  ).toHaveAttribute("href", `/fr/flotte?vue=entretiens&vehicule=${V_SAMI}`);
  await expect(
    page.getByRole("link", { name: "Voir les dépenses de ce véhicule" }),
  ).toHaveAttribute("href", `/fr/flotte?vue=depenses&vehicule=${V_SAMI}`);

  await mileage.getByRole("button", { name: "Ajouter un relevé" }).click();
  await field(page, /^Kilométrage/).fill("18 000");
  costs.answers.mileage.push(
    errorReply(422, "RULE_REFUSED", [{ name: "km", reason: "mileageBelowEarlier" }]),
  );
  await inDialog(page, "Ajouter").click();
  await expect(field(page, /^Kilométrage/)).toHaveAccessibleDescription(/jour antérieur/);
  await field(page, /^Kilométrage/).fill("18 500");
  await inDialog(page, "Ajouter").click();
  await expect(page.getByRole("status").filter({ hasText: "Relevé ajouté." })).toBeFocused();
  await expect(mileage.locator("li")).toHaveCount(3);
  expect(costs.writes.at(-1)!.body).toEqual({ read_on: TODAY, km: 18_500 });

  await mileage.getByRole("button", { name: /^Retirer le relevé de 18.500 km/ }).click();
  await inDialog(page, "Retirer").click();
  await expect(mileage.locator("li")).toHaveCount(2);
  expect(api.unexpected).toEqual([]);
});

test("GES-07 A27 a replaced odometer: the hint, the box, the line in the list and a refused removal", async ({
  page,
}) => {
  const { api, costs } = await open(page, "logistics", `/fr/flotte/${V_SAMI}`);
  const mileage = page.getByRole("region", { name: "Kilométrage" });
  await mileage.getByRole("button", { name: "Ajouter un relevé" }).click();
  await field(page, /^Kilométrage \(km\)/).fill("10");
  costs.answers.mileage.push(
    errorReply(422, "RULE_REFUSED", [{ name: "km", reason: "mileageBelowEarlier" }]),
  );
  await inDialog(page, "Ajouter").click();
  await expect(field(page, /^Kilométrage \(km\)/)).toHaveAccessibleDescription(
    /cochez « Le compteur a été remplacé »/,
  );
  // unticked again, nothing of the replacement is sent
  const box = field(page, "Le compteur a été remplacé");
  await box.check();
  await box.uncheck();
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page)).toHaveCount(0);
  expect(costs.writes.at(-1)!.body).toEqual({ read_on: TODAY, km: 10 });

  await mileage.getByRole("button", { name: "Ajouter un relevé" }).click();
  await box.check();
  const old = field(page, /^Dernier kilométrage de l'ancien compteur/);
  await expect(old).toHaveValue("18240");
  await field(page, /^Kilométrage du nouveau compteur/).fill("0");
  await inDialog(page, "Ajouter").click();
  await expect(field(page, /^Raison du remplacement/)).toHaveAccessibleDescription(
    "Indiquez la raison du remplacement.",
  );
  await field(page, /^Raison du remplacement/).fill("Compteur en panne");
  await inDialog(page, "Ajouter").click();
  await expect(page.getByRole("status").filter({ hasText: "Relevé ajouté." })).toBeFocused();
  expect(costs.writes.at(-1)!.body).toEqual({
    read_on: TODAY,
    km: 0,
    replacement: { previous_km: 18_240, reason: "Compteur en panne" },
  });
  const line = mileage.locator("li").first();
  await expect(line).toContainText(
    /Compteur remplacé. Ancien compteur : 18.240 km. Raison : Compteur en panne/,
  );

  costs.answers.mileage.push(
    errorReply(409, "STATE_CONFLICT", [{ name: "id", reason: "laterReadings" }]),
  );
  await line.getByRole("button", { name: /^Retirer le relevé de 0 km/ }).click();
  await inDialog(page, "Retirer").click();
  await expect(dialog(page)).toContainText("Retirez-les ou corrigez-les d'abord.");
  expect(api.unexpected).toEqual([]);
});

test("GES-07 A27 a vehicle's page for a reader: the records, no action", async ({ page }) => {
  await open(page, "management", `/fr/flotte/${V_SAMI}`);
  await expect(page.getByRole("region", { name: "Kilométrage" }).locator("li")).toHaveCount(2);
  await expect(main(page).getByRole("button")).toHaveCount(0);
});

test("GES-07 A27 a closed month: the km alone is corrected or emptied, its refusal under the field", async ({
  page,
}) => {
  const { costs, api } = await open(page, "logistics", "/fr/flotte?vue=depenses");
  const closed = row(page, "Assurance");
  const correct = closed.getByRole("button", { name: /^Corriger le kilométrage/ });
  // none without a mileage, none on an open month (it is edited there)
  await expect(closed).toContainText("Mois clôturé");
  await expect(correct).toHaveCount(0);
  await expect(main(page).getByRole("button", { name: /^Corriger/ })).toHaveCount(0);
  costs.expenses.find((e) => e.id === E_CLOSED)!.mileage_km = 90_000;
  await page.reload();

  await correct.click();
  await expect(dialog(page).locator("input")).toHaveCount(1);
  const km = field(page, "Kilométrage au compteur (facultatif)");
  await expect(km).toHaveValue(/^90.000$/);
  await km.fill("abc");
  await inDialog(page, "Enregistrer").click();
  await expect(km).toHaveAccessibleDescription(/nombre entier de kilomètres/);
  expect(costs.writes).toEqual([]);
  costs.answers.expenses.push(
    errorReply(422, "RULE_REFUSED", [{ name: "mileage_km", reason: "mileageBelowEarlier" }]),
  );
  await km.fill("100");
  await inDialog(page, "Enregistrer").click();
  await expect(km).toHaveAccessibleDescription(/jour antérieur/);
  await km.fill("9 000");
  await inDialog(page, "Enregistrer").click();
  await expect(page.getByRole("status").filter({ hasText: "Dépense enregistrée." })).toBeFocused();
  await expect(closed).toContainText(/9.000 km/);
  expect(costs.writes.at(-1)).toMatchObject({
    method: "PATCH",
    path: `/v1/fleet-expenses/${E_CLOSED}`,
  });
  expect(costs.writes.at(-1)!.body).toEqual({ mileage_km: 9_000 });

  await correct.click();
  await km.fill("");
  await inDialog(page, "Enregistrer").click();
  await expect(correct).toHaveCount(0);
  expect(costs.writes.at(-1)!.body).toEqual({ mileage_km: null });
  expect(api.unexpected).toEqual([]);
});

test("GES-07 A27 a closed month: a reader corrects no km", async ({ page }) => {
  const { costs } = await open(page, "management", "/fr/flotte?vue=depenses");
  costs.expenses.find((e) => e.id === E_CLOSED)!.mileage_km = 90_000;
  await page.reload();
  await expect(row(page, "Assurance")).toContainText(/90.000 km/);
  await expect(main(page).getByRole("button", { name: /^Corriger/ })).toHaveCount(0);
});

test("GES-07 A27 a vehicle's page: older readings are loaded page by page and can be removed", async ({
  page,
}) => {
  const { costs, api } = await open(page, "logistics", `/fr/flotte/${V_SAMI}`);
  const mileage = page.getByRole("region", { name: "Kilométrage" });
  await expect(mileage.locator("li")).toHaveCount(2);
  await expect(mileage.getByRole("button", { name: "Afficher plus" })).toHaveCount(0);
  costs.readings = Array.from({ length: 30 }, (_, i) => ({
    id: `c1aad7c1e-0a52-4c0e-9b6a-1c1a1f5b${String(500 + i).padStart(4, "0")}`,
    source: "typed" as const,
    km: 18_000 - i * 100,
    read_on: `2026-11-${String(30 - i).padStart(2, "0")}`,
    can_remove: true,
    replacement: null,
  }));
  await page.reload();
  await expect(mileage.locator("li")).toHaveCount(5);
  await mileage.getByRole("button", { name: "Afficher plus" }).click();
  await expect(mileage.locator("li")).toHaveCount(25);
  await mileage.getByRole("button", { name: "Afficher plus" }).click();
  await expect(mileage.locator("li")).toHaveCount(30);
  await expect(mileage.getByRole("button", { name: "Afficher plus" })).toHaveCount(0);
  await mileage.getByRole("button", { name: /^Retirer le relevé de 15.100 km/ }).click();
  await inDialog(page, "Retirer").click();
  await expect(page.getByRole("status").filter({ hasText: "Relevé retiré." })).toBeFocused();
  expect(costs.writes.at(-1)!.path).toMatch(/\/mileage\/.*0529$/);
  expect(api.unexpected).toEqual([]);
});

test("GES-07 A27 a vehicle's page: a reading added or removed reads the maintenance again", async ({
  page,
}) => {
  const { costs } = await open(page, "logistics", `/fr/flotte/${V_SAMI}`);
  const card = page.getByRole("region", { name: "Entretiens à faire" });
  const mileage = page.getByRole("region", { name: "Kilométrage" });
  await expect(card).toContainText("Vidange");
  await expect(card).not.toContainText("En retard");
  const vidange = costs.maintenance.find((m) => m.work === "Vidange")!;

  vidange.state = "overdue";
  await mileage.getByRole("button", { name: "Ajouter un relevé" }).click();
  await field(page, /^Kilométrage/).fill("30 000");
  await inDialog(page, "Ajouter").click();
  await expect(card).toContainText("En retard");

  vidange.state = "planned";
  await mileage.getByRole("button", { name: /^Retirer le relevé de 30.000 km/ }).click();
  await inDialog(page, "Retirer").click();
  await expect(card).not.toContainText("En retard");
});

test("GES-07 A27 equipment: a holder whose name is erased is said so, never an empty link", async ({
  page,
}) => {
  const { costs } = await open(page, "logistics", "/fr/flotte?vue=materiel");
  // an account the list of drivers no longer names
  costs.equipment[0]!.driver = { id: "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0dff", name: "" };
  await page.reload();
  await expect(row(page, "Casque").getByRole("link")).toHaveText("Nom effacé");
  await button(page, "Modifier : Casque").click();
  await expect(field(page, /^Livreur/).locator("option:checked")).toHaveText("Nom effacé");
});

test("GES-07 R202 a receipt whose answer was lost, given up then attached again: the same key", async ({
  page,
}, testInfo) => {
  // a file on disk: its date of change is part of what makes it the same file
  const file = testInfo.outputPath("facture.pdf");
  writeFileSync(file, "%PDF-1.4");
  const { docs } = await open(page, "logistics", "/fr/flotte?vue=depenses");
  docs.answers.push("abort");
  await fillFuel(page);
  await dialog(page).locator('input[type="file"]').setInputFiles(file);
  await inDialog(page, "Ajouter").click();
  await expect(dialog(page)).toContainText("nous ne savons pas si le justificatif est arrivé");
  await expect(dialog(page)).not.toContainText("n'a pas été envoyé");
  await expect(dialog(page).getByRole("alert").filter({ hasText: UNSURE })).toBeVisible();
  await expect(dialog(page)).not.toContainText("L'envoi n'a pas abouti");
  await dialog(page).locator('input[type="file"]').setInputFiles(file);
  await inDialog(page, "Terminer sans justificatif").click();
  await expect(
    page.getByRole("status").filter({ hasText: "Vérifiez dans la liste si le justificatif" }),
  ).toBeVisible();
  await expect(rows(page)).toHaveCount(4);
  // the tab is left and opened again: its components are new
  await page.getByRole("tab", { name: "Matériel" }).click();
  await expect(page).toHaveURL(/vue=materiel/);
  await page.getByRole("tab", { name: "Dépenses" }).click();
  await rows(page)
    .first()
    .getByRole("button", { name: /^Joindre/ })
    .click();
  await dialog(page).locator('input[type="file"]').setInputFiles(file);
  await inDialog(page, "Envoyer le justificatif").click();
  await expect(page.getByRole("status").filter({ hasText: "Justificatif ajouté." })).toBeVisible();
  expect(docs.uploads).toHaveLength(2);
  expect(docs.uploads[1]!.key).toBe(docs.uploads[0]!.key);
});

for (const role of ["accountant", "management"] as const) {
  test(`GES-07 A24 ${role}: the expenses without a receipt warn, with a link to that list`, async ({
    page,
  }) => {
    const costs = costsFake();
    await page.clock.setFixedTime(new Date(NOW));
    await fakeApi(page, {
      me: me(role),
      handlers: [
        (call) =>
          call.path === "/v1/accounting-months"
            ? {
                status: 200,
                body: {
                  ...MONTHS,
                  next: {
                    ...MONTHS.next!,
                    checks: { ...MONTHS.next!.checks, expenses_without_receipt: 3 },
                  },
                },
              }
            : call.path.startsWith("/v1/accounting-")
              ? errorReply(503, "INTERNAL_ERROR")
              : undefined,
        costs.handler,
      ],
    });
    await page.goto("/fr/comptabilite");
    const card = page.getByRole("region", { name: "Avant la clôture" });
    await expect(card).toContainText("3 dépenses sans justificatif");
    await card.getByRole("link", { name: "Voir ces dépenses" }).click();
    await expect(page).toHaveURL(/\/fr\/flotte\?vue=depenses&au=2026-10-31&justificatif=manquant$/);
    await expect(tabs(page).filter({ hasText: "Dépenses" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(rows(page)).toHaveCount(1);
  });
}

test("GES-07 DR31 A28 the receipts in the documents: chip, type, ten years, link to the expenses, link search", async ({
  page,
}) => {
  const api = await library(page, "accountant", {
    items: [
      ...documents(),
      {
        ...documents()[2]!,
        id: "d0c00000-0000-4000-8000-000000000077",
        kind: "expense_receipt",
        name: "ticket-agil.pdf",
        link: { type: "expense", id: E_FUEL, label: "2026-12-20 · 123 TU 4567 · Station Agil" },
        keep_months: 120,
      },
    ],
  });
  await page.goto("/fr/documents");
  await page.getByRole("button", { name: "Justificatifs" }).click();
  await expect(rows(page)).toHaveCount(1);
  expect(api.lists.at(-1)!.getAll("kind")).toEqual([
    "expense_receipt",
    "purchase_document",
    "payment_proof",
  ]);
  await expect(rows(page)).toContainText("Justificatif de dépense");
  await expect(rows(page)).toContainText("10 ans");
  await expect(rows(page).getByRole("link")).toHaveAttribute("href", "/fr/flotte?vue=depenses");
  await expect(rows(page).getByRole("link")).toContainText("20 déc. 2026 · 123 TU 4567");
  await button(page, "Ajouter").click();
  await dialog(page).getByLabel("Type de document").selectOption("expense_receipt");
  await dialog(page)
    .getByRole("combobox", { name: /^Dépense/ })
    .fill("123");
  await expect.poll(() => api.links.at(-1)?.get("kind")).toBe("expense_receipt");
});

/** XB6_SHOTS=<folder> writes the screens at twice the size, for the review. */
async function shot(page: Page, name: string, fullPage = true) {
  const folder = process.env.XB6_SHOTS;
  if (folder && !name.includes("-en-"))
    await page.screenshot({ path: `${folder}/${name}.png`, fullPage });
}

for (const locale of ["fr", "ar", "en"])
  test(`GES-07 A27 on a phone the selected tab is brought into view, ${locale}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await open(page, "logistics", `/${locale}/flotte?vue=depenses`);
    const tab = page.getByRole("tab", { selected: true });
    await expect
      .poll(async () => {
        const [own, list] = [
          (await tab.boundingBox())!,
          (await page.getByRole("tablist").boundingBox())!,
        ];
        return own.x >= list.x - 1 && own.x + own.width <= list.x + list.width + 1;
      })
      .toBe(true);
  });

test.describe("screens", () => {
  test.use({ deviceScaleFactor: 2 });
  for (const locale of LOCALES) {
    for (const viewport of VIEWPORTS) {
      const size = `${locale.code}-${viewport.width}`;
      // One screen, one test (CI8): the nine in one test took 16 s of its 30.
      test(`GES-07 A27 the vehicles in ${size}: no horizontal scroll, axe`, async ({ page }) => {
        await page.setViewportSize(viewport);
        const { api } = await open(page, "logistics", `/${locale.code}/flotte`);
        await expect(rows(page)).toHaveCount(4);
        await checkPage(page, locale);
        await shot(page, `vehicules-${size}`);
        expect(api.unexpected).toEqual([]);
      });

      for (const view of ["entretiens", "materiel", "depenses"] as const)
        test(`GES-07 A27 A24 the tab ${view} and its dialog in ${size}: no horizontal scroll, axe`, async ({
          page,
        }) => {
          await page.setViewportSize(viewport);
          const { api } = await open(page, "logistics", `/${locale.code}/flotte?vue=${view}`);
          await expect(page.locator("main h1")).toBeVisible();
          await expect(rows(page)).toHaveCount(3);
          await checkPage(page, locale);
          await shot(page, `${view}-${size}`);
          // The dialog that adds on this tab.
          await headerAdd(page).click();
          await expect(dialog(page)).toBeVisible();
          if (view === "depenses")
            await dialog(page).locator("select").first().selectOption("fuel");
          await checkPage(page, locale);
          await shot(page, `${view}-dialog-${size}`, false);
          await page.keyboard.press("Escape");
          await expect(dialog(page)).toHaveCount(0);
          expect(api.unexpected).toEqual([]);
        });

      test(`GES-07 A27 A24 a receipt that did not arrive in ${size}: no horizontal scroll, axe`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const { api, docs } = await open(page, "logistics", `/${locale.code}/flotte?vue=depenses`);
        await expect(rows(page)).toHaveCount(3);
        docs.answers.push({ status: 503, body: {} });
        await headerAdd(page).click();
        const selects = dialog(page).locator("select");
        await selects.nth(0).selectOption("other");
        await selects.nth(1).selectOption("cash");
        await dialog(page).locator('input[inputmode="decimal"]').fill("12");
        await pick(page);
        await dialog(page).locator("button[aria-busy]").click();
        await expect(dialog(page).locator('input[inputmode="decimal"]')).toHaveCount(0);
        await checkPage(page, locale);
        await shot(page, `depenses-retry-${size}`, false);
        expect(api.unexpected).toEqual([]);
      });

      test(`GES-07 A27 a vehicle in ${size}: no horizontal scroll, axe`, async ({ page }) => {
        await page.setViewportSize(viewport);
        const { api, costs } = await open(page, "logistics", `/${locale.code}/flotte`);
        await expect(rows(page)).toHaveCount(4);
        // More readings than the first page: the card offers the next ones.
        costs.readings.push(
          ...Array.from({ length: 6 }, (_, i) => ({
            id: `c1aad7c1e-0a52-4c0e-9b6a-1c1a1f5b${String(500 + i).padStart(4, "0")}`,
            source: "typed" as const,
            km: 17_000 - i * 100,
            read_on: `2026-10-${20 - i}`,
            can_remove: true,
            replacement: null,
          })),
        );
        await page.goto(`/${locale.code}/flotte/${V_SAMI}`);
        await expect(page.getByTestId("mileage-current")).toBeVisible();
        await expect(page.locator("main li[data-reading]")).toHaveCount(5);
        await expect(page.locator("main form[novalidate] option")).not.toHaveCount(0);
        await checkPage(page, locale);
        await shot(page, `vehicule-${size}`);
        expect(api.unexpected).toEqual([]);
      });

      test(`GES-07 A27 a replaced odometer in ${size}: no horizontal scroll, axe`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const { api, costs } = await open(page, "logistics", `/${locale.code}/flotte`);
        await expect(rows(page)).toHaveCount(4);
        costs.readings[0]!.replacement = { previous_km: 64_500, reason: "Compteur en panne" };
        await page.goto(`/${locale.code}/flotte/${V_SAMI}`);
        const lines = page.locator("main li[data-reading]");
        await expect(lines).toHaveCount(2);
        await checkPage(page, locale);
        await shot(page, `odometer-card-${size}`);
        await page.locator('section[aria-labelledby="mileage-title"] button').first().click();
        await dialog(page).locator('input[type="checkbox"]').check();
        await checkPage(page, locale);
        await shot(page, `odometer-dialog-${size}`, false);
        expect(api.unexpected).toEqual([]);
      });

      test(`GES-07 A27 the km of a closed month in ${size}: no horizontal scroll, axe`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const { costs } = await open(page, "logistics", `/${locale.code}/flotte?vue=depenses`);
        costs.expenses.find((e) => e.id === E_CLOSED)!.mileage_km = 17_000;
        await page.reload();
        const closed = page.locator(`main tr[data-expense="${E_CLOSED}"]`);
        await expect(closed).toContainText(/17.000/);
        await checkPage(page, locale);
        await shot(page, `depenses-closed-km-${size}`);
        await closed.getByRole("button", { name: /Corriger|Correct|تصحيح/ }).click();
        await expect(dialog(page).locator("input")).toHaveCount(1);
        await checkPage(page, locale);
        await shot(page, `depenses-closed-km-dialog-${size}`, false);
      });

      test(`GES-07 A24 the checks before the closing in ${size}`, async ({ page }) => {
        await page.setViewportSize(viewport);
        await page.clock.setFixedTime(new Date(NOW));
        await fakeApi(page, {
          me: me("accountant"),
          handlers: [
            (call) =>
              call.path === "/v1/accounting-months"
                ? {
                    status: 200,
                    body: {
                      ...MONTHS,
                      next: {
                        ...MONTHS.next!,
                        checks: { ...MONTHS.next!.checks, expenses_without_receipt: 3 },
                      },
                    },
                  }
                : call.path === "/v1/accounting-journal"
                  ? { status: 200, body: JOURNAL }
                  : undefined,
          ],
        });
        await page.goto(`/${locale.code}/comptabilite`);
        await expect(page.locator("#closing-title")).toBeVisible();
        await expect(page.locator("main li[data-done]")).toHaveCount(4);
        await checkPage(page, locale);
        await shot(page, `a24-${size}`);
      });
    }
  }
});
