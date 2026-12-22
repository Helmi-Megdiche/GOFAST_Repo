import { expect, test, type Page } from "@playwright/test";
import { INVOICE, INVOICE_2, NOW, PHOTO, claimsApi } from "./claims-fixtures";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";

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
const actions = (page: Page) => page.getByRole("region", { name: "Actions" });
const credit = (page: Page) => page.getByRole("region", { name: "Geste commercial" });
const order = (page: Page) => page.getByRole("region", { name: "Commande" });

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
  await actions(page).getByRole("combobox", { name: "Sujet" }).selectOption("damage");
  await expect(page.locator("main h1")).toHaveText("Colis endommagé");
  expect(sent(fake, "PATCH", "/v1/tickets/T-2044").map((c) => c.body)).toEqual([
    { assignee_id: "acc-agent" },
    { priority: "high" },
    { category: "damage" },
  ]);
});

test("R801: the order card says whether it was reported within 48 h", async ({ page }) => {
  await signIn(page, "customer_service");
  await page.goto("/fr/reclamations/T-2041");
  await expect(order(page)).toContainText("Sous 48 h, recevable");
  await expect(order(page)).toContainText("Sami");
  await expect(order(page)).toContainText("120,000");
  await expect(order(page).getByRole("link", { name: "FG-Q2PV-6XKB" })).toHaveAttribute(
    "href",
    /\/fr\/commandes\/ee1d7c1e/,
  );
  await expect(page.locator('main a[href="tel:+21622123456"]')).toBeVisible();
  await page.goto("/fr/reclamations/T-2039");
  await expect(order(page)).toContainText("Plus de 48 h après la livraison");
  await expect(order(page)).toContainText("constatation");
  await expect(order(page)).toContainText("Non déclarée");
  await page.goto("/fr/reclamations/T-2044");
  await expect(order(page)).toContainText("Colis non livré");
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
  await expect(dialog.getByRole("img", { name: "Signature, colis 2" })).toBeVisible();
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
  await expect(contact).toContainText("hedi@fastgo.example");
  await expect(contact).toContainText("FG-7K4M-2QXP");
  await expect(contact).toContainText("Il ne peut pas encore être ouvert.");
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
  await expect(page.getByText(/rien n'est envoyé deux fois/)).toBeVisible();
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

for (const locale of LOCALES)
  for (const viewport of VIEWPORTS)
    test(`BO-12 claim screens ${locale.code} at ${viewport.width}px`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const { api } = await signIn(page, "customer_service", { invoices: 2 });
      const t = api.find("T-2041")!;
      t.messages.push(
        { ...t.messages[0]!, id: "n1", author: "staff", author_name: "Lina", internal: true },
        { ...t.messages[0]!, id: "a1", author: "staff", author_name: "Lina" },
      );
      const base = `/${locale.code}/reclamations`;
      await page.goto(base);
      await expect(rows(page)).toHaveCount(5);
      await checkPage(page, locale);
      await page.locator("main [data-new-ticket]").click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await checkPage(page, locale);
      await page.goto(`${base}/T-2041`);
      await expect(messages(page)).toHaveCount(3);
      await page.locator("main [data-templates]").click();
      await checkPage(page, locale);
      await page.locator("main [data-proof]").click();
      await expect(page.getByRole("dialog").getByRole("img")).toHaveCount(2);
      await checkPage(page, locale);
      await page.goto(`${base}/T-2030`);
      await expect(messages(page)).toHaveCount(1);
      await checkPage(page, locale);
      await page.goto(`${base}/modeles`);
      await expect(page.locator("main [data-template]")).toHaveCount(2);
      await page.locator("main [data-new-template]").click();
      await checkPage(page, locale);
    });
