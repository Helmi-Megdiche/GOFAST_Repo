import { expect, test, type Browser, type Page } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";
import { YASMINE, merchantApi } from "./merchant-fixtures";
import { pricingApi } from "./pricing-fixtures";
import { routeTiles } from "@fastgo/config/e2e/tiles";
import { onToday } from "./today";

// ADM8 DR34 CC3 T54 (A33 Paramètres, and the credit ceiling asked from A25), against a stateful fake /v1.

type Role = Parameters<typeof me>[0] & string;

function fakes() {
  const merchants = merchantApi();
  const api = pricingApi({ contracts: () => merchants.state.contracts });
  return { api, merchants };
}
async function signIn(page: Page, f: ReturnType<typeof fakes>, role: Role) {
  f.api.state.actor = `acc-${role}`;
  f.merchants.state.actor = `acc-${role}`;
  await onToday(page);
  return fakeApi(page, { me: me(role), handlers: [f.api.handler, f.merchants.handler] });
}
const row = (page: Page, name: string) => page.locator(`main li[data-setting="${name}"]`);
const changes = (page: Page) => page.locator("main tr[data-change]");
const B2B = "cash_ceiling_b2b_millimes";

test("T54 CC3 DR34: admin asks, the value waits, management approves", async ({
  page,
  browser,
}) => {
  const f = fakes();
  const admin = await signIn(page, f, "admin");
  await page.goto("/fr/parametres");
  await expect(row(page, B2B)).toContainText("1 500,000 TND");
  await page.getByRole("button", { name: "Modifier : Plafond de caisse commerçants" }).click();
  const dialog = page.getByRole("dialog", { name: "Demander un changement" });
  const value = dialog.getByRole("textbox", { name: "Nouvelle valeur (TND)" });
  await expect(dialog).toContainText("Rien ne change avant la validation par la Direction");
  await value.fill("1500");
  await dialog.getByRole("button", { name: "Envoyer la demande" }).click();
  await expect(dialog.getByText("C'est déjà la valeur en vigueur.")).toBeVisible();
  await expect(value).toBeFocused();
  await value.fill("2 000,5");
  await dialog.getByRole("button", { name: "Envoyer la demande" }).click();
  await expect(dialog).toBeHidden();
  await expect(row(page, B2B)).toContainText("1 500,000 TND");
  await expect(row(page, B2B)).toContainText("Demande en attente : 2 000,500 TND");
  const sent = admin.calls.find((c) => c.method === "POST")!;
  expect(sent.body).toEqual({ setting: B2B, value: 2_000_500 });
  expect(sent.headers["idempotency-key"]).toBeTruthy();
  // The dialog says that a request already waits.
  await page.getByRole("button", { name: "Modifier : Plafond de caisse commerçants" }).click();
  await expect(dialog).toContainText("Une demande attend déjà la validation");
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await page.getByRole("tab", { name: "Demandes" }).click();
  await expect(changes(page)).toContainText("En attente");
  await expect(page.getByRole("button", { name: /^Valider :/ })).toHaveCount(0);
  expect(admin.unexpected).toEqual([]);

  const context = await browser.newContext();
  const boss = await context.newPage();
  const fake = await signIn(boss, f, "management");
  await boss.goto("/fr/parametres?onglet=demandes");
  await expect(changes(boss)).toContainText("Nadia B.");
  await boss.getByRole("button", { name: "Valider : Plafond de caisse commerçants" }).click();
  const confirm = boss.getByRole("dialog", { name: "Valider le changement" });
  await expect(confirm).toContainText("1 500,000 TND");
  await expect(confirm).toContainText("2 000,500 TND");
  await expect(confirm).toContainText("La valeur s'applique dès la validation.");
  await confirm.getByRole("button", { name: "Valider le changement" }).click();
  await expect(confirm).toBeHidden();
  await expect(boss.getByText("Changement validé.")).toBeVisible();
  await boss.getByRole("tab", { name: "Valeurs en vigueur" }).click();
  await expect(row(boss, B2B)).toContainText("2 000,500 TND");
  await expect(row(boss, B2B)).not.toContainText("Demande en attente");
  await expect(boss.getByRole("button", { name: /^Modifier : / })).toHaveCount(0);
  expect(fake.unexpected).toEqual([]);
  await context.close();
});

const CANCEL = "cancel_fee_millimes";
const CANCEL_LABEL = "Frais d'annulation après l'arrivée du livreur";

test("DR34 CC3 BO-13: admin asks 7 DT for the cancel fee of 5, management approves, never the asker", async ({
  page,
  browser,
}) => {
  const f = fakes();
  const admin = await signIn(page, f, "admin");
  await page.goto("/fr/parametres");
  const fees = page.getByRole("region", { name: "Frais", exact: true });
  await expect(fees.locator("li")).toHaveCount(4);
  await expect(fees).toContainText(
    "Les commandes et les devis déjà faits gardent les montants annoncés. Les frais d'annulation s'appliquent aux prochaines annulations.",
  );
  await expect(row(page, CANCEL)).toContainText(CANCEL_LABEL);
  await expect(row(page, CANCEL)).toContainText("5,000 TND");
  await expect(row(page, "retry_fee_millimes")).toContainText(
    "Frais d'un nouvel essai de livraison",
  );
  // 0 is free, and reads as an amount.
  await expect(row(page, "retry_fee_millimes")).toContainText("0,000 TND");
  await expect(row(page, "return_fee_millimes")).toContainText(
    "Frais de retour à l'expéditeur, par colis",
  );
  await expect(row(page, "travel_fee_millimes")).toContainText(
    "Frais de déplacement, collecte impossible",
  );
  await page.getByRole("button", { name: `Modifier : ${CANCEL_LABEL}` }).click();
  const dialog = page.getByRole("dialog", { name: "Demander un changement" });
  await dialog.getByRole("textbox", { name: "Nouvelle valeur (TND)" }).fill("7");
  await dialog.getByRole("button", { name: "Envoyer la demande" }).click();
  await expect(dialog).toBeHidden();
  await expect(row(page, CANCEL)).toContainText("Demande en attente : 7,000 TND");
  expect(admin.calls.find((c) => c.method === "POST")!.body).toEqual({
    setting: CANCEL,
    value: 7_000,
  });
  expect(admin.unexpected).toEqual([]);

  const context = await browser.newContext();
  const boss = await context.newPage();
  const fake = await signIn(boss, f, "management");
  await boss.goto("/fr/parametres?onglet=demandes");
  await boss.getByRole("button", { name: `Valider : ${CANCEL_LABEL}` }).click();
  const confirm = boss.getByRole("dialog", { name: "Valider le changement" });
  await expect(confirm).toContainText("5,000 TND");
  await expect(confirm).toContainText("7,000 TND");
  // The server knows the asker is the one who confirms: refused (CC3).
  f.api.state.actor = "acc-admin";
  await confirm.getByRole("button", { name: "Valider le changement" }).click();
  await expect(confirm).toContainText(
    "Vous avez fait cette demande : une autre personne doit la valider.",
  );
  f.api.state.actor = "acc-management";
  await confirm.getByRole("button", { name: "Valider le changement" }).click();
  await expect(boss.getByText("Changement validé.")).toBeVisible();
  await boss.getByRole("tab", { name: "Valeurs en vigueur" }).click();
  await expect(row(boss, CANCEL)).toContainText("7,000 TND");
  expect(fake.unexpected).toEqual([]);
  await context.close();
});

test("CC3 DR34: no button on one's own request, none on an outdated one", async ({ page }) => {
  const f = fakes();
  const ask = (value: number, by: string) => {
    const made = f.api.askChange({ setting: "cash_warn_percent", value }, by);
    if (made === "abort" || !("setting" in made)) throw new Error("refused");
    f.api.state.changes.push(made);
    return made;
  };
  ask(70, "acc-management");
  ask(90, "acc-admin").outdated = true;
  await signIn(page, f, "management");
  await page.goto("/fr/parametres?onglet=demandes");
  await expect(changes(page)).toHaveCount(2);
  await expect(changes(page).filter({ hasText: "Votre demande" })).toHaveCount(1);
  await expect(changes(page).filter({ hasText: "Dépassée" })).toContainText(
    "Un autre changement a été validé",
  );
  await expect(page.getByRole("button", { name: /^Valider :/ })).toHaveCount(0);
  // An outdated request does not show as waiting.
  await page.getByRole("tab", { name: "Valeurs en vigueur" }).click();
  await expect(row(page, "cash_warn_percent")).toContainText("Demande en attente : 70 %");
  await expect(row(page, "cash_warn_percent")).not.toContainText("90 %");
});

test("DR34 A33: units, a rule that is off, and a setting the screen does not know", async ({
  page,
}) => {
  const f = fakes();
  await signIn(page, f, "admin");
  await page.goto("/fr/parametres");
  await expect(row(page, "mission_offer_seconds")).toContainText("2 min");
  await expect(row(page, "driver_presence_seconds")).toContainText("90 s");
  await expect(row(page, "cash_handover_cutoff_hour")).toContainText("20 h");
  await expect(row(page, "auto_confirm_max_millimes")).toContainText("Désactivé");
  await expect(row(page, "promise_standard_days")).toContainText("1 jour");
  await expect(row(page, B2B)).toContainText("Modifié le");
  await expect(row(page, "cash_warn_percent")).toContainText("Valeur de départ");
  const alerts = page.getByRole("region", { name: "Alertes d'exploitation" });
  await expect(alerts).toContainText("Alerte commande Express à confirmer après");
  const other = page.getByRole("region", { name: "Autres" });
  await expect(other).toContainText("brand_new_setting");
  await expect(other).toContainText("7");
  await expect(page.getByRole("button", { name: "Enregistrer" })).toHaveCount(0);

  await page.getByRole("button", { name: "Modifier : Refus avant alerte" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Entre 1 et 100.");
  await dialog.getByRole("textbox", { name: "Nouvelle valeur (nombre)" }).fill("101");
  await dialog.getByRole("button", { name: "Envoyer la demande" }).click();
  await expect(dialog).toContainText("hors des limites");
});

test("AL20 DR34: admin asks for the number drivers call; it reads +216, left to right", async ({
  page,
}) => {
  const f = fakes();
  const fake = await signIn(page, f, "admin");
  await page.goto("/fr/parametres");
  const number = row(page, "driver_manager_phone");
  await expect(number).toContainText("Numéro que les livreurs appellent");
  await expect(number).toContainText("À fixer");
  await number.getByRole("button").click();
  const dialog = page.getByRole("dialog", { name: "Demander un changement" });
  await expect(dialog).toContainText(
    "Le responsable logistique. Tant qu'il est vide, l'application ne montre pas l'appel.",
  );
  const field = dialog.getByRole("textbox", { name: "Nouveau numéro" });
  await expect(field).toHaveAttribute("type", "tel");
  await expect(field).toHaveAttribute("dir", "ltr");
  await field.fill("71 234");
  await dialog.getByRole("button", { name: "Envoyer la demande" }).click();
  await expect(dialog).toContainText("Numéro invalide.");
  await field.fill("71 234 567");
  await dialog.getByRole("button", { name: "Envoyer la demande" }).click();
  await expect(dialog).toBeHidden();
  await expect(number.locator('[dir="ltr"]').filter({ hasText: "+216 71 234 567" })).toBeVisible();
  expect(fake.calls.find((c) => c.method === "POST")!.body).toEqual({
    setting: "driver_manager_phone",
    value: 21_671_234_567,
  });
  expect(fake.unexpected).toEqual([]);
});

test("R211 DR34: admin asks for a new credit ceiling from the contracts", async ({ page }) => {
  const f = fakes();
  const fake = await signIn(page, f, "admin");
  await page.goto("/fr/contrats?onglet=contrats");
  await page.getByRole("button", { name: "Changer le plafond de Boutique Yasmine" }).click();
  const dialog = page.getByRole("dialog", { name: "Demander un changement" });
  await expect(dialog).toContainText("Boutique Yasmine");
  await dialog.getByRole("textbox", { name: "Nouvelle valeur (TND)" }).fill("3000");
  await dialog.getByRole("button", { name: "Envoyer la demande" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Demande envoyée.")).toBeVisible();
  expect(fake.calls.find((c) => c.method === "POST")!.body).toEqual({
    setting: "credit_limit_millimes",
    value: 3_000_000,
    contract_id: f.merchants.state.contracts[0]!.id,
  });
  expect(f.merchants.state.contracts[0]!.company_id).toBe(YASMINE);
  expect(fake.unexpected).toEqual([]);
});

test("DR34: only management and admin open A33, on both tabs", async ({ browser }) => {
  for (const role of [
    "management",
    "admin",
    "operations",
    "agent",
    "logistics",
    "customer_service",
    "accountant",
    "cashier",
  ]) {
    const allowed = role === "management" || role === "admin";
    const context = await browser.newContext();
    const page = await context.newPage();
    const fake = await signIn(page, fakes(), role);
    for (const tab of ["valeurs", "demandes"]) {
      await page.goto(`/fr/parametres?onglet=${tab}`);
      await expect(page.locator("main h1")).toHaveText(allowed ? "Paramètres" : "Accès refusé");
      if (allowed) await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    }
    if (!allowed)
      expect(
        fake.calls.filter((c) => !["/v1/me", "/v1/alerts"].includes(c.path)),
        role,
      ).toEqual([]);
    expect(fake.unexpected, role).toEqual([]);
    await context.close();
  }
});

for (const [name, path, ready] of [
  ["A33-valeurs", "/parametres", "main li[data-setting]"],
  ["A33-demandes", "/parametres?onglet=demandes&demandes=all", "main tr[data-change]"],
] as const) {
  for (const locale of LOCALES) {
    for (const viewport of VIEWPORTS) {
      test(`DR34 ${name} in ${locale.code} at ${viewport.width}px: lang, dir, no horizontal scroll, axe`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const f = fakes();
        for (const [setting, value, by] of [
          [B2B, 2_000_000, "acc-admin"],
          ["promise_express_hours", 6, "acc-management"],
          ["cash_warn_percent", 70, "acc-admin"],
          ["claim_reopen_days", 45, "acc-admin"],
          ["claim_answer_hours", 24, "acc-admin"],
        ] as const) {
          const made = f.api.askChange({ setting, value }, by);
          if (made !== "abort" && "setting" in made) f.api.state.changes.push(made);
        }
        f.api.approveChange(f.api.state.changes[2]!);
        f.api.state.changes[1]!.outdated = true;
        for (const [at, status] of [
          [3, "refused"],
          [4, "withdrawn"],
        ] as const)
          Object.assign(f.api.state.changes[at]!, {
            status,
            closed_by: "acc-admin",
            closed_by_name: "Nadia B.",
            closed_at: "2026-12-22T10:30:00Z",
          });
        const fake = await signIn(page, f, "management");
        await page.goto(`/${locale.code}${path}`);
        await expect(page.locator(ready).first()).toBeVisible();
        await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
        await checkPage(page, locale);
        const shot =
          (viewport.width === 1440 && locale.code !== "en") ||
          (viewport.width === 360 && locale.code === "fr");
        if (shot && process.env.SHOTS_DIR)
          await page.screenshot({
            path: `${process.env.SHOTS_DIR}/${name}-${locale.code}-${viewport.width}.png`,
            fullPage: true,
          });
        expect(fake.unexpected).toEqual([]);
      });
    }
  }
}

test("CC3: closing the approval dialog gives the focus back to its button", async ({
  page,
  context,
}) => {
  const api = pricingApi();
  api.state.actor = "acc-admin";
  await onToday(page);
  await fakeApi(page, { me: me("admin"), handlers: [api.handler] });
  await page.goto("/fr/parametres");
  await page.locator('[data-setting="mission_offer_seconds"]').getByRole("button").click();
  const ask = page.getByRole("dialog", { name: "Demander un changement" });
  // The field takes seconds, so the value beside it is in seconds too.
  await expect(ask).toContainText("120 s");
  await ask.getByRole("textbox").fill("180");
  await ask.getByRole("button", { name: "Envoyer la demande" }).click();
  await expect(ask).toBeHidden();

  api.state.actor = "acc-management";
  const other = await context.newPage();
  await onToday(other);
  await fakeApi(other, { me: me("management"), handlers: [api.handler] });
  await other.goto("/fr/parametres?onglet=demandes");
  const button = other.getByRole("button", { name: "Valider : Délai de réponse à une mission" });
  await button.click();
  await other.getByRole("dialog").getByRole("button", { name: "Annuler" }).click();
  await expect(button).toBeFocused();
});

test("DR34: asking to switch off a rule that is off already puts the focus on the box", async ({
  page,
}) => {
  const api = pricingApi();
  api.state.actor = "acc-admin";
  await onToday(page);
  await fakeApi(page, { me: me("admin"), handlers: [api.handler] });
  await page.goto("/fr/parametres");
  await page.locator('[data-setting="auto_confirm_max_millimes"]').getByRole("button").click();
  const ask = page.getByRole("dialog", { name: "Demander un changement" });
  const off = ask.getByRole("checkbox", { name: "Désactiver cette règle" });
  await off.check();
  await ask.getByRole("button", { name: "Envoyer la demande" }).click();
  await expect(ask).toContainText("C'est déjà la valeur en vigueur.");
  await expect(off).toBeFocused();
});

test("BO-15 A33: automatic dispatch has its card, reads off, and says what an empty value does", async ({
  page,
}) => {
  const f = fakes();
  await signIn(page, f, "admin");
  await page.goto("/fr/parametres");
  const group = page.getByRole("region", { name: "Dispatch" });
  await expect(group).toContainText("Une valeur vide désactive le dispatch automatique");
  const lead = row(page, "auto_dispatch_lead_minutes");
  await expect(lead).toContainText("Dispatch automatique : début de la recherche avant le créneau");
  await expect(lead).toContainText("Désactivé");
  await expect(group.locator("li[data-setting]")).toHaveCount(5);
  await lead.getByRole("button").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Une valeur vide désactive le dispatch automatique");
  await expect(dialog.getByRole("checkbox", { name: "Désactiver cette règle" })).toBeVisible();
});

const DELIVERY = [
  "delivery_attempts_max",
  "recipient_answer_hours",
  "depot_keeping_hours",
  "code_value_threshold_millimes",
];

for (const locale of LOCALES) {
  test(`ZA3 DR34 A33 in ${locale.code}: the delivery card, its notes and the refused pair`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
      colorScheme: "light",
    });
    const page = await context.newPage();
    const f = fakes();
    const fake = await signIn(page, f, "admin");
    const t = messages[locale.code].backoffice;
    const shot = (name: string) =>
      locale.code !== "en" && process.env.SHOTS_DIR
        ? `${process.env.SHOTS_DIR}/${name}-${locale.code}.png`
        : null;
    await page.goto(`/${locale.code}/parametres`);
    const card = page.getByRole("region", { name: t.settings.groups.delivery, exact: true });
    await expect(card.locator("li")).toHaveCount(4);
    expect(
      await card.locator("li").evaluateAll((rows) => rows.map((r) => r.dataset.setting)),
    ).toEqual(DELIVERY);
    for (const name of DELIVERY)
      await expect(row(page, name)).toContainText(t.audit.settings[name as "depot_keeping_hours"]);
    await expect(card).toContainText(t.settings.deliveryNote);
    // No threshold reads as a rule that is off, never as an amount of 0.
    await expect(row(page, "code_value_threshold_millimes")).toContainText(t.settings.off);
    await expect(row(page, "code_value_threshold_millimes")).not.toContainText("0,000");
    await checkPage(page, locale);
    const cardShot = shot("A33-livraison");
    if (cardShot) await card.screenshot({ path: cardShot });

    await row(page, "recipient_answer_hours").getByRole("button").click();
    const dialog = page.getByRole("dialog", { name: t.settings.request.title });
    await expect(dialog).toContainText(t.settings.deliveryNote);
    await expect(dialog).toContainText(t.settings.answerKeepNote);
    await dialog.getByRole("textbox", { name: t.settings.request.label.hours }).fill("72");
    await dialog.getByRole("button", { name: t.settings.request.submit }).click();
    await expect(dialog).toContainText(t.settings.errors.invalid);
    const dialogShot = shot("A33-livraison-demande");
    if (dialogShot) await page.screenshot({ path: dialogShot });
    expect(fake.unexpected).toEqual([]);
    await context.close();
  });
}

const FORBIDDEN = {
  fr: "Armes et munitions.\nProduits inflammables, explosifs ou toxiques.\nAnimaux vivants, argent liquide.",
  ar: "الأسلحة والذخيرة.\nالمواد القابلة للاشتعال أو المتفجرة أو السامة.\nالحيوانات الحية والأموال النقدية.",
  en: "Weapons and ammunition.\nFlammable, explosive or toxic products.\nLive animals, cash.",
};

test("FE-02 FE-03 DR34: admin asks a cut-off time, a weight in kg and the forbidden list, management approves", async ({
  page,
  browser,
}) => {
  const f = fakes();
  const admin = await signIn(page, f, "admin");
  await page.goto("/fr/parametres");
  const cutoffs = page.getByRole("region", { name: "Heures limites des offres" });
  const parcels = page.getByRole("region", { name: "Limites des colis et objets interdits" });
  await expect(cutoffs.locator("li")).toHaveCount(3);
  await expect(parcels.locator("li")).toHaveCount(9);
  await expect(row(page, "cutoff_express_time")).toContainText("À fixer");
  await expect(row(page, "parcel_small_max_weight_g")).toContainText("Aucune limite");
  await expect(row(page, "forbidden_objects")).toContainText("À fixer");

  const dialog = page.getByRole("dialog", { name: "Demander un changement" });
  const send = dialog.getByRole("button", { name: "Envoyer la demande" });
  const ask = (name: string) => row(page, name).getByRole("button").click();

  await ask("cutoff_express_time");
  const time = dialog.getByRole("textbox", { name: "Nouvelle heure limite (HH:MM)" });
  await expect(dialog.getByRole("checkbox", { name: "Aucune heure limite" })).toBeVisible();
  await expect(dialog).not.toContainText("1439");
  await time.fill("25:00");
  await send.click();
  await expect(dialog).toContainText("Saisissez une heure valide, par exemple 17:30.");
  await time.fill("17:30");
  await send.click();
  await expect(dialog).toBeHidden();
  await expect(row(page, "cutoff_express_time")).toContainText("Demande en attente : 17:30");

  await ask("parcel_small_max_weight_g");
  await expect(dialog).toContainText("Entre 0,1 et 999,9.");
  await expect(dialog.getByRole("checkbox", { name: "Aucune limite" })).toBeVisible();
  await dialog.getByRole("textbox", { name: "Nouveau poids maximal (kg)" }).fill("2,5");
  await send.click();
  await expect(dialog).toBeHidden();
  await expect(row(page, "parcel_small_max_weight_g")).toContainText("2,5 kg");

  await ask("forbidden_objects");
  const area = (lang: string) => dialog.getByRole("textbox", { name: `Liste en ${lang}` });
  await area("français").fill(FORBIDDEN.fr);
  await send.click();
  await expect(dialog).toContainText("Saisissez la liste dans les trois langues.");
  await expect(area("arabe")).toBeFocused();
  const none = dialog.getByRole("checkbox", { name: "Aucune liste" });
  await none.check();
  await expect(dialog).not.toContainText("Saisissez la liste dans les trois langues.");
  await none.uncheck();
  await expect(area("arabe")).toHaveAttribute("dir", "rtl");
  await area("arabe").fill(FORBIDDEN.ar);
  await area("anglais").fill("x".repeat(1001));
  await send.click();
  await expect(dialog).toContainText("Ce texte dépasse 1000 caractères.");
  await area("anglais").fill(FORBIDDEN.en);
  await send.click();
  await expect(dialog).toBeHidden();
  expect(admin.calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([
    { setting: "cutoff_express_time", value: 1050 },
    { setting: "parcel_small_max_weight_g", value: 2500 },
    { setting: "forbidden_objects", value: null, texts: FORBIDDEN },
  ]);
  expect(admin.unexpected).toEqual([]);

  const context = await browser.newContext();
  const boss = await context.newPage();
  const fake = await signIn(boss, f, "management");
  await boss.goto("/fr/parametres?onglet=demandes");
  await boss.getByRole("button", { name: "Valider : Objets interdits" }).click();
  const confirm = boss.getByRole("dialog", { name: "Valider le changement" });
  for (const lang of ["fr", "ar", "en"] as const) {
    const text = confirm.locator(`[data-lang="${lang}"] [lang="${lang}"]`);
    await expect(text).toHaveText(FORBIDDEN[lang], { useInnerText: true });
    await expect(text).toHaveAttribute("dir", lang === "ar" ? "rtl" : "ltr");
  }
  await confirm.getByRole("button", { name: "Valider le changement" }).click();
  await expect(confirm).toBeHidden();
  await boss.getByRole("tab", { name: "Valeurs en vigueur" }).click();
  await expect(row(boss, "forbidden_objects")).toContainText("Armes et munitions.");
  await expect(row(boss, "forbidden_objects")).not.toContainText("Weapons");

  // The next correction starts from the text in force.
  await page.reload();
  await ask("forbidden_objects");
  await expect(area("français")).toHaveValue(FORBIDDEN.fr);
  await send.click();
  await expect(dialog).toContainText("C'est déjà la valeur en vigueur.");
  expect(fake.unexpected).toEqual([]);
  await context.close();
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`FE-03 A33 text dialogs in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const f = fakes();
      const long = { ...FORBIDDEN, fr: `${FORBIDDEN.fr} ${"a".repeat(200)}` };
      const made = f.api.askChange(
        { setting: "forbidden_objects", value: null, texts: long },
        "acc-admin",
      );
      if (made !== "abort" && "setting" in made) f.api.state.changes.push(made);
      await signIn(page, f, "admin");
      await page.goto(`/${locale.code}/parametres`);
      await row(page, "forbidden_objects").getByRole("button").click();
      await expect(page.getByRole("dialog").getByRole("textbox")).toHaveCount(3);
      // The waiting request is read in the three languages here too.
      await expect(page.getByRole("dialog").locator("[data-lang]")).toHaveCount(3);
      await checkPage(page, locale);

      const boss = await page.context().newPage();
      await boss.setViewportSize(viewport);
      await signIn(boss, f, "management");
      await boss.goto(`/${locale.code}/parametres?onglet=demandes`);
      await checkPage(boss, locale);
      await changes(boss)
        .getByRole("button", {
          name: messages[locale.code].backoffice.settings.requests.approve,
          exact: false,
        })
        .first()
        .click();
      await expect(boss.getByRole("dialog").locator("[data-lang]")).toHaveCount(3);
      await checkPage(boss, locale);
    });
  }
}

// ---- ZA4: prices and claims, refuse and withdraw --------------------------------------------------------------------------------

const PRICE = [
  "quote_validity_minutes",
  "weight_tolerance_flat_g",
  "weight_tolerance_flat_up_to_g",
  "weight_tolerance_percent",
];
const CLAIMS = [
  "claim_report_delay_hours",
  "claim_flat_cap_millimes",
  "claim_reopen_days",
  "claim_answer_hours",
  "claims_per_hour",
];
const shotPath = (name: string) =>
  process.env.SHOTS_DIR ? `${process.env.SHOTS_DIR}/${name}.png` : null;

/** A context for the screenshots: two locales, both widths, sharp. */
async function sharp(browser: Browser, width: number) {
  const context = await browser.newContext({
    viewport: { width, height: width < 600 ? 800 : 900 },
    deviceScaleFactor: 2,
    colorScheme: "light",
  });
  return { context, page: await context.newPage() };
}

function askFor(f: ReturnType<typeof fakes>, setting: string, value: number, by: string) {
  const made = f.api.askChange({ setting: setting as "claim_reopen_days", value }, by);
  if (made === "abort" || !("setting" in made)) throw new Error("refused");
  f.api.state.changes.push(made);
  return made;
}

for (const locale of LOCALES) {
  for (const { width } of VIEWPORTS) {
    test(`ZA4 R205 R208 R801 R802 R804 A33 in ${locale.code} at ${width}px: the price and claim cards`, async ({
      browser,
    }) => {
      const { context, page } = await sharp(browser, width);
      const f = fakes();
      const fake = await signIn(page, f, "admin");
      const t = messages[locale.code].backoffice;
      await page.goto(`/${locale.code}/parametres`);
      for (const [group, names, note] of [
        ["price", PRICE, t.settings.priceNote],
        ["claims", CLAIMS, t.settings.claimsNote],
      ] as const) {
        const card = page.getByRole("region", { name: t.settings.groups[group], exact: true });
        await expect(card.locator("li")).toHaveCount(names.length);
        expect(
          await card.locator("li").evaluateAll((rows) => rows.map((r) => r.dataset.setting)),
        ).toEqual(names);
        for (const name of names)
          await expect(row(page, name)).toContainText(
            t.audit.settings[name as "claim_reopen_days"].replace(/ \([^)]*\)$/, ""),
          );
        await expect(card).toContainText(note);
        const path = locale.code !== "en" && shotPath(`A33-${group}-${locale.code}-${width}`);
        if (path) await card.screenshot({ path });
      }
      if (locale.code === "fr") {
        await expect(row(page, "quote_validity_minutes")).toContainText("15 min");
        await expect(row(page, "weight_tolerance_flat_g")).toContainText("0,5 kg");
        await expect(row(page, "weight_tolerance_flat_up_to_g")).toContainText("5 kg");
        await expect(row(page, "weight_tolerance_percent")).toContainText("10 %");
        await expect(row(page, "claim_report_delay_hours")).toContainText("48 h");
        await expect(row(page, "claim_flat_cap_millimes")).toContainText("100,000 TND");
        await expect(row(page, "claim_reopen_days")).toContainText("30 jours");
        await expect(row(page, "claim_answer_hours")).toContainText("48 h");
      }
      await checkPage(page, locale);
      // A tolerance is typed in kg, under its own name, and says who keeps the old value.
      await row(page, "weight_tolerance_flat_g").getByRole("button").click();
      const dialog = page.getByRole("dialog", { name: t.settings.request.title });
      await expect(dialog).toContainText(t.settings.keptNote);
      await dialog.getByRole("textbox", { name: t.settings.request.label.gramsGap }).fill("1");
      await dialog.getByRole("button", { name: t.settings.request.submit }).click();
      await expect(dialog).toBeHidden();
      expect(fake.calls.find((c) => c.method === "POST")!.body).toEqual({
        setting: "weight_tolerance_flat_g",
        value: 1000,
      });
      expect(fake.unexpected).toEqual([]);
      await context.close();
    });
  }
}

for (const locale of LOCALES) {
  for (const { width } of VIEWPORTS) {
    test(`ZA4 CC3 R805 DR34 (${locale.code}, ${width}px): management refuses, the asker withdraws, another admin has no button`, async ({
      browser,
    }) => {
      const t = messages[locale.code].backoffice;
      const r = t.settings.requests;
      const nameOf = (setting: "claim_reopen_days" | "claim_answer_hours") =>
        t.audit.settings[setting].replace(/ \([^)]*\)$/, "");
      const f = fakes();
      // One waiting request, and one outdated one, which can be closed too.
      askFor(f, "claim_reopen_days", 45, "acc-admin");
      askFor(f, "claim_answer_hours", 24, "acc-admin").outdated = true;
      const shot = (name: string) =>
        locale.code !== "en" ? shotPath(`${name}-${locale.code}-${width}`) : null;
      const line = (page: Page, id: string) => page.locator(`main tr[data-change="${id}"]`);
      const button = (page: Page, text: string, setting: "claim_reopen_days") =>
        page.getByRole("button", { name: text.replace("{name}", nameOf(setting)), exact: true });

      // Another admin reads and has nothing to press.
      const other = await sharp(browser, width);
      await onToday(other.page);
      await fakeApi(other.page, {
        me: me("admin", { account_id: "acc-admin-2" }),
        handlers: [f.api.handler, f.merchants.handler],
      });
      await other.page.goto(`/${locale.code}/parametres?onglet=demandes`);
      await expect(changes(other.page)).toHaveCount(2);
      await expect(other.page.locator("main tr[data-change] button")).toHaveCount(0);
      await other.context.close();

      const boss = await sharp(browser, width);
      const bossApi = await signIn(boss.page, f, "management");
      await boss.page.goto(`/${locale.code}/parametres?onglet=demandes`);
      await expect(changes(boss.page)).toHaveCount(2);
      await expect(button(boss.page, r.approveOf, "claim_reopen_days")).toBeVisible();
      await expect(changes(boss.page).getByRole("button", { name: r.withdraw })).toHaveCount(0);
      await checkPage(boss.page, locale);
      let path = shot("A33-demandes-direction");
      if (path) await boss.page.screenshot({ path, fullPage: true });
      await button(boss.page, r.refuseOf, "claim_reopen_days").click();
      let dialog = boss.page.getByRole("dialog", { name: r.refuseTitle });
      await expect(dialog).toContainText(r.keeps);
      await expect(dialog).not.toContainText(r.now);
      path = shot("A33-refuser");
      if (path) await boss.page.screenshot({ path });
      await dialog.getByRole("button", { name: r.refuseConfirm }).click();
      await expect(dialog).toBeHidden();
      await expect(boss.page.getByText(r.refused)).toBeVisible();
      await expect(changes(boss.page)).toHaveCount(1);
      const refusal = bossApi.calls.find((c) => c.method === "POST")!;
      expect(refusal.path).toBe("/v1/setting-changes/ch-1/refuse");
      expect(refusal.headers["idempotency-key"]).toBeTruthy();
      await boss.context.close();

      const admin = await sharp(browser, width);
      const adminApi = await signIn(admin.page, f, "admin");
      await admin.page.goto(`/${locale.code}/parametres?onglet=demandes`);
      await expect(changes(admin.page).getByRole("button", { name: r.refuse })).toHaveCount(0);
      await expect(line(admin.page, "ch-2")).toContainText(r.states.outdated);
      path = shot("A33-demandes-admin");
      if (path) await admin.page.screenshot({ path, fullPage: true });
      await line(admin.page, "ch-2").getByRole("button").click();
      dialog = admin.page.getByRole("dialog", { name: r.withdrawTitle });
      await expect(dialog).toContainText(r.keeps);
      path = shot("A33-retirer");
      if (path) await admin.page.screenshot({ path });
      await expect(dialog.getByRole("button", { name: r.withdrawConfirm })).toHaveClass(
        /border-danger/,
      );
      await dialog.getByRole("button", { name: r.withdrawConfirm }).click();
      await expect(admin.page.getByText(r.withdrawn)).toBeVisible();
      await expect(admin.page.getByText(r.empty)).toBeVisible();

      await admin.page.getByRole("button", { name: r.views.closed }).click();
      await expect(changes(admin.page)).toHaveCount(2);
      await expect(line(admin.page, "ch-1")).toContainText(r.states.refused);
      await expect(line(admin.page, "ch-1")).toContainText("Leila M.");
      await expect(line(admin.page, "ch-2")).toContainText(r.states.withdrawn);
      await expect(line(admin.page, "ch-2")).toContainText("Nadia B.");
      await expect(admin.page.locator("main tr[data-change] button")).toHaveCount(0);
      await checkPage(admin.page, locale);
      path = shot("A33-demandes-closes");
      if (path) await admin.page.screenshot({ path, fullPage: true });
      // Neither value moved.
      expect(f.api.state.settings.find((s) => s.setting === "claim_reopen_days")!.value).toBe(30);
      expect(adminApi.unexpected).toEqual([]);
      await admin.context.close();
    });
  }
}

test("ZA4 CC3: a request decided meanwhile is said, and the list is read again", async ({
  page,
}) => {
  const f = fakes();
  const change = askFor(f, "claim_reopen_days", 45, "acc-admin");
  const fake = await signIn(page, f, "management");
  await page.goto("/fr/parametres?onglet=demandes");
  await page.getByRole("button", { name: /^Refuser :/ }).click();
  change.status = "withdrawn";
  await expect(
    page.getByRole("dialog").getByRole("button", { name: "Refuser la demande" }),
  ).toHaveClass(/border-danger/);
  await page.getByRole("dialog").getByRole("button", { name: "Refuser la demande" }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(page.getByText("Cette demande n'est plus en attente.")).toBeVisible();
  await expect(page.getByText("Aucune demande.")).toBeVisible();
  expect(fake.unexpected).toEqual([]);
});

// ---- FE-12: the head office, an address and a point --------------------------------------------------------------------------------

const OFFICE = {
  fr: "12 rue de l'Essai, 1000 Tunis",
  ar: "12 نهج التجربة، 1000 تونس",
  en: "12 Test Street, 1000 Tunis",
};

async function askOffice(page: Page) {
  await page.goto("/fr/parametres");
  await row(page, "head_office").getByRole("button").click();
  const dialog = page.getByRole("dialog", { name: "Demander un changement" });
  return {
    dialog,
    field: (name: string) => dialog.getByRole("textbox", { name, exact: false }),
    send: dialog.getByRole("button", { name: "Envoyer la demande" }),
  };
}

test("FE-12: admin asks for the address by typing; a missing language is refused; the requests tab shows it", async ({
  page,
}) => {
  const f = fakes();
  const admin = await signIn(page, f, "admin");
  const { dialog, field, send } = await askOffice(page);
  await expect(dialog).toContainText("À fixer");
  await field("Adresse en français").fill(OFFICE.fr);
  await field("Adresse en anglais").fill(OFFICE.en);
  await send.click();
  await expect(dialog).toContainText("Saisissez l'adresse dans les trois langues.");
  await expect(field("Adresse en arabe")).toBeFocused();
  await expect(field("Adresse en arabe")).toHaveAttribute("dir", "rtl");
  await field("Adresse en arabe").fill(OFFICE.ar);
  await send.click();
  await expect(dialog).toContainText("Indiquez la latitude et la longitude.");
  await expect(field("Latitude")).toBeFocused();
  await field("Latitude").fill("36,80650");
  await field("Longitude").fill("200");
  await send.click();
  await expect(dialog).toContainText("Saisissez des degrés");
  await expect(field("Longitude")).toBeFocused();
  await field("Longitude").fill("10,18150");
  await send.click();
  await expect(dialog).toBeHidden();
  expect(admin.calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([
    { setting: "head_office", value: null, texts: OFFICE, point: { lat: 36.8065, lng: 10.1815 } },
  ]);
  await expect(row(page, "head_office")).toContainText("Demande en attente");
  await page.getByRole("tab", { name: "Demandes" }).click();
  await expect(changes(page)).toContainText(OFFICE.fr);
  await expect(changes(page).getByTestId("setting-point")).toHaveText("36.8065, 10.1815");
  expect(admin.unexpected).toEqual([]);
});

test("FE-12: a pair pasted into the latitude fills both fields, and needs no map", async ({
  page,
}) => {
  const f = fakes();
  const admin = await signIn(page, f, "admin");
  await routeTiles(page, false);
  const { dialog, field, send } = await askOffice(page);
  for (const [lang, text] of [
    ["français", OFFICE.fr],
    ["arabe", OFFICE.ar],
    ["anglais", OFFICE.en],
  ] as const)
    await field(`Adresse en ${lang}`).fill(text);
  await field("Latitude").evaluate((input) => {
    const data = new DataTransfer();
    data.setData("text/plain", "36.80650, 10.18150");
    input.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
  });
  await expect(field("Latitude")).toHaveValue("36.80650");
  await expect(field("Longitude")).toHaveValue("10.18150");
  await expect(dialog.getByTestId("street-map")).toHaveCount(0);
  await send.click();
  await expect(dialog).toBeHidden();
  expect(admin.calls.find((c) => c.method === "POST")!.body).toMatchObject({
    point: { lat: 36.8065, lng: 10.1815 },
  });
  expect(admin.unexpected).toEqual([]);
});

test("FE-12: a pin placed on the map fills the two fields", async ({ page }) => {
  const f = fakes();
  await signIn(page, f, "admin");
  await routeTiles(page);
  const { dialog, field } = await askOffice(page);
  const map = dialog.getByTestId("street-map");
  await expect(map).toHaveAttribute("data-ready", "");
  await map.locator("canvas").click({ position: { x: 100, y: 80 } });
  await expect(field("Latitude")).toHaveValue(/^3\d\.\d{6}$/);
  await expect(field("Longitude")).toHaveValue(/^\d+\.\d{6}$/);
  await expect(dialog.getByTestId("map-pin")).toBeVisible();
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`FE-12 A33 the address dialog in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const f = fakes();
      await signIn(page, f, "admin");
      await routeTiles(page);
      await page.goto(`/${locale.code}/parametres`);
      await row(page, "head_office").getByRole("button").click();
      await expect(page.getByRole("dialog").getByTestId("street-map")).toHaveAttribute(
        "data-ready",
        "",
      );
      await checkPage(page, locale);
    });
  }
}

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 360, height: 800 } });

  test("ADM8 A33 each line's Modifier link is a 44 px target that says which value", async ({
    page,
  }) => {
    await signIn(page, fakes(), "admin");
    await page.goto("/fr/parametres");
    const link = page.getByRole("button", { name: "Modifier : Plafond de caisse commerçants" });
    await expect(link).toHaveText("Modifier");
    const box = (await link.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
  });
});

test("ADM8 A33 after a request is sent, the focus is back on the line's Modifier", async ({
  page,
}) => {
  await signIn(page, fakes(), "admin");
  await page.goto("/fr/parametres");
  const link = page.getByRole("button", { name: "Modifier : Plafond de caisse commerçants" });
  await link.click();
  const dialog = page.getByRole("dialog", { name: "Demander un changement" });
  await dialog.getByRole("textbox", { name: "Nouvelle valeur (TND)" }).fill("2 000");
  await dialog.getByRole("button", { name: "Envoyer la demande" }).click();
  await expect(row(page, B2B)).toContainText("Demande en attente");
  await expect(link).toBeFocused();
});

// The values read after the request no longer hold the line (or its whole card): the focus goes up to what is left.
for (const [gone, what, lost] of [
  ["line", "its card's title", (name: string) => name === B2B],
  ["card", "the page's title", (name: string) => name.startsWith("cash_")],
] as const) {
  test(`ADM8 A33 when the ${gone} is gone after a request, the focus is on ${what}`, async ({
    page,
  }) => {
    const f = fakes();
    await signIn(page, f, "admin");
    let asked = false;
    await page.route("**/v1/setting*", (route) => {
      if (route.request().method() === "POST") asked = true;
      else if (asked && new URL(route.request().url()).pathname === "/v1/settings")
        return route.fulfill({
          json: { items: f.api.state.settings.filter((s) => !lost(s.setting)) },
        });
      return route.fallback();
    });
    await page.goto("/fr/parametres");
    const cash = page.locator('main [data-group="cash"] h2');
    const title = await cash.textContent();
    await page.getByRole("button", { name: "Modifier : Plafond de caisse commerçants" }).click();
    const dialog = page.getByRole("dialog", { name: "Demander un changement" });
    await dialog.getByRole("textbox", { name: "Nouvelle valeur (TND)" }).fill("2 000");
    await dialog.getByRole("button", { name: "Envoyer la demande" }).click();
    await expect(row(page, B2B)).toHaveCount(0);
    if (gone === "line") await expect(cash).toHaveText(title!);
    await expect(gone === "line" ? cash : page.locator("main h1")).toBeFocused();
  });
}
