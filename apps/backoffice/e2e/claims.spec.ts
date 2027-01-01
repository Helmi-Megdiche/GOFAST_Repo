import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { INVOICE, INVOICE_2, NOW, PHOTO, claimsApi, contactFile } from "./claims-fixtures";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import frCatalog from "@fastgo/i18n/fr";
import arCatalog from "@fastgo/i18n/ar";
import enCatalog from "@fastgo/i18n/en";

// BO-12 R801-R804 T30 DR21 DR22 DR25 (A15 Réclamations, A16 Ticket), against a stateful fake /v1 (claims-fixtures.ts).

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function signIn(page: Page, role: string, options?: Parameters<typeof claimsApi>[1]) {
  await page.clock.setFixedTime(NOW);
  const api = claimsApi(role, options);
  const fake = await fakeApi(page, { me: me(role), handlers: [api.handler] });
  await page.route("**/v1/tickets/*/proofs/*/image", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: PNG }),
  );
  await api.files(page);
  return { api, fake };
}
type Fake = Awaited<ReturnType<typeof fakeApi>>;
const sent = (fake: Fake, method: string, path: string) =>
  fake.calls.filter((c) => c.method === method && c.path === path);

const rows = (page: Page) => page.locator("main tr[data-ticket]");
const row = (page: Page, ref: string) => page.locator(`main tr[data-ticket="${ref}"]`);
const messages = (page: Page) => page.locator("main [data-message]");
const badge = (page: Page) => page.locator("main [data-state]");
const replyBox = (page: Page) => page.getByRole("textbox", { name: "Réponse au client" });
const noteBox = (page: Page) => page.getByRole("textbox", { name: /^Note interne/ });
const chip = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const send = (page: Page) => page.getByRole("button", { name: "Envoyer au client" });
const addNote = (page: Page) => page.getByRole("button", { name: "Ajouter la note" });
const UNCONFIRMED = frCatalog.backoffice.claims.composer.unsure;
const startOver = (page: Page) =>
  page.getByRole("button", { name: frCatalog.backoffice.payments.form.startOver });
const actions = (page: Page) => page.getByRole("region", { name: "Actions" });
const credit = (page: Page) => page.getByRole("region", { name: "Geste commercial" });
const order = (page: Page) => page.getByRole("region", { name: "Commande" });

const MB5 = 5 * 1024 * 1024;
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const upload = (name: string, mimeType: string, buffer: Buffer = Buffer.from("%PDF-1.4 x")) => ({
  name,
  mimeType,
  buffer,
});
const pdf = (name = "constat.pdf") => upload(name, "application/pdf");
const image = (name = "photo.png") => upload(name, "image/png", PNG);
const attach = (page: Page, ...files: ReturnType<typeof upload>[]) =>
  page.locator('main input[type="file"]').setInputFiles(files);
const joindre = (page: Page) => page.getByRole("button", { name: "Joindre" });
const picked = (page: Page) => page.getByRole("list", { name: "Fichiers à envoyer" });
const pickedRow = (page: Page, name: string) =>
  picked(page).getByRole("listitem").filter({ hasText: name });
const remove = (page: Page, name: string) => page.getByRole("button", { name: `Retirer ${name}` });
const retry = (page: Page, name: string) => page.getByRole("button", { name: `Réessayer ${name}` });
const tile = (page: Page, name: string) =>
  page.getByRole("list", { name: "Fichiers joints" }).getByRole("button", { name });

test("APP-01: a customer with no name is not shown as a closed account", async ({ page }) => {
  const { api } = await signIn(page, "customer_service");
  api.state.tickets[0]!.customer!.name = null;
  const { ref } = api.state.tickets[0]!;
  await page.goto("/fr/reclamations");
  await expect(row(page, ref)).toContainText("Client sans nom");
  await expect(row(page, ref)).not.toContainText("Compte fermé");
  await row(page, ref).getByRole("link").click();
  await expect(page.getByRole("region", { name: "Client" })).toContainText("Client sans nom");
});

test("T30 R804: open, note, answer awaiting the customer, resolve, then archived and read-only; the customer never sees the note", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "customer_service");
  await page.goto("/fr/reclamations");
  await page.getByRole("link", { name: "Ouvrir T-2041" }).click();
  await expect(page.locator("main h1")).toHaveText("Colis endommagé");
  await expect(badge(page)).toHaveText("Ouverte");
  // The sidebar entry stays active on the claim's page.
  await expect(page.locator('a[href="/fr/reclamations"][aria-current="page"]')).toHaveCount(1);

  await chip(page, "Note interne").click();
  await noteBox(page).fill("Vérifier la photo de remise.");
  await addNote(page).click();
  await expect(messages(page)).toHaveCount(2);
  await expect(messages(page).nth(1)).toContainText("Note interne, Nadia B.");
  await expect(noteBox(page)).toHaveValue("");

  await chip(page, "Réponse au client").click();
  await replyBox(page).fill("Pouvez-vous envoyer une photo ?");
  await page.getByRole("checkbox", { name: "Attendre une réponse du client" }).check();
  await send(page).click();
  await expect(badge(page)).toHaveText("En attente du client");
  await expect(messages(page).nth(2)).toContainText("Nadia B., réponse");

  const bodies = sent(fake, "POST", "/v1/tickets/T-2041/messages").map((c) => c.body);
  expect(bodies).toEqual([
    { message: "Vérifier la photo de remise.", internal: true },
    { message: "Pouvez-vous envoyer une photo ?", awaits_client: true },
  ]);
  expect(api.customerView("T-2041").map((m) => m.body)).not.toContain(
    "Vérifier la photo de remise.",
  );

  await actions(page).getByRole("button", { name: "Résoudre" }).click();
  await expect(badge(page)).toHaveText("Résolue");
  await expect(actions(page)).toContainText("Réouverture possible jusqu'au");
  await expect(page.getByText(/seules les notes internes sont possibles/)).toBeVisible();
  await expect(chip(page, "Réponse au client")).toHaveCount(0);
  await noteBox(page).fill("Clos après appel.");
  await actions(page).getByRole("button", { name: "Rouvrir" }).click();
  await expect(badge(page)).toHaveText("Ouverte");
  // What was typed as a note stays a note when the answer comes back.
  await expect(noteBox(page)).toHaveValue("Clos après appel.");

  api.find("T-2041")!.state = "archived";
  await page.reload();
  await expect(badge(page)).toHaveText("Archivée");
  await expect(messages(page)).toHaveCount(3);
  await expect(page.locator("main textarea")).toHaveCount(0);
  await expect(actions(page).getByRole("button")).toHaveCount(0);
  await expect(actions(page).getByRole("combobox")).toHaveCount(0);
});

test("BO-12 R804: the queue has the tabs, priorities, answers due, filters and pages", async ({
  page,
}) => {
  const { fake } = await signIn(page, "customer_service", { pageSize: 3 });
  await page.goto("/fr/reclamations");
  for (const name of [
    "Ouvertes (5)",
    "Mes tickets (0)",
    "Délai bientôt dépassé (2)",
    "Résolues (0)",
    "Archivées",
  ])
    await expect(chip(page, name)).toBeVisible();
  await expect(rows(page)).toHaveCount(3);
  await expect(row(page, "T-2044")).toContainText("Critique");
  await expect(row(page, "T-2044")).toContainText("Colis perdu, valeur 620,000 TND");
  await expect(row(page, "T-2044")).toContainText("Non attribué");
  await expect(row(page, "T-2044")).toContainText("Dans 25 min");
  await expect(row(page, "T-2041")).toContainText("En retard");
  await expect(row(page, "T-2041")).toContainText("Lina");
  await page.getByRole("button", { name: "Afficher plus" }).click();
  await expect(rows(page)).toHaveCount(5);
  await expect(row(page, "T-2030")).toContainText("Demande de contact");

  await page.getByRole("combobox", { name: "Priorité" }).selectOption("critical");
  await expect(rows(page)).toHaveCount(1);
  await expect(page).toHaveURL(/priorite=critical/);
  await page.getByRole("combobox", { name: "Sujet" }).selectOption("billing");
  await expect(page.getByText("Aucune réclamation dans cette vue.")).toBeVisible();
  expect(sent(fake, "GET", "/v1/tickets/queue").at(-1)!.search).toContain("category=billing");
  await chip(page, "Archivées").click();
  await expect(page).toHaveURL(/vue=archived/);
});

test("BO-12 R801: a new ticket says when the order is unknown, then opens the ticket", async ({
  page,
}) => {
  const { fake } = await signIn(page, "agent");
  await page.goto("/fr/reclamations");
  await page.getByRole("button", { name: "Nouveau ticket" }).click();
  const dialog = page.getByRole("dialog", { name: "Nouveau ticket" });
  await dialog.getByRole("button", { name: "Ouvrir le ticket" }).click();
  await expect(dialog.getByText("Écrivez votre message.")).toBeVisible();
  await dialog.getByLabel("Numéro de commande").fill("fg-zzzz-0000");
  await dialog.getByLabel("Sujet").selectOption("delay");
  await dialog.getByLabel("Message").fill("Le colis a du retard.");
  await dialog.getByRole("button", { name: "Ouvrir le ticket" }).click();
  await expect(dialog.getByText("Commande introuvable.")).toBeVisible();
  await dialog.getByLabel("Numéro de commande").fill(" fg-q2pv-6xkb ");
  await dialog.getByRole("button", { name: "Ouvrir le ticket" }).click();
  await expect(page).toHaveURL(/\/fr\/reclamations\/T-2050$/);
  await expect(page.locator("main h1")).toHaveText("Retard de livraison");
  const posts = sent(fake, "POST", "/v1/tickets");
  expect(posts.map((c) => (c.body as { order_code: string }).order_code)).toEqual([
    "FG-ZZZZ-0000",
    "FG-Q2PV-6XKB",
  ]);
  expect(posts[0]!.headers["idempotency-key"]).not.toBe(posts[1]!.headers["idempotency-key"]);
});

for (const role of ["management", "logistics", "accountant"])
  test(`DR21: ${role} reads the claims and has no control`, async ({ page }) => {
    await signIn(page, role);
    await page.goto("/fr/reclamations");
    await expect(rows(page)).toHaveCount(4);
    await expect(page.getByRole("button", { name: "Nouveau ticket" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Modèles de réponse" })).toHaveCount(0);
    await page.goto("/fr/reclamations/T-2041");
    await expect(messages(page)).toHaveCount(1);
    await expect(page.locator("main textarea")).toHaveCount(0);
    await expect(actions(page).getByRole("button")).toHaveCount(0);
    await expect(actions(page).getByRole("combobox")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Voir la preuve de remise" })).toHaveCount(0);
    await expect(page.locator('main a[href^="tel:"]')).toHaveCount(0);
    await expect(order(page).getByRole("link", { name: "FG-Q2PV-6XKB" })).toHaveCount(
      role === "management" ? 0 : role === "accountant" ? 0 : 1,
    );
    await page.goto("/fr/reclamations/modeles");
    await expect(page.locator("main")).toContainText("Accès refusé");
  });

test("DR21: the cashier gets the 403 page on every claim screen", async ({ page }) => {
  await signIn(page, "cashier");
  for (const path of ["", "/T-2041", "/modeles"]) {
    await page.goto(`/fr/reclamations${path}`);
    await expect(page.locator("main")).toContainText("Accès refusé");
  }
});

test("DR21: an agent has no control on a colleague's claim, takes and gives back a free one", async ({
  page,
}) => {
  const { fake } = await signIn(page, "agent");
  await page.goto("/fr/reclamations/T-2036");
  await expect(messages(page)).toHaveCount(1);
  await expect(actions(page)).toContainText("Omar");
  await expect(actions(page).getByRole("button")).toHaveCount(0);
  await expect(page.locator("main textarea")).toHaveCount(0);

  await page.goto("/fr/reclamations/T-2044");
  await expect(actions(page).getByRole("combobox", { name: "Attribué à" })).toHaveCount(0);
  await actions(page).getByRole("button", { name: "Prendre" }).click();
  await expect(actions(page)).toContainText("Lina");
  await actions(page).getByRole("button", { name: "Rendre" }).click();
  await expect(actions(page).getByRole("button", { name: "Prendre" })).toBeVisible();
  expect(sent(fake, "PATCH", "/v1/tickets/T-2044").map((c) => c.body)).toEqual([
    { assignee_id: "acc-agent" },
    { assignee_id: null },
  ]);
  await page.goto("/fr/reclamations/modeles");
  await expect(page.locator("main")).toContainText("Accès refusé");
});

test("DR21: operations gives a claim to someone and sorts it", async ({ page }) => {
  const { fake } = await signIn(page, "operations");
  await page.goto("/fr/reclamations/T-2044");
  await actions(page).getByRole("combobox", { name: "Attribué à" }).selectOption("acc-agent");
  await expect(actions(page).getByRole("combobox", { name: "Attribué à" })).toHaveValue(
    "acc-agent",
  );
  await actions(page).getByRole("combobox", { name: "Priorité" }).selectOption("high");
  await actions(page).getByRole("combobox", { name: "Sujet" }).selectOption("delay");
  await expect(page.locator("main h1")).toHaveText("Retard de livraison");
  expect(sent(fake, "PATCH", "/v1/tickets/T-2044").map((c) => c.body)).toEqual([
    { assignee_id: "acc-agent" },
    { priority: "high" },
    { category: "delay" },
  ]);
});

test("R801 ZA4: the order card reads the delay of its order, not today's", async ({ page }) => {
  const { api } = await signIn(page, "customer_service");
  api.find("T-2041")!.report_delay_hours = 72;
  await page.goto("/fr/reclamations/T-2041");
  await expect(order(page)).toContainText("Sous 72 h, recevable");
});

test("T48 R801: the order card says whether it was reported within 48 h", async ({ page }) => {
  await signIn(page, "customer_service");
  await page.goto("/fr/reclamations/T-2041");
  await expect(order(page)).toContainText("Sous 48 h, recevable");
  await expect(order(page)).toContainText("Livrée le");
  await expect(order(page)).toContainText("Constaté le");
  await expect(order(page)).toContainText(/14\D+20/);
  await expect(order(page)).toContainText("Sami");
  await expect(order(page)).toContainText("120,000");
  await expect(order(page).getByRole("link", { name: "FG-Q2PV-6XKB" })).toHaveAttribute(
    "href",
    /\/fr\/commandes\/ee1d7c1e/,
  );
  await expect(page.locator('main a[href="tel:+21622123456"]')).toBeVisible();
  // A billing claim has no delay to report: neither line.
  await page.goto("/fr/reclamations/T-2039");
  await expect(order(page)).toContainText("Non déclarée");
  await expect(order(page)).not.toContainText("Signalé");
  await expect(order(page)).not.toContainText("Constaté le");
  await page.goto("/fr/reclamations/T-2044");
  await expect(order(page)).toContainText("Aucune date pour compter le délai");
  await expect(order(page)).toContainText("Non indiquée");
});

for (const [{ code: locale, dir }, t] of [
  [LOCALES[0], frCatalog],
  [LOCALES[1], arCatalog],
  [LOCALES[2], enCatalog],
] as const) {
  const texts = t.backoffice.claims;
  const fields = t.claims.new;

  test(`T48 R801 (${locale}): a late damage is refused, then opened with a reason the order card shows`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    const { fake } = await signIn(page, "agent");
    await page.goto(`/${locale}/reclamations`);
    await expect(rows(page)).toHaveCount(5);
    await page.locator("main [data-new-ticket]").click();
    const dialog = page.getByRole("dialog");
    const submit = dialog.getByRole("button", { name: texts.new.submit, exact: true });
    const foundOn = dialog.getByLabel(fields.foundOn);
    const reason = dialog.getByLabel(texts.new.lateReason);
    const late = dialog.getByText(texts.errors.reportedLate);
    await dialog.getByLabel(texts.new.order).fill("FG-Q2PV-6XKB");
    await dialog.getByLabel(texts.new.category).selectOption("delay");
    await expect(foundOn).toHaveCount(0);
    await dialog.getByLabel(texts.new.category).selectOption("damage");
    await expect(foundOn).toHaveAttribute("max", "2026-12-22");
    await dialog.getByLabel(texts.new.message).fill("Colis ouvert.");
    await submit.click();
    await expect(dialog.getByText(texts.errors.foundOnRequired)).toBeVisible();
    expect(sent(fake, "POST", "/v1/tickets")).toHaveLength(0);
    await foundOn.fill("2026-12-01");
    await expect(reason).toHaveCount(0);
    await submit.click();
    await expect(late).toBeVisible();
    await expect(reason).toBeFocused();
    await expect(reason).toHaveAttribute("maxlength", "500");
    await checkPage(page, { code: locale, dir } as (typeof LOCALES)[number]);

    // Another date: the reason is asked again only if the server says so.
    await reason.fill("Appel reçu en retard.");
    await foundOn.fill("2026-12-02");
    await expect(reason).toHaveCount(0);
    await expect(late).toHaveCount(0);
    await submit.click();
    await expect(late).toBeVisible();
    await expect(reason).toHaveValue("");
    await submit.click();
    await expect(dialog.getByText(texts.new.lateReasonRequired, { exact: true })).toBeVisible();
    await reason.fill("Appel reçu en retard.");
    await submit.click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/reclamations/T-2050$`));
    const bodies = sent(fake, "POST", "/v1/tickets").map((c) => c.body as Record<string, string>);
    expect(bodies.map((b) => b.late_reason)).toEqual([
      undefined,
      undefined,
      "Appel reçu en retard.",
    ]);
    expect(bodies[2]).toMatchObject({ category: "damage", found_on: "2026-12-02" });
    expect(bodies[2]).not.toHaveProperty("found_time");

    const card = page.getByRole("region", { name: texts.order.title });
    await expect(card).toContainText(
      {
        fr: "Après le délai de 48 h",
        ar: "بعد انتهاء مهلة 48 ساعة",
        en: "After the 48 h limit",
      }[locale],
    );
    await expect(card).toContainText(texts.order.foundOn);
    await expect(card).toContainText(texts.order.lateReason);
    await expect(card).toContainText("Appel reçu en retard.");
    await checkPage(page, { code: locale, dir } as (typeof LOCALES)[number]);
  });
}

test("R202 R802: a refused credit note proposal gives the focus back to its button", async ({
  page,
}) => {
  const { api } = await signIn(page, "customer_service", { invoices: 2 });
  await page.goto("/fr/reclamations/T-2041");
  await credit(page).getByLabel("Montant proposé (TND)").fill("60");
  await credit(page).getByLabel("Motif").fill("Article abîmé");
  api.state.refuseCredit = "exceedsInvoice";
  const submit = credit(page).getByRole("button", { name: "Proposer un avoir" });
  await submit.click();
  await expect(credit(page)).toContainText("Le montant dépasse ce qui reste à créditer");
  await expect(submit).toBeFocused();
});

test("DR22 R802: customer service proposes a credit note linked to the claim, never above the maximum", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "customer_service", { invoices: 2 });
  await page.goto("/fr/reclamations/T-2041");
  await expect(credit(page)).toContainText("120,000");
  await expect(credit(page)).toContainText("Au maximum 90,000");
  await expect(credit(page)).toContainText("À valider par le responsable des opérations.");
  const amount = credit(page).getByLabel("Montant proposé (TND)");
  const submit = credit(page).getByRole("button", { name: "Proposer un avoir" });
  await submit.click();
  await expect(credit(page)).toContainText("Saisissez un montant valide.");
  await expect(credit(page)).toContainText("Saisissez le motif.");
  await amount.fill("90,001");
  await credit(page).getByLabel("Motif").fill("Article abîmé");
  await submit.click();
  await expect(credit(page)).toContainText("Le montant dépasse le maximum.");
  await credit(page).getByLabel("Facture").selectOption(INVOICE_2);
  await expect(credit(page)).toContainText("Au maximum 40,000");
  await credit(page).getByLabel("Facture").selectOption(INVOICE);
  expect(sent(fake, "POST", "/v1/credit-notes")).toHaveLength(0);

  await amount.fill("60");
  for (const [reason, text] of [
    ["exceedsInvoice", "Le montant dépasse ce qui reste à créditer sur la facture."],
    ["exceedsClaimCap", "Le montant dépasse le plafond de la réclamation pour cette commande."],
  ]) {
    api.state.refuseCredit = reason!;
    await submit.click();
    await expect(credit(page).getByText(text!)).toBeVisible();
    await expect(amount).toHaveValue("60");
  }
  await submit.click();
  await expect(credit(page)).toContainText("Avoir proposé.");
  expect(sent(fake, "POST", "/v1/credit-notes").at(-1)!.body).toEqual({
    invoice_id: INVOICE,
    total_millimes: 60_000,
    reason: "Article abîmé",
    ticket_ref: "T-2041",
  });
  await expect(credit(page)).toContainText("Au maximum 30,000");
  await expect(
    credit(page).getByRole("link", { name: "Facture FAC-2026-0000007" }),
  ).toHaveAttribute("href", `/fr/factures/${INVOICE}`);
});

test("DR22 DR25: operations reads the card without a form, an agent has no card, no invoice says so", async ({
  page,
}) => {
  const { api } = await signIn(page, "operations");
  await page.goto("/fr/reclamations/T-2041");
  await expect(credit(page)).toContainText("Plafond de la commande");
  await expect(credit(page).getByRole("button")).toHaveCount(0);
  api.state.role = "agent";
  await page.reload();
  await expect(order(page)).toBeVisible();
  await expect(credit(page)).toHaveCount(0);
  await page.unrouteAll();
  await signIn(page, "customer_service", { invoices: 0 });
  await page.goto("/fr/reclamations/T-2041");
  await expect(credit(page)).toContainText("La commande n'est pas encore facturée.");
  await expect(credit(page).getByRole("textbox")).toHaveCount(0);
});

test("BO-12 DR21: the proof of delivery, per parcel", async ({ page }) => {
  await signIn(page, "agent");
  await page.goto("/fr/reclamations/T-2041");
  await page.getByRole("button", { name: "Voir la preuve de remise" }).click();
  const dialog = page.getByRole("dialog", { name: "Preuve de remise" });
  await expect(dialog).toContainText("Code vérifié");
  await expect(dialog.getByRole("img", { name: "Photo de remise, colis 2" })).toHaveAttribute(
    "src",
    `/v1/tickets/T-2041/proofs/${PHOTO}/image`,
  );
  const signature = dialog.getByRole("img", { name: "Signature, colis 2" });
  await expect(signature).toBeVisible();
  // T35: black strokes on a transparent image, so the paper behind them is white in dark mode too.
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(signature).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await dialog.getByRole("button", { name: "Fermer" }).click();
  await page.goto("/fr/reclamations/T-2039");
  await page.getByRole("button", { name: "Voir la preuve de remise" }).click();
  await expect(dialog).toContainText("Aucune preuve");
});

test("BO-12: a contact request takes internal notes only", async ({ page }) => {
  const { fake } = await signIn(page, "customer_service");
  await page.goto("/fr/reclamations/T-2030");
  const contact = page.getByRole("region", { name: "Demande de contact" });
  await expect(contact).toContainText("Hedi K.");
  await expect(contact).toContainText("Réclamation");
  await expect(contact).toContainText("hedi@fastgo.example");
  await expect(contact).toContainText("FG-7K4M-2QXP");
  await expect(contact.getByRole("button", { name: /recu-envoi\.pdf/ })).toBeVisible();
  await expect(contact.locator('a[href="tel:+21624123456"]')).toBeVisible();
  await expect(page.getByText(/pas de compte client/)).toBeVisible();
  await expect(chip(page, "Réponse au client")).toHaveCount(0);
  await expect(actions(page).getByRole("combobox", { name: "Sujet" })).toHaveCount(0);
  await expect(credit(page)).toHaveCount(0);
  await noteBox(page).fill("Appelé.");
  await addNote(page).click();
  await expect(messages(page)).toHaveCount(2);
  expect(sent(fake, "POST", "/v1/tickets/T-2030/messages")[0]!.body).toEqual({
    message: "Appelé.",
    internal: true,
  });
});

test("BO-12 T30: a template puts the customer's language in the box and sends nothing", async ({
  page,
}) => {
  const { fake } = await signIn(page, "agent");
  await page.goto("/fr/reclamations/T-2044");
  await chip(page, "Modèles").click();
  await expect(chip(page, "Ancien texte")).toHaveCount(0);
  await chip(page, "Accusé de réception").click();
  await expect(replyBox(page)).toHaveValue("مرحبا، لقد توصلنا بطلبك.");
  await expect(replyBox(page)).toHaveAttribute("dir", "auto");
  expect(sent(fake, "POST", "/v1/tickets/T-2044/messages")).toHaveLength(0);
});

test("BO-12: templates are created, changed, retired and restored", async ({ page }) => {
  const { api, fake } = await signIn(page, "admin");
  await page.goto("/fr/reclamations");
  await page.getByRole("link", { name: "Modèles de réponse" }).click();
  await expect(page.locator("main h1")).toHaveText("Modèles de réponse");
  await page.getByRole("button", { name: "Nouveau modèle" }).click();
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByText("Saisissez le titre.")).toBeVisible();
  await expect(page.getByText("Saisissez le texte en français.")).toBeVisible();
  await page.getByLabel("Titre").fill("accusé de réception");
  await page.getByLabel("Texte en français").fill("Merci.");
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByText("Un autre modèle porte déjà ce titre.")).toBeVisible();
  await page.getByLabel("Titre").fill("Remerciement");
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.locator("main [data-template]")).toHaveCount(3);
  expect(sent(fake, "POST", "/v1/ticket-templates").at(-1)!.body).toEqual({
    title: "Remerciement",
    body_fr: "Merci.",
    body_ar: null,
    body_en: null,
  });
  await page.getByRole("button", { name: "Modifier Remerciement" }).click();
  await page.getByLabel("Texte en anglais (facultatif)").fill("Thanks.");
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByRole("button", { name: "Modifier Remerciement" })).toBeVisible();
  expect(api.state.templates[2]!.body_en).toBe("Thanks.");
  await page.getByRole("button", { name: "Retirer Remerciement" }).click();
  await page.getByRole("button", { name: "Rétablir Remerciement" }).click();
  await expect(page.getByRole("button", { name: "Retirer Remerciement" })).toBeVisible();
  expect(
    sent(fake, "PATCH", "/v1/ticket-templates/tpl-3")
      .slice(1)
      .map((c) => c.body),
  ).toEqual([{ active: false }, { active: true }]);
});

test("R202 BO-12: after a cut the same answer is sent again with the same key, and the text stays", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "customer_service");
  await page.goto("/fr/reclamations/T-2041");
  api.state.loseMessage = 1;
  await replyBox(page).fill("Nous regardons.");
  await send(page).click();
  await expect(page.getByText(UNCONFIRMED)).toBeVisible();
  await expect(replyBox(page)).toHaveValue("Nous regardons.");
  await send(page).click();
  await expect(replyBox(page)).toHaveValue("");
  await expect(messages(page)).toHaveCount(2);
  const keys = sent(fake, "POST", "/v1/tickets/T-2041/messages").map(
    (c) => c.headers["idempotency-key"],
  );
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
});

test("R202 BO-12: an answer to the customer that was lost cannot change, and the retry sends no second one", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "customer_service");
  await page.goto("/fr/reclamations/T-2041");
  await attach(page, pdf());
  await expect(pickedRow(page, "constat.pdf")).toContainText("Prêt");
  await expect(startOver(page)).toHaveCount(0);
  api.state.loseMessage = 1;
  await replyBox(page).fill("Nous regardons.");
  await send(page).click();
  await expect(page.getByText(UNCONFIRMED)).toBeVisible();
  await expect(replyBox(page)).toBeDisabled();
  for (const name of ["Réponse au client", "Note interne", "Modèles", "Retirer constat.pdf"])
    await expect(chip(page, name)).toBeDisabled();
  await expect(joindre(page)).toBeDisabled();
  await expect(page.getByLabel("Attendre une réponse du client")).toBeDisabled();
  await expect(send(page)).toBeFocused();
  await checkPage(page, LOCALES[0]!);
  await send(page).click();
  await expect(replyBox(page)).toHaveValue("");
  await expect(replyBox(page)).toBeEnabled();
  await expect(joindre(page)).toBeEnabled();
  await expect(startOver(page)).toHaveCount(0);
  await expect(messages(page)).toHaveCount(2);
  const posts = sent(fake, "POST", "/v1/tickets/T-2041/messages");
  expect(posts).toHaveLength(2);
  expect(posts[1]!.headers["idempotency-key"]).toBe(posts[0]!.headers["idempotency-key"]);
});

test("R202 BO-12: a lost message is cleared only once the claim has been read", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "customer_service");
  await page.goto("/fr/reclamations/T-2041");
  api.state.loseMessage = 1;
  await replyBox(page).fill("Nous regardons.");
  await send(page).click();
  await expect(page.getByText(UNCONFIRMED)).toBeVisible();
  let down = true;
  await page.route(/\/v1\/tickets\/T-2041\/staff-view$/, (route) =>
    down ? route.fulfill({ status: 503, body: "" }) : route.fallback(),
  );
  await startOver(page).click();
  await expect(page.getByText(frCatalog.backoffice.claims.error)).toBeVisible();
  await expect(replyBox(page)).toHaveValue("Nous regardons.");
  await expect(replyBox(page)).toBeDisabled();
  await expect(startOver(page)).toBeFocused();
  down = false;
  await startOver(page).click();
  await expect(messages(page)).toHaveCount(2);
  await expect(replyBox(page)).toHaveValue("");
  await expect(replyBox(page)).toBeEnabled();
  await expect(page.getByText(UNCONFIRMED)).toHaveCount(0);
  await expect(page.locator("main h1")).toBeFocused();
  // The very same text, on purpose: the claim shows the first one, so this is a second message.
  await replyBox(page).fill("Nous regardons.");
  await send(page).click();
  await expect(messages(page)).toHaveCount(3);
  const keys = sent(fake, "POST", "/v1/tickets/T-2041/messages").map(
    (c) => c.headers["idempotency-key"],
  );
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
});

test("R202 DR22: while a credit note's answer is lost its values cannot change, and the retry sends it again", async ({
  page,
}) => {
  const { api, open, changed, delivered } = await liveSignIn(page, { invoices: 2 });
  await open("/fr/reclamations/T-2041");
  const keys: string[] = [];
  let first: { status: number; body?: unknown } | null = null;
  await page.route(/\/v1\/credit-notes$/, (route) => {
    const request = route.request();
    keys.push(request.headers()["idempotency-key"]!);
    // The API saves it and the answer is lost; the retry gets that answer.
    if (first) return route.fulfill({ status: first.status, json: first.body });
    first = api.handler({
      method: "POST",
      path: "/v1/credit-notes",
      search: "",
      body: request.postDataJSON(),
      headers: request.headers(),
    }) as { status: number; body?: unknown };
    return route.fulfill({ status: 503, body: "" });
  });
  const amount = credit(page).getByLabel("Montant proposé (TND)");
  await amount.fill("90");
  await credit(page).getByLabel("Motif").fill("Article abîmé");
  const submit = credit(page).getByRole("button", { name: "Proposer un avoir" });
  await submit.click();
  await expect(credit(page).getByRole("alert")).toContainText("rien n'est envoyé deux fois");
  for (const label of ["Facture", "Montant proposé (TND)", "Motif"])
    await expect(credit(page).getByLabel(label)).toBeDisabled();
  // The saved one is read, and leaves nothing to credit: the retry stays possible.
  changed("T-2041");
  await delivered();
  await page.clock.runFor(3000);
  await expect(credit(page)).toContainText("Sans numéro");
  await submit.click();
  await expect(credit(page)).toContainText("Avoir proposé.");
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  expect(api.find("T-2041")!.notes).toHaveLength(1);
  await expect(credit(page).getByLabel("Facture")).toBeEnabled();
});

test("R804 DR21: a refused answer keeps the text when the claim was resolved or taken meanwhile", async ({
  page,
}) => {
  const { api } = await signIn(page, "agent");
  await page.goto("/fr/reclamations/T-2041");
  await replyBox(page).fill("Bonjour.");
  api.find("T-2041")!.state = "resolved";
  await send(page).click();
  await expect(page.getByText(/vient d'être résolue/)).toBeVisible();
  await expect(badge(page)).toHaveText("Résolue");
  await expect(noteBox(page)).toHaveValue("Bonjour.");
  api.find("T-2041")!.assignee = { id: "acc-operations", name: "Omar" };
  await addNote(page).click();
  await expect(page.getByText(/Votre texte est conservé ici/)).toBeVisible();
  await expect(page.locator("main textarea")).toHaveValue("Bonjour.");
  await expect(addNote(page)).toBeDisabled();
});

test("T30: an answer that became a note when the claim was resolved stays a note once it is reopened", async ({
  page,
}) => {
  const { api } = await signIn(page, "agent");
  await page.goto("/fr/reclamations/T-2041");
  await replyBox(page).fill("Vérifier avec Sami.");
  api.find("T-2041")!.state = "resolved";
  await send(page).click();
  await expect(noteBox(page)).toHaveValue("Vérifier avec Sami.");
  await page.route("**/v1/tickets/T-2041/messages", (route) => route.abort());
  await addNote(page).click();
  await expect(page.locator("main").getByRole("alert").last()).toBeVisible();
  api.find("T-2041")!.state = "open";
  await page.getByRole("button", { name: "Rouvrir" }).click();
  await expect(badge(page)).toHaveText("Ouverte");
  await expect(noteBox(page)).toHaveValue("Vérifier avec Sami.");
  await expect(send(page)).toHaveCount(0);
});

test("R804: a note refused because the claim was archived meanwhile stays on screen", async ({
  page,
}) => {
  const { api } = await signIn(page, "customer_service");
  await page.goto("/fr/reclamations/T-2041");
  await chip(page, "Note interne").click();
  await noteBox(page).fill("À reprendre.");
  api.find("T-2041")!.state = "archived";
  await addNote(page).click();
  await expect(badge(page)).toHaveText("Archivée");
  await expect(page.getByText(/elle est en lecture seule/)).toBeVisible();
  await expect(page.locator("main textarea")).toHaveValue("À reprendre.");
  await expect(addNote(page)).toBeDisabled();
});

test("T30 BO-12: a note with a PDF and an answer with an image; the customer gets the answer's file only", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "customer_service");
  await page.goto("/fr/reclamations/T-2041");
  await expect(
    page.getByText("Images ou PDF, 5 Mo par fichier, 5 fichiers au maximum"),
  ).toBeVisible();
  await expect(joindre(page)).toHaveAccessibleDescription(/5 fichiers au maximum/);

  await chip(page, "Note interne").click();
  await noteBox(page).fill("Constat du livreur.");
  await attach(page, pdf("constat.pdf"));
  await expect(pickedRow(page, "constat.pdf")).toContainText("Prêt");
  await expect(pickedRow(page, "constat.pdf")).toContainText(/PDF · 1 Ko/);
  await addNote(page).click();
  await expect(messages(page)).toHaveCount(2);
  await expect(picked(page)).toHaveCount(0);

  await chip(page, "Réponse au client").click();
  await replyBox(page).fill("Voici la photo.");
  await attach(page, image("photo.png"));
  await expect(pickedRow(page, "photo.png")).toContainText("Prêt");
  await send(page).click();
  await expect(messages(page)).toHaveCount(3);

  expect(api.state.uploadRequests.map((r) => [r.name, r.type])).toEqual([
    ["constat.pdf", "application/pdf"],
    ["photo.png", "image/png"],
  ]);
  expect(api.state.uploadRequests.every((r) => r.key)).toBe(true);
  expect(sent(fake, "POST", "/v1/tickets/T-2041/messages").map((c) => c.body)).toEqual([
    { message: "Constat du livreur.", internal: true, attachment_ids: ["up-1"] },
    { message: "Voici la photo.", attachment_ids: ["up-2"] },
  ]);
  expect(api.customerView("T-2041").flatMap((m) => m.files)).toEqual(["photo.png"]);

  await tile(page, "photo.png").click();
  const dialog = page.getByRole("dialog", { name: "photo.png" });
  await expect(dialog.getByRole("img", { name: "photo.png" })).toHaveAttribute("src", /^blob:/);
  const fromDialog = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Télécharger" }).click();
  expect((await fromDialog).suggestedFilename()).toBe("photo.png");
  await dialog.getByRole("button", { name: "Fermer" }).click();
  await expect(dialog).toHaveCount(0);

  const download = page.waitForEvent("download");
  await tile(page, "constat.pdf").click();
  expect((await download).suggestedFilename()).toBe("constat.pdf");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

for (const [kind, file, reason] of [
  [
    "too big",
    upload("gros.pdf", "application/pdf", Buffer.alloc(MB5 + 1)),
    "Le fichier dépasse 5 Mo.",
  ],
  ["a docx", upload("lettre.docx", DOCX), "Type non accepté : images (JPEG, PNG, WebP) ou PDF."],
] as const)
  test(`BO-12: ${kind} is refused on screen and nothing is sent`, async ({ page }) => {
    const { api } = await signIn(page, "agent");
    await page.goto("/fr/reclamations/T-2041");
    await attach(page, file);
    await expect(pickedRow(page, file.name)).toContainText(reason);
    await expect(retry(page, file.name)).toHaveCount(0);
    expect(api.state.uploadRequests).toHaveLength(0);
  });

test("BO-12: exactly 5 MB passes", async ({ page }) => {
  const { api } = await signIn(page, "agent");
  await page.goto("/fr/reclamations/T-2041");
  await attach(page, upload("limite.pdf", "application/pdf", Buffer.alloc(MB5)));
  await expect(pickedRow(page, "limite.pdf")).toContainText("Prêt");
  await expect(pickedRow(page, "limite.pdf")).toContainText("5,0 Mo");
  expect(api.state.uploadRequests).toHaveLength(1);
});

test("BO-12: sending waits for the upload; a file the scan refuses blocks until it is removed", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "agent");
  await page.goto("/fr/reclamations/T-2041");
  await replyBox(page).fill("Bonjour.");
  let release = () => {};
  api.state.holdUpload = new Promise<void>((done) => (release = done));
  api.state.refuseUpload = [422, "infected"];
  await attach(page, pdf("virus.pdf"));
  await expect(pickedRow(page, "virus.pdf")).toContainText("Envoi et analyse antivirus…");
  await expect(send(page)).toBeDisabled();
  release();
  await expect(pickedRow(page, "virus.pdf")).toContainText("L'antivirus a refusé ce fichier.");
  await send(page).click();
  await expect(
    page.getByText("Retirez ou réessayez les fichiers refusés avant d'envoyer."),
  ).toBeVisible();
  expect(sent(fake, "POST", "/v1/tickets/T-2041/messages")).toHaveLength(0);
  await remove(page, "virus.pdf").click();
  await expect(page.getByText(/avant d'envoyer/)).toHaveCount(0);
  await send(page).click();
  await expect(messages(page)).toHaveCount(2);
  expect(sent(fake, "POST", "/v1/tickets/T-2041/messages")[0]!.body).toEqual({
    message: "Bonjour.",
  });
});

test("R202 BO-12: a lost upload keeps its key, a lost message keeps files and key", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "agent");
  await page.goto("/fr/reclamations/T-2041");
  api.state.loseUpload = 1;
  await attach(page, pdf());
  await expect(pickedRow(page, "constat.pdf")).toContainText("L'envoi n'a pas abouti.");
  await retry(page, "constat.pdf").click();
  await expect(pickedRow(page, "constat.pdf")).toContainText("Prêt");
  const keys = api.state.uploadRequests.map((r) => r.key);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  expect(api.state.uploads.size).toBe(1);

  api.state.loseMessage = 1;
  await replyBox(page).fill("Voir le constat.");
  await send(page).click();
  await expect(page.getByText(UNCONFIRMED)).toBeVisible();
  await expect(pickedRow(page, "constat.pdf")).toContainText("Prêt");
  await expect(replyBox(page)).toHaveValue("Voir le constat.");
  await send(page).click();
  await expect(messages(page)).toHaveCount(2);
  await expect(picked(page)).toHaveCount(0);
  const posts = sent(fake, "POST", "/v1/tickets/T-2041/messages");
  expect(posts[1]!.headers["idempotency-key"]).toBe(posts[0]!.headers["idempotency-key"]);
});

for (const [reason, message] of [
  ["scanUnavailable", "L'analyse antivirus ne répond pas. Réessayez."],
  ["storeUnavailable", "Le stockage des fichiers ne répond pas. Réessayez."],
  [
    "storageFull",
    "L'espace de stockage des fichiers est plein pour le moment. Réessayez plus tard.",
  ],
  ["", "Le service n'est pas disponible pour le moment. Réessayez."],
] as const)
  test(`T59 BO-12: an upload answered 503 ${reason || "with no reason"} says its cause and keeps the key`, async ({
    page,
  }) => {
    const { api } = await signIn(page, "agent");
    await page.goto("/fr/reclamations/T-2041");
    api.state.refuseUpload = [503, reason];
    await attach(page, pdf());
    await expect(pickedRow(page, "constat.pdf")).toContainText(message);
    await retry(page, "constat.pdf").click();
    await expect(pickedRow(page, "constat.pdf")).toContainText("Prêt");
    const [first, second] = api.state.uploadRequests;
    expect(second!.key).toBe(first!.key);
  });

test("R202 BO-12: an upload answered busy is retried with the same key", async ({ page }) => {
  const { api } = await signIn(page, "agent");
  await page.goto("/fr/reclamations/T-2041");
  api.state.refuseUpload = [409, "busy"];
  await attach(page, pdf());
  await retry(page, "constat.pdf").click();
  await expect(pickedRow(page, "constat.pdf")).toContainText("Prêt");
  const [first, second] = api.state.uploadRequests;
  expect(second!.key).toBe(first!.key);
});

test("BO-12: too many unsent uploads can be tried again; the focus stays in the box", async ({
  page,
}) => {
  const { api } = await signIn(page, "agent");
  await page.goto("/fr/reclamations/T-2041");
  api.state.refuseUpload = [422, "tooManyUnsent"];
  await attach(page, pdf());
  await retry(page, "constat.pdf").press("Enter");
  await expect(joindre(page)).toBeFocused();
  await expect(pickedRow(page, "constat.pdf")).toContainText("Prêt");
  const [first, second] = api.state.uploadRequests;
  expect(second!.key).not.toBe(first!.key);
});

test("T30: files say when the customer will receive them", async ({ page }) => {
  await signIn(page, "agent");
  await page.goto("/fr/reclamations/T-2041");
  await chip(page, "Note interne").click();
  await attach(page, pdf());
  await expect(pickedRow(page, "constat.pdf")).toContainText("Prêt");
  await expect(page.getByText("Le client recevra ces fichiers.")).toHaveCount(0);
  await chip(page, "Réponse au client").click();
  await expect(page.getByText("Le client recevra ces fichiers.")).toBeVisible();
});

test("BO-12: six files, five are kept and it is said", async ({ page }) => {
  const { api } = await signIn(page, "agent");
  await page.goto("/fr/reclamations/T-2041");
  await attach(page, ...[1, 2, 3, 4, 5, 6].map((n) => pdf(`f${n}.pdf`)));
  await expect(picked(page).getByRole("listitem")).toHaveCount(5);
  await expect(
    page.getByText("5 fichiers au maximum. Les autres n'ont pas été ajoutés."),
  ).toBeVisible();
  await expect.poll(() => api.state.uploadRequests.length).toBe(5);
  await remove(page, "f1.pdf").press("Enter");
  await expect(page.getByText(/n'ont pas été ajoutés/)).toHaveCount(0);
  await expect(joindre(page)).toBeFocused();
});

test("BO-12: an expired upload keeps text and files, and is sent again with a new key", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "agent");
  await page.goto("/fr/reclamations/T-2041");
  await replyBox(page).fill("Bonjour.");
  await attach(page, pdf());
  await expect(pickedRow(page, "constat.pdf")).toContainText("Prêt");
  api.state.uploads.clear();
  await send(page).click();
  await expect(page.getByText(/Un fichier joint n'est plus disponible/)).toBeVisible();
  await expect(replyBox(page)).toHaveValue("Bonjour.");
  await expect(pickedRow(page, "constat.pdf")).toContainText("Ce fichier a expiré.");
  await retry(page, "constat.pdf").click();
  await expect(pickedRow(page, "constat.pdf")).toContainText("Prêt");
  const [first, second] = api.state.uploadRequests;
  expect(second!.key).not.toBe(first!.key);
  await send(page).click();
  await expect(messages(page)).toHaveCount(2);
  expect(sent(fake, "POST", "/v1/tickets/T-2041/messages")).toHaveLength(2);
});

test("T30: a file attached as a note on a resolved claim stays a note once it is reopened", async ({
  page,
}) => {
  const { api } = await signIn(page, "agent");
  api.find("T-2041")!.state = "resolved";
  await page.goto("/fr/reclamations/T-2041");
  await attach(page, pdf());
  await expect(pickedRow(page, "constat.pdf")).toContainText("Prêt");
  await actions(page).getByRole("button", { name: "Rouvrir" }).click();
  await expect(badge(page)).toHaveText("Ouverte");
  await expect(addNote(page)).toBeVisible();
  await expect(send(page)).toHaveCount(0);
});

test("BO-12: the files stay on screen, read-only, when the claim closes meanwhile", async ({
  page,
}) => {
  const { api } = await signIn(page, "customer_service");
  await page.goto("/fr/reclamations/T-2041");
  await chip(page, "Note interne").click();
  await attach(page, pdf());
  await noteBox(page).fill("x");
  await noteBox(page).fill("");
  api.find("T-2041")!.state = "archived";
  await actions(page).getByRole("button", { name: "Résoudre" }).click();
  await expect(badge(page)).toHaveText("Archivée");
  await expect(pickedRow(page, "constat.pdf")).toBeVisible();
  await expect(remove(page, "constat.pdf")).toHaveCount(0);
  await expect(joindre(page)).toHaveCount(0);
});

for (const role of ["management", "logistics", "accountant"])
  test(`DR21: ${role} opens a message's file and cannot attach`, async ({ page }) => {
    const { api } = await signIn(page, role);
    api.find("T-2041")!.messages[0]!.attachments = [
      api.stored("f-client", "colis.pdf", "application/pdf", Buffer.from("%PDF-1.4")),
    ];
    await page.goto("/fr/reclamations/T-2041");
    const download = page.waitForEvent("download");
    await tile(page, "colis.pdf").click();
    expect((await download).suggestedFilename()).toBe("colis.pdf");
    await expect(joindre(page)).toHaveCount(0);
    await expect(page.locator('main input[type="file"]')).toHaveCount(0);
  });

test("DR21: a file that is gone says so beside the tile", async ({ page }) => {
  const { api } = await signIn(page, "agent");
  api.find("T-2041")!.messages[0]!.attachments = [
    api.stored("f-client", "colis.pdf", "application/pdf", Buffer.from("%PDF-1.4")),
  ];
  api.state.uploads.clear();
  await page.goto("/fr/reclamations/T-2041");
  await tile(page, "colis.pdf").click();
  await expect(messages(page).first().getByRole("alert")).toHaveText(
    "Ce fichier n'est plus disponible.",
  );
});

const contactCard = (page: Page) => page.getByRole("region", { name: "Demande de contact" });
const contactTile = (page: Page) =>
  contactCard(page).getByRole("button", { name: /recu-envoi\.pdf/ });
const UNSCANNED = "L'antivirus vérifie ce fichier à la première ouverture.";

test("BO-12: the contact file is checked at its first opening", async ({ page }) => {
  const { api } = await signIn(page, "customer_service");
  await page.goto("/fr/reclamations/T-2030");
  await expect(contactCard(page)).toContainText(UNSCANNED);
  const download = page.waitForEvent("download");
  await contactTile(page).click();
  expect((await download).suggestedFilename()).toBe("recu-envoi.pdf");
  await expect(contactCard(page)).not.toContainText(UNSCANNED);
  await expect(contactTile(page)).toBeVisible();
  expect(api.find("T-2030")!.contact!.file!.state).toBe("clean");
});

test("BO-12: a contact file the antivirus refuses is said erased and has no button", async ({
  page,
}) => {
  const { api } = await signIn(page, "customer_service");
  api.state.scan = "infected";
  await page.goto("/fr/reclamations/T-2030");
  await contactTile(page).click();
  await expect(contactCard(page)).toContainText(
    "L'antivirus a refusé ce fichier : il a été effacé.",
  );
  await expect(contactTile(page)).toHaveCount(0);
});

test("BO-12: a contact file waits for the scan to be back", async ({ page }) => {
  const { api } = await signIn(page, "customer_service");
  api.state.scan = "down";
  await page.goto("/fr/reclamations/T-2030");
  await contactTile(page).click();
  await expect(contactCard(page).getByRole("alert")).toContainText("Réessayez");
  api.state.scan = "clean";
  const download = page.waitForEvent("download");
  await contactTile(page).click();
  await download;
  await expect(contactCard(page).getByRole("alert")).toHaveCount(0);
  expect(api.find("T-2030")!.contact!.file).toEqual(contactFile({ state: "clean" }));
});

for (const locale of LOCALES)
  for (const viewport of VIEWPORTS) {
    const size = `${locale.code} at ${viewport.width}px`;
    const base = `/${locale.code}/reclamations`;

    // Three tests (CI8): these eight screens in one test took 10 s of its 30.
    test(`BO-12 claim screens, the list and a new ticket, ${size}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await signIn(page, "customer_service", { invoices: 2 });
      await page.goto(base);
      await expect(rows(page)).toHaveCount(5);
      await checkPage(page, locale);
      await page.locator("main [data-new-ticket]").click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await checkPage(page, locale);
    });

    test(`BO-12 claim screens, a ticket with files, ${size}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const { api } = await signIn(page, "customer_service", { invoices: 2 });
      const t = api.find("T-2041")!;
      const long = "constat-de-remise-du-colis-signe-par-le-destinataire-et-le-livreur.pdf";
      t.messages.push(
        {
          ...t.messages[0]!,
          id: "n1",
          author: "staff",
          author_name: "Lina",
          internal: true,
          attachments: [api.stored("f-note", long, "application/pdf", Buffer.from("%PDF-1.4"))],
        },
        {
          ...t.messages[0]!,
          id: "a1",
          author: "staff",
          author_name: "Lina",
          attachments: [api.stored("f-answer", "photo.png", "image/png", PNG)],
        },
      );
      await page.goto(`${base}/T-2041`);
      await expect(messages(page)).toHaveCount(3);
      await page.locator("main [data-templates]").click();
      await attach(page, pdf(long), upload("lettre.docx", DOCX));
      await expect(page.locator('main [data-file="ready"]')).toHaveCount(1);
      await expect(page.locator('main [data-file="failed"]')).toHaveCount(1);
      await checkPage(page, locale);
      await page.locator("main [data-message] button", { hasText: "photo.png" }).click();
      await expect(page.getByRole("dialog").getByRole("img")).toBeVisible();
      await checkPage(page, locale);
      await page.getByRole("dialog").locator('button[type="submit"]').click();
      await page.locator("main [data-proof]").click();
      await expect(page.getByRole("dialog").getByRole("img")).toHaveCount(2);
      await checkPage(page, locale);
    });

    test(`BO-12 claim screens, a claim from the site and the templates, ${size}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await signIn(page, "customer_service", { invoices: 2 });
      await page.goto(`${base}/T-2030`);
      await expect(messages(page)).toHaveCount(1);
      await checkPage(page, locale);
      await page.goto(`${base}/modeles`);
      await expect(page.locator("main [data-template]")).toHaveCount(2);
      await page.locator("main [data-new-template]").click();
      await checkPage(page, locale);
    });
  }

// BO-12 DR21 live: `claim.changed` on /v1/live, the socket faked as in live.spec.ts. The page's clock is installed, so the debounce is run
// by hand and no test waits for it.

async function liveSignIn(page: Page, options?: Parameters<typeof claimsApi>[1]) {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket("**/v1/live", (ws) => {
    sockets.push(ws);
  });
  const signed = await signIn(page, "customer_service", options);
  await page.clock.install({ time: NOW });
  let n = 0;
  const send = (name: string, data: Record<string, unknown>) => {
    const id = `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
    const at = NOW.toISOString();
    sockets.at(-1)!.send(JSON.stringify({ type: "event", id, name, at, data }));
  };
  const open = async (path: string) => {
    await page.goto(path);
    await expect.poll(() => sockets.length).toBe(1);
    const at = NOW.toISOString();
    sockets[0]!.send(JSON.stringify({ type: "ready", at, heartbeat_seconds: 25 }));
  };
  return {
    ...signed,
    open,
    changed: (ref: string) => send("claim.changed", { ticket_ref: ref }),
    /** An alert shows in the tray: every frame sent before it has then reached the page. */
    delivered: async () => {
      send("alert.created", {
        alert_id: "7d1c1e0a-0a52-4c0e-9b6a-1c1a1f5b2001",
        kind: "claimAnswerLate",
        rule: "R804",
        recipient_role: "customer_service",
        driver_id: null,
        order_id: null,
        tracking_number: null,
        ticket_ref: "T-2036",
        created_at: NOW.toISOString(),
      });
      await expect(page.getByRole("list", { name: "Alertes" })).toBeVisible();
    },
  };
}

test("BO-12 DR21 live: a colleague's answer appears on A16 and what is typed, attached and open stays", async ({
  page,
}) => {
  const { api, fake, open, changed, delivered } = await liveSignIn(page, { invoices: 2 });
  await open("/fr/reclamations/T-2041");
  await expect(messages(page)).toHaveCount(1);
  await replyBox(page).fill("Je regarde la");
  await attach(page, pdf());
  await expect(pickedRow(page, "constat.pdf")).toBeVisible();
  await chip(page, "Modèles").click();
  await expect(chip(page, "Accusé de réception")).toBeVisible();
  await credit(page).getByRole("textbox", { name: "Montant" }).fill("12,500");
  const reads = () => sent(fake, "GET", "/v1/tickets/T-2041/staff-view").length;
  const before = reads();

  // Another claim's event reads nothing.
  changed("T-2044");
  await delivered();
  await page.clock.runFor(3000);

  // A colleague answers, and a credit note of theirs takes all of the first invoice.
  const ticket = api.find("T-2041")!;
  ticket.messages.push({
    ...ticket.messages[0]!,
    id: "msg-colleague",
    author: "staff",
    author_name: "Sami K.",
    body: "Je m'en occupe aussi.",
  });
  ticket.notes.push({
    id: "note-colleague",
    number: null,
    status: "proposed",
    total_millimes: 90_000,
    invoice_id: INVOICE,
    invoice_number: "FAC-2026-0000007",
  } as (typeof ticket.notes)[number]);
  changed("T-2041");
  await delivered();
  await page.clock.runFor(3000);

  await expect(messages(page)).toHaveCount(2);
  await expect(messages(page).nth(1)).toContainText("Je m'en occupe aussi.");
  expect(reads()).toBe(before + 1);
  await expect(replyBox(page)).toHaveValue("Je regarde la");
  await expect(pickedRow(page, "constat.pdf")).toBeVisible();
  await expect(chip(page, "Accusé de réception")).toBeVisible();
  // What was typed stays with its invoice: it never moves to the other one by itself.
  await expect(credit(page).getByRole("combobox", { name: "Facture" })).toHaveValue(INVOICE);
});

test("BO-12 T30 live: an answer being typed when a colleague resolves the claim never becomes a note by itself", async ({
  page,
}) => {
  const { api, fake, open, changed, delivered } = await liveSignIn(page);
  await open("/fr/reclamations/T-2041");
  await replyBox(page).fill("Bonjour, votre colis arrive demain.");
  api.find("T-2041")!.state = "resolved";
  changed("T-2041");
  await delivered();
  await page.clock.runFor(3000);
  await expect(badge(page)).toHaveText("Résolue");
  await expect(replyBox(page)).toHaveValue("Bonjour, votre colis arrive demain.");
  await expect(page.getByRole("status").filter({ hasText: "Rouvrez-la" })).toBeVisible();
  await expect(send(page)).toBeDisabled();
  // Only the person makes it a note.
  await chip(page, "Note interne").click();
  await expect(noteBox(page)).toHaveValue("Bonjour, votre colis arrive demain.");
  await expect(addNote(page)).toBeEnabled();
  expect(sent(fake, "POST", "/v1/tickets/T-2041/messages")).toHaveLength(0);
});

test("BO-12 T30 live: a note box entered on a resolved claim stays one when a colleague reopens it", async ({
  page,
}) => {
  const { api, open, changed, delivered } = await liveSignIn(page);
  api.find("T-2041")!.state = "resolved";
  await open("/fr/reclamations/T-2041");
  await noteBox(page).focus();
  api.find("T-2041")!.state = "open";
  changed("T-2041");
  await delivered();
  await page.clock.runFor(3000);
  await expect(badge(page)).toHaveText("Ouverte");
  await noteBox(page).fill("À vérifier avec Sami.");
  await expect(send(page)).toHaveCount(0);
  await expect(addNote(page)).toBeEnabled();
});

test("BO-12 T30 live: a file picked for a note stays with the note when the claim is reopened behind the file window", async ({
  page,
}) => {
  const { api, open, changed, delivered } = await liveSignIn(page);
  api.find("T-2041")!.state = "resolved";
  await open("/fr/reclamations/T-2041");
  const chooser = page.waitForEvent("filechooser");
  await joindre(page).click();
  const files = await chooser;
  api.find("T-2041")!.state = "open";
  changed("T-2041");
  await delivered();
  await page.clock.runFor(3000);
  await expect(badge(page)).toHaveText("Ouverte");
  await files.setFiles(pdf());
  await expect(pickedRow(page, "constat.pdf")).toBeVisible();
  await expect(noteBox(page)).toBeVisible();
  await expect(send(page)).toHaveCount(0);
});

test("BO-12 DR21 live: a new claim appears on A15, the loaded pages and the new-ticket dialog stay", async ({
  page,
}) => {
  const { api, open, changed, delivered } = await liveSignIn(page, { pageSize: 3 });
  await open("/fr/reclamations");
  await expect(rows(page)).toHaveCount(3);
  await page.getByRole("button", { name: "Afficher plus" }).click();
  await expect(rows(page)).toHaveCount(5);
  await page.getByRole("button", { name: "Nouveau ticket" }).click();
  const code = page.getByRole("dialog").getByRole("textbox").first();
  await code.fill("FG-Q2PV");

  api.state.tickets.unshift({ ...api.find("T-2036")!, ref: "T-2050" });
  changed("T-2050");
  await delivered();
  await page.clock.runFor(3000);

  await expect(row(page, "T-2050")).toHaveCount(1);
  await expect(rows(page)).toHaveCount(6);
  await expect(code).toHaveValue("FG-Q2PV");
});

const newDialog = (page: Page) => page.getByRole("dialog", { name: "Nouveau ticket" });
async function fillNewTicket(page: Page) {
  await page.goto("/fr/reclamations");
  await page.getByRole("button", { name: "Nouveau ticket" }).click();
  const dialog = newDialog(page);
  await dialog.getByLabel("Numéro de commande").fill("FG-Q2PV-6XKB");
  await dialog.getByLabel("Sujet").selectOption("delay");
  await dialog.getByLabel("Message").fill("Le colis a du retard.");
  return dialog;
}
const openTicket = (page: Page) =>
  newDialog(page).getByRole("button", { name: "Ouvrir le ticket" });
type NewBody = { attachment_ids?: string[] };

test("BO-12: a new ticket takes a PDF, which is on the opened ticket; closing keeps the draft", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "agent");
  const dialog = await fillNewTicket(page);
  await expect(dialog.getByRole("button", { name: "Joindre" })).toHaveAccessibleDescription(/5 Mo/);
  await attach(page, pdf());
  await expect(pickedRow(page, "constat.pdf")).toContainText("Prêt");
  await expect(dialog).toContainText("Le client recevra ces fichiers.");
  // A cancelled file window does not close the dialog.
  await dialog.locator('input[type="file"]').dispatchEvent("cancel", { bubbles: true });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: "Nouveau ticket" }).click();
  await expect(pickedRow(page, "constat.pdf")).toContainText("Prêt");
  await expect(dialog.getByLabel("Message")).toHaveValue("Le colis a du retard.");
  await openTicket(page).click();
  await expect(page).toHaveURL(/\/fr\/reclamations\/T-2050$/);
  await expect(tile(page, "constat.pdf")).toBeVisible();
  expect((sent(fake, "POST", "/v1/tickets")[0]!.body as NewBody).attachment_ids).toEqual(["up-1"]);
  expect(api.state.uploadRequests).toHaveLength(1);
});

test("BO-12: a new ticket waits for its uploads; a refused file blocks until it is removed", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "agent");
  const dialog = await fillNewTicket(page);
  let release = () => {};
  api.state.holdUpload = new Promise<void>((done) => (release = done));
  api.state.refuseUpload = [422, "infected"];
  await attach(page, pdf("virus.pdf"));
  await expect(openTicket(page)).toBeDisabled();
  release();
  await expect(pickedRow(page, "virus.pdf")).toContainText("L'antivirus a refusé ce fichier.");
  await openTicket(page).click();
  await expect(
    dialog.getByText("Retirez ou réessayez les fichiers refusés avant d'envoyer."),
  ).toBeVisible();
  expect(sent(fake, "POST", "/v1/tickets")).toHaveLength(0);
  await remove(page, "virus.pdf").click();
  await expect(dialog.getByRole("button", { name: "Joindre" })).toBeFocused();
  await openTicket(page).click();
  await expect(page).toHaveURL(/T-2050$/);
  expect(sent(fake, "POST", "/v1/tickets")[0]!.body).not.toHaveProperty("attachment_ids");
});

test("SEC10 BO-12: a PDF that cannot be taken says why and what to send", async ({ page }) => {
  const { api } = await signIn(page, "agent");
  await fillNewTicket(page);
  api.state.refuseUpload = [400, "pdfRefused"];
  await attach(page, pdf("contrat.pdf"));
  await expect(pickedRow(page, "contrat.pdf")).toContainText(
    frCatalog.forms.errors.pdfRefused.replace("{pages}", "50"),
  );
});

test("R202 BO-12: a new ticket's lost upload is retried; an expired one is sent again", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "agent");
  const dialog = await fillNewTicket(page);
  api.state.loseUpload = 1;
  await attach(page, pdf());
  await retry(page, "constat.pdf").click();
  await expect(pickedRow(page, "constat.pdf")).toContainText("Prêt");
  const [first, again] = api.state.uploadRequests;
  expect(again!.key).toBe(first!.key);
  api.state.uploads.clear();
  await openTicket(page).click();
  await expect(dialog.getByText(/Un fichier joint n'est plus disponible/)).toBeVisible();
  await expect(retry(page, "constat.pdf")).toBeVisible();
  await retry(page, "constat.pdf").click();
  await expect(pickedRow(page, "constat.pdf")).toContainText("Prêt");
  await openTicket(page).click();
  await expect(page).toHaveURL(/T-2050$/);
  await expect(tile(page, "constat.pdf")).toBeVisible();
  expect(sent(fake, "POST", "/v1/tickets")).toHaveLength(2);
});

const subject = (page: Page) => actions(page).getByRole("combobox", { name: "Sujet" });
const patches = (fake: Fake) => sent(fake, "PATCH", "/v1/tickets/T-2039").map((c) => c.body);

test("T48 R801 BO-12: a subject changed to damage asks the date first; cancel keeps the old one", async ({
  page,
}) => {
  const { fake } = await signIn(page, "customer_service");
  await page.goto("/fr/reclamations/T-2039");
  await subject(page).selectOption("damage");
  const dialog = page.getByRole("dialog", { name: "Changer le sujet : Colis endommagé" });
  await expect(dialog).toContainText("Le client voit cette date.");
  await expect(subject(page)).toHaveValue("billing");
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await expect(dialog).toBeHidden();
  await expect(subject(page)).toBeFocused();
  await expect(subject(page)).toHaveValue("billing");
  expect(patches(fake)).toEqual([]);

  await subject(page).selectOption("damage");
  const submit = dialog.getByRole("button", { name: "Changer le sujet" });
  await submit.click();
  await expect(dialog.getByText("Indiquez la date de la constatation.")).toBeVisible();
  expect(patches(fake)).toEqual([]);
  await dialog.getByLabel(frCatalog.claims.new.foundOn).fill("2026-12-21");
  await dialog.getByLabel("Heure (si connue)").fill("09:30");
  await submit.click();
  await expect(dialog).toBeHidden();
  await expect(subject(page)).toBeFocused();
  await expect(subject(page)).toHaveValue("damage");
  await expect(order(page)).toContainText("Constaté le");
  await expect(order(page)).toContainText(/09\D+30/);
  expect(patches(fake)).toEqual([
    { category: "damage", found_on: "2026-12-21", found_time: "09:30" },
  ]);
  // The stored date is kept: loss goes straight.
  await subject(page).selectOption("loss");
  await expect(subject(page)).toHaveValue("loss");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(patches(fake).at(-1)).toEqual({ category: "loss" });
});

test("R202 R801 BO-12: a change whose answer was lost is sent again from the window and closes it", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "customer_service");
  await page.goto("/fr/reclamations/T-2039");
  await subject(page).selectOption("damage");
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(frCatalog.claims.new.foundOn).fill("2026-12-21");
  api.state.loseChange = true;
  await dialog.getByRole("button", { name: "Changer le sujet" }).click();
  await expect(dialog.getByText(/Le service ne répond pas/)).toBeVisible();
  await dialog.getByRole("button", { name: "Changer le sujet" }).click();
  await expect(dialog).toBeHidden();
  await expect(subject(page)).toHaveValue("damage");
  expect(patches(fake)).toHaveLength(2);
});

test("T48 R801 BO-12: a late change asks a reason; another refusal keeps what was typed", async ({
  page,
}) => {
  const { api, fake } = await signIn(page, "customer_service");
  await page.goto("/fr/reclamations/T-2039");
  await subject(page).selectOption("loss");
  const dialog = page.getByRole("dialog");
  const submit = dialog.getByRole("button", { name: "Changer le sujet" });
  const foundOn = dialog.getByLabel(frCatalog.claims.new.foundOn);
  const reason = dialog.getByLabel("Motif de la prise en charge hors délai");
  const late = dialog.getByText(frCatalog.backoffice.claims.actions.toDated.late);
  await foundOn.fill("2026-12-01");
  await submit.click();
  await expect(late).toBeVisible();
  await expect(dialog.getByText(frCatalog.backoffice.claims.errors.reportedLate)).toHaveCount(0);
  await expect(reason).toBeFocused();
  await reason.fill("Appel reçu en retard.");
  await foundOn.fill("2026-12-02");
  await expect(reason).toHaveCount(0);
  await expect(late).toHaveCount(0);
  await submit.click();
  await expect(reason).toHaveValue("");
  await submit.click();
  await expect(dialog.getByText("Saisissez le motif.", { exact: true })).toBeVisible();
  await reason.fill("Appel reçu en retard.");
  api.state.refuseChange = { status: 503, body: {} };
  await submit.click();
  await expect(dialog.getByText(/Le service ne répond pas/)).toBeVisible();
  await expect(late).toHaveCount(0);
  await expect(foundOn).toHaveValue("2026-12-02");
  await expect(reason).toHaveValue("Appel reçu en retard.");
  await submit.click();
  await expect(dialog).toBeHidden();
  await expect(order(page)).toContainText("Appel reçu en retard.");
  expect(patches(fake).at(-1)).toEqual({
    category: "loss",
    found_on: "2026-12-02",
    late_reason: "Appel reçu en retard.",
  });
});

for (const [locale, t] of [
  [LOCALES[0], frCatalog],
  [LOCALES[1], arCatalog],
] as const)
  test(`BO-12 (${locale.code}): the new-ticket window with a file and the date window fit 360 px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await signIn(page, "customer_service");
    await page.goto(`/${locale.code}/reclamations`);
    await page.locator("main [data-new-ticket]").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel(t.backoffice.claims.new.category).selectOption("damage");
    await page
      .locator('input[type="file"]')
      .setInputFiles([pdf("un-constat-au-nom-vraiment-tres-long-du-colis-abime.pdf")]);
    await expect(dialog.locator('[data-file="ready"]')).toHaveCount(1);
    await checkPage(page, locale);
    const fits = () => dialog.evaluate((d) => d.scrollWidth <= d.clientWidth);
    expect(await fits()).toBe(true);

    await page.goto(`/${locale.code}/reclamations/T-2039`);
    await page
      .getByRole("combobox", { name: t.backoffice.claims.actions.category })
      .selectOption("damage");
    await dialog.getByLabel(t.claims.new.foundOn).fill("2026-12-01");
    await dialog
      .getByRole("button", { name: t.backoffice.claims.actions.toDated.submit, exact: true })
      .click();
    await expect(dialog.getByLabel(t.backoffice.claims.new.lateReason)).toBeFocused();
    await checkPage(page, locale);
    expect(await fits()).toBe(true);
  });

test("R202 BO-12 T30 live: a lost answer can still be sent again once a colleague resolved the claim", async ({
  page,
}) => {
  const { api, fake, open, changed, delivered } = await liveSignIn(page);
  await open("/fr/reclamations/T-2041");
  api.state.loseMessage = 1;
  await replyBox(page).fill("Nous regardons.");
  await send(page).click();
  await expect(page.getByText(UNCONFIRMED)).toBeVisible();
  api.find("T-2041")!.state = "resolved";
  changed("T-2041");
  await delivered();
  await page.clock.runFor(3000);
  await expect(badge(page)).toHaveText("Résolue");
  await expect(replyBox(page)).toBeDisabled();
  await expect(page.getByText(frCatalog.backoffice.claims.composer.resolvedOnly)).toHaveCount(0);
  await send(page).click();
  await expect(messages(page)).toHaveCount(2);
  await expect(noteBox(page)).toHaveValue("");
  const posts = sent(fake, "POST", "/v1/tickets/T-2041/messages");
  expect(posts).toHaveLength(2);
  expect(posts[1]!.headers["idempotency-key"]).toBe(posts[0]!.headers["idempotency-key"]);
});

test("R202 R804 BO-12 live: a lost answer can still be sent again once the claim was archived", async ({
  page,
}) => {
  const { api, fake, open, changed, delivered } = await liveSignIn(page);
  await open("/fr/reclamations/T-2041");
  api.state.loseMessage = 1;
  await replyBox(page).fill("Nous regardons.");
  await send(page).click();
  await expect(page.getByText(UNCONFIRMED)).toBeVisible();
  api.find("T-2041")!.state = "archived";
  changed("T-2041");
  await delivered();
  await page.clock.runFor(3000);
  await expect(badge(page)).toHaveText("Archivée");
  await expect(page.getByText(frCatalog.backoffice.claims.composer.closed)).toHaveCount(0);
  await send(page).click();
  await expect(messages(page)).toHaveCount(2);
  await expect(replyBox(page)).toHaveCount(0);
  await expect(page.locator("main h1")).toBeFocused();
  const posts = sent(fake, "POST", "/v1/tickets/T-2041/messages");
  expect(posts).toHaveLength(2);
  expect(posts[1]!.headers["idempotency-key"]).toBe(posts[0]!.headers["idempotency-key"]);
});

test("R202 BO-12: an older message with the same words does not prove that the lost one was saved", async ({
  page,
}) => {
  const { fake } = await signIn(page, "customer_service");
  await page.goto("/fr/reclamations/T-2041");
  await replyBox(page).fill("Nous regardons.");
  await send(page).click();
  await expect(messages(page)).toHaveCount(2);
  // Cut before it reaches the API: nothing is stored.
  const keys: string[] = [];
  let cut = true;
  await page.route(/\/v1\/tickets\/T-2041\/messages$/, (route) => {
    keys.push(route.request().headers()["idempotency-key"]!);
    return cut ? route.abort() : route.fallback();
  });
  await replyBox(page).fill("Nous regardons.");
  await send(page).click();
  await expect(page.getByText(UNCONFIRMED)).toBeVisible();
  cut = false;
  await startOver(page).click();
  await expect(replyBox(page)).toHaveValue("");
  await replyBox(page).fill("Nous regardons.");
  await send(page).click();
  await expect(messages(page)).toHaveCount(3);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  expect(sent(fake, "POST", "/v1/tickets/T-2041/messages")).toHaveLength(2);
});

test("R804 BO-12 live: the focus goes to the title when the claim is archived while a message is sent", async ({
  page,
}) => {
  const { api, open, changed, delivered } = await liveSignIn(page);
  await open("/fr/reclamations/T-2041");
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/v1\/tickets\/T-2041\/messages$/, async (route) => {
    const id = "9c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d09";
    await held;
    await route.fulfill({ status: 201, json: { id } });
  });
  await replyBox(page).fill("Nous regardons.");
  await send(page).click();
  api.find("T-2041")!.state = "archived";
  changed("T-2041");
  await delivered();
  await page.clock.runFor(3000);
  await expect(badge(page)).toHaveText("Archivée");
  release();
  await expect(replyBox(page)).toHaveCount(0);
  await expect(page.locator("main h1")).toBeFocused();
});

test("R804 BO-12 live: a person who left the box during a send keeps the focus when the claim is archived", async ({
  page,
}) => {
  const { api, open, changed, delivered } = await liveSignIn(page);
  await open("/fr/reclamations/T-2041");
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/v1\/tickets\/T-2041\/messages$/, async (route) => {
    await held;
    await route.fallback();
  });
  await replyBox(page).fill("Nous regardons.");
  await send(page).click();
  await expect(send(page)).toBeDisabled();
  const back = page.locator("main").getByRole("link", { name: frCatalog.backoffice.claims.back });
  await back.focus();
  release();
  await expect(messages(page)).toHaveCount(2);
  api.find("T-2041")!.state = "archived";
  changed("T-2041");
  await delivered();
  await page.clock.runFor(3000);
  await expect(replyBox(page)).toHaveCount(0);
  await expect(back).toBeFocused();
});

test("R804 BO-12 live: the page does not move when the claim is archived while the person only reads", async ({
  page,
}) => {
  const { api, open, changed, delivered } = await liveSignIn(page);
  await page.setViewportSize({ width: 360, height: 400 });
  await open("/fr/reclamations/T-2041");
  await expect(replyBox(page)).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 300));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(300);
  api.find("T-2041")!.state = "archived";
  changed("T-2041");
  await delivered();
  await page.clock.runFor(3000);
  await expect(replyBox(page)).toHaveCount(0);
  await expect(page.locator("main h1")).not.toBeFocused();
  // The browser itself adds what came in above the text being read.
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThanOrEqual(300);
});
