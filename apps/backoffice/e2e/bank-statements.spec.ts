import { mkdirSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { messages } from "@fastgo/i18n";
import { LOCALES, VIEWPORTS, axe, fakeApi, me } from "./helpers";
import { PAYMENTS, bankApi, line, statement } from "./bank-statements-fixtures";

// FIN-11 (YB2): the bank statements of the accountant, against a stateful fake /v1. No test depends on the day or the hour it runs.

const HOME = "/fr/reglements/releves";
const IMPORT = "/fr/reglements/releves/import";

async function signIn(
  page: Page,
  api: ReturnType<typeof bankApi> = bankApi(),
  role: Parameters<typeof me>[0] = "accountant",
) {
  const fake = await fakeApi(page, { me: me(role), handlers: [api.handler] });
  return { api, fake };
}
type Fake = Awaited<ReturnType<typeof signIn>>["fake"];
const posts = (fake: Fake) => fake.calls.filter((c) => c.method === "POST");
const keys = (fake: Fake) => posts(fake).map((c) => c.headers["idempotency-key"]);
const lineRow = (page: Page, text: string) => page.locator("main tr[data-line]", { hasText: text });
const chip = (page: Page, state: string) => page.locator(`main button[data-state="${state}"]`);
const file = (name: string, text: string, encoding: BufferEncoding = "utf8") => ({
  name,
  mimeType: "text/csv",
  buffer: Buffer.from(text, encoding),
});
const choose = (page: Page, value: ReturnType<typeof file>) =>
  page.locator('main input[type="file"]').setInputFiles(value);
const select = (page: Page, name: string) => page.getByRole("combobox", { name, exact: true });
const importButton = (page: Page) =>
  page.getByRole("button", { name: /^Importer (\d+|une) lignes?$/ });
const compared = (page: Page) => page.getByRole("checkbox", { name: /^J’ai comparé/ });
const picture = (page: Page) => page.locator("main [data-preview]");

const SIGNED = [
  "Date opération;Date valeur;Libellé;Référence;Montant",
  "01/12/2026;02/12/2026;VIREMENT TEST ALPHA;VIR-10001;1 638,000",
  "03/12/2026;03/12/2026;FRAIS DE TENUE;;-12,500",
  "31/02/2026;03/12/2026;DATE FAUSSE;;1,000",
  "",
].join("\r\n");
const SPLIT = [
  "Banque d'essai",
  "Relevé de décembre",
  "",
  "Date\tDescription\tDébit\tCrédit",
  "2026-12-01\tVIREMENT TEST BETA\t\t400.000",
  "2026-12-02\tAGIOS DU MOIS\t3.250\t",
].join("\n");
const DIRECTION = [
  "Date,Libellé,Montant,Sens",
  "05.12.2026,VIREMENT TEST GAMMA,320.000,C",
  "06.12.2026,COMMISSION,4.000,D",
].join("\n");

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`FIN-11 bank statements in ${locale.code} at ${viewport.width}px: no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const { fake } = await signIn(page);
      const t = messages[locale.code].backoffice.bankStatements;
      await page.goto(`/${locale.code}/reglements/releves`);
      await expect(lineRow(page, "INTERETS")).toBeVisible();
      await expect(page.locator("main tr[data-statement]")).toHaveCount(1);
      await check(page, locale.dir);
      for (const state of ["matched", "setAside", "outgoing"]) {
        await chip(page, state).click();
        await expect(page.locator("main tr[data-line]")).toHaveCount(1);
        await check(page, locale.dir);
      }
      await chip(page, "toMatch").click();
      await lineRow(page, "MAISON RIM").getByRole("button").first().click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("checkbox")).toHaveCount(4);
      await dialog.getByRole("checkbox").nth(1).check();
      await axeClean(page);
      await dialog.getByRole("button", { name: t.match.cancel }).click();

      await page.goto(`/${locale.code}/reglements/releves/import`);
      await check(page, locale.dir);
      await choose(page, file("releve.csv", SIGNED));
      await expect(picture(page)).toBeVisible();
      await check(page, locale.dir);
      expect(fake.unexpected).toEqual([]);
    });
  }
}

async function axeClean(page: Page) {
  expect(await axe(page)).toEqual([]);
}
async function check(page: Page, dir: string) {
  await expect(page.locator("html")).toHaveAttribute("dir", dir);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await axeClean(page);
}

test("FIN-11 the button of A21 opens the statements; the menu keeps Règlements; other roles get no access", async ({
  page,
}) => {
  const { fake } = await signIn(page);
  fake.handlers.push((call) =>
    call.path === "/v1/payments"
      ? { status: 200, body: { items: [], next_cursor: null } }
      : undefined,
  );
  await page.goto("/fr/reglements");
  await page.getByRole("link", { name: "Relevés bancaires" }).click();
  await expect(page).toHaveURL(/\/fr\/reglements\/releves$/);
  await expect(page.locator("nav a[aria-current='page']")).toHaveText("Règlements");
  await expect(page.locator("main h1")).toHaveText("Relevés bancaires");

  fake.me = me("operations");
  for (const path of [HOME, IMPORT]) {
    await page.goto(path);
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
  }
  expect(fake.unexpected).toEqual([]);
});

test("FIN-11 what was compared is asked again when midnight changes what is read", async ({
  page,
}) => {
  const { fake } = await signIn(page, bankApi({ lines: [], statements: [] }));
  await page.goto(`${HOME}/import`);
  // 23:55 in Tunis on 10 December: the last line is still in the future.
  await page.clock.setFixedTime("2026-12-10T22:55:00Z");
  const text = "Date;Libellé;Montant\n09/12/2026;A;1,000\n11/12/2026;DEMAIN;500,000";
  await choose(page, file("releve-minuit.csv", text));
  await page.getByRole("textbox", { name: "Compte bancaire" }).fill("Compte courant");
  await expect(importButton(page)).toHaveText("Importer 1 ligne");
  await compared(page).check();
  // Nothing on the page changes at midnight by itself: the button finds it.
  await page.clock.setFixedTime("2026-12-10T23:05:00Z");
  await importButton(page).click();
  await expect(importButton(page)).toHaveText("Importer 2 lignes");
  await expect(compared(page)).not.toBeChecked();
  await expect(compared(page)).toBeFocused();
  expect(posts(fake)).toHaveLength(0);
  await compared(page).check();
  await importButton(page).click();
  await expect(page.getByRole("heading", { name: "Relevé importé" })).toBeFocused();
  expect(posts(fake)).toHaveLength(1);
});

test("FIN-11 one tick is enough after midnight, also when the page already asked for it", async ({
  page,
}) => {
  const { fake } = await signIn(page, bankApi({ lines: [], statements: [] }));
  await page.goto(`${HOME}/import`);
  await page.clock.setFixedTime("2026-12-10T22:55:00Z");
  const text = "Date;Libellé;Montant\n09/12/2026;A;1,000\n11/12/2026;DEMAIN;500,000";
  await choose(page, file("releve-minuit.csv", text));
  await page.getByRole("textbox", { name: "Compte bancaire" }).fill("Compte courant");
  // Asked before midnight, then again after it: the page must read the file of the new day both times.
  await importButton(page).click();
  await expect(compared(page)).toBeFocused();
  await page.clock.setFixedTime("2026-12-10T23:05:00Z");
  await importButton(page).click();
  await expect(importButton(page)).toHaveText("Importer 2 lignes");
  await compared(page).check();
  await importButton(page).click();
  await expect(page.getByRole("heading", { name: "Relevé importé" })).toBeFocused();
  expect(posts(fake)).toHaveLength(1);
});

test("FIN-11 a tick given after midnight, before the file is read again, stays empty and says why", async ({
  page,
}) => {
  await signIn(page, bankApi({ lines: [], statements: [] }));
  await page.goto(`${HOME}/import`);
  await page.clock.setFixedTime("2026-12-10T22:55:00Z");
  const text = "Date;Libellé;Montant\n09/12/2026;A;1,000\n11/12/2026;DEMAIN;500,000";
  await choose(page, file("releve-minuit.csv", text));
  await expect(importButton(page)).toHaveText("Importer 1 ligne");
  await page.clock.setFixedTime("2026-12-10T23:05:00Z");
  await compared(page).click();
  await expect(importButton(page)).toHaveText("Importer 2 lignes");
  await expect(compared(page)).not.toBeChecked();
  await expect(compared(page)).toHaveAttribute("aria-invalid", "true");
});

test("FIN-11 import a signed comma file; the same file is refused and nothing chosen is lost", async ({
  page,
}) => {
  const api = bankApi({ lines: [], statements: [] });
  const { fake } = await signIn(page, api);
  await page.goto(HOME);
  await expect(page.getByText("Aucun relevé importé.")).toBeVisible();
  await page.getByRole("link", { name: "Importer un relevé" }).click();
  // Read as windows-1252, the export of an older tool.
  await choose(page, file("releve-a.csv", SIGNED, "latin1"));
  await expect(select(page, "Colonne du libellé")).toHaveValue("2");
  await expect(select(page, "Colonne de la référence")).toHaveValue("3");
  await expect(page.locator('main tr[data-row="1"]')).toContainText("Titres");
  await expect(picture(page)).toContainText("1 638,000");
  await expect(picture(page)).toContainText("12,500");
  await expect(page.locator("main [data-skipped]")).toContainText("Ligne 4 : date illisible");
  // Without an account nothing is sent.
  await importButton(page).click();
  const account = page.getByRole("textbox", { name: "Compte bancaire" });
  await expect(account).toBeFocused();
  expect(posts(fake)).toHaveLength(0);
  await account.fill("Compte courant");
  await expect(importButton(page)).toHaveText("Importer 2 lignes");
  // Nor before the person says what was read is right; another choice of columns asks again.
  await importButton(page).click();
  await expect(compared(page)).toBeFocused();
  await expect(page.getByText("Comparez d’abord les totaux")).toBeVisible();
  await compared(page).check();
  await select(page, "Colonne de la référence").selectOption({ label: "Aucune" });
  await expect(compared(page)).not.toBeChecked();
  await select(page, "Colonne de la référence").selectOption("3");
  await compared(page).check();
  expect(posts(fake)).toHaveLength(0);
  await importButton(page).click();
  await expect(page.getByRole("heading", { name: "Relevé importé" })).toBeFocused();
  await expect(page.locator('main [data-figure="added"] dd')).toHaveText("2");
  await expect(page.locator('main [data-figure="skipped"] dd')).toHaveText("1");
  expect(posts(fake)[0]!.body).toMatchObject({
    account: "Compte courant",
    file_name: "releve-a.csv",
    columns: { delimiter: ";", first_row: 2, amount: { kind: "signed", column: 4 } },
  });

  await page.getByRole("button", { name: "Importer un autre fichier" }).click();
  await choose(page, file("releve-a.csv", SIGNED, "latin1"));
  // The account is now a known one, and its columns are taken again.
  await select(page, "Compte bancaire").selectOption("Compte courant");
  await expect(page.getByText("Colonnes reprises du dernier relevé")).toBeVisible();
  await select(page, "Colonne de la référence").selectOption({ label: "Aucune" });
  await expect(compared(page)).not.toBeChecked();
  await compared(page).check();
  await importButton(page).click();
  await expect(page.locator("main").getByRole("alert")).toContainText("déjà été importé");
  await expect(page.locator("main")).toContainText("releve-a.csv");
  await expect(select(page, "Colonne de la référence")).toHaveValue("");
  await expect(select(page, "Compte bancaire")).toHaveValue("Compte courant");
  expect(api.state.writes).toBe(1);
  expect(fake.unexpected).toEqual([]);
});

test("FIN-11 a debit and credit file under a title block; a look-alike import can be removed", async ({
  page,
}) => {
  const api = bankApi({ lines: [], statements: [] });
  api.state.lookAlike = 1;
  const { fake } = await signIn(page, api);
  await page.goto(IMPORT);
  await choose(page, file("releve-b.txt", SPLIT));
  await expect(select(page, "Montants")).toHaveValue("split");
  await expect(page.getByRole("spinbutton", { name: "Première ligne de données" })).toHaveValue(
    "5",
  );
  await expect(select(page, "Ordre de la date")).toHaveValue("ymd");
  await expect(picture(page)).toContainText("400,000");
  await expect(picture(page)).toContainText("-3,250");
  await page.getByRole("textbox", { name: "Compte bancaire" }).fill("Compte B");
  await compared(page).check();
  await importButton(page).click();
  await expect(page.locator("main")).toContainText("ressemble à une ligne déjà importée");
  await page.getByRole("button", { name: "Retirer cet import" }).click();
  const dialog = page.getByRole("dialog", { name: "Retirer ce relevé ?" });
  await expect(dialog.getByRole("button", { name: "Retirer le relevé" })).toHaveClass(
    /border-danger/,
  );
  await dialog.getByRole("button", { name: "Retirer le relevé" }).click();
  await expect(page.getByText("Le relevé est retiré.")).toBeVisible();
  await expect(page.locator("main")).toContainText("releve-b.txt");
  await expect(select(page, "Montants")).toHaveValue("split");
  await expect(importButton(page)).toBeEnabled();
  expect(api.state.lines).toHaveLength(0);
  expect(fake.unexpected).toEqual([]);
});

test("FIN-11 the lines of an earlier file are listed after the import: 20, then the rest", async ({
  page,
}) => {
  const api = bankApi({ lines: [], statements: [] });
  // Rows 2 to 26 of the file: all but the last of its 26 lines.
  api.state.knownRows = Array.from({ length: 25 }, (_, i) => i + 2);
  await signIn(page, api);
  await page.goto(IMPORT);
  const rows = Array.from({ length: 26 }, (_, i) => `01/12/2026;VIR CONNU ${i + 1};;${i + 1},000`);
  await choose(page, file("releve-d.csv", ["Date;Libellé;Référence;Montant", ...rows].join("\n")));
  await page.getByRole("textbox", { name: "Compte bancaire" }).fill("Compte D");
  await compared(page).check();
  await importButton(page).click();
  const known = page.locator("main [data-known]");
  await expect(known).toContainText("n’ont pas été ajoutées");
  await expect(known.locator("li:visible")).toHaveCount(20);
  await expect(known.locator("li").first()).toContainText("VIR CONNU 1");
  await expect(known.locator("li").first()).toContainText("1,000");
  await known.getByText("Et 5 autres lignes").click();
  await expect(known.locator("li:visible")).toHaveCount(25);
  await expect(known).not.toContainText("VIR CONNU 26");
  await axeClean(page);
});

test("FIN-11 the preview warns of an uncertain guess, rows left above, a doubtful date and extra cells", async ({
  page,
}) => {
  await signIn(page, bankApi({ lines: [], statements: [] }));
  await page.goto(IMPORT);
  const warning = (text: string) => page.locator("main section").nth(2).getByText(text);
  await choose(page, file("releve-e.csv", "01/12/2026;VIR UN;1,000\n02/12/2026;VIR DEUX;2,000"));
  await expect(warning("La colonne du montant n’est pas sûre")).toBeVisible();
  await expect(warning("au-dessus de la première ligne")).toHaveCount(0);
  await page.getByRole("spinbutton", { name: "Première ligne de données" }).fill("2");
  await expect(warning("La ligne 1, au-dessus de la première ligne de données")).toBeVisible();
  await choose(page, file("releve-f.csv", SPLIT));
  await expect(picture(page)).toContainText("400,000");
  await expect(warning("La colonne du montant n’est pas sûre")).toHaveCount(0);
  await choose(
    page,
    file("releve-g.csv", "Date,Libellé,Montant\n01/12/2024,VIR,25,500\n02/12/2026,VIR,26"),
  );
  await expect(warning("vérifiez l’ordre de la date")).toBeVisible();
  await expect(warning("1 ligne a plus de cellules")).toBeVisible();
});

test("FIN-11 the doubt about the amounts is said again when the separator is changed by hand", async ({
  page,
}) => {
  await signIn(page, bankApi({ lines: [], statements: [] }));
  await page.goto(IMPORT);
  const doubt = page
    .locator("main section")
    .nth(2)
    .getByText("La colonne du montant n’est pas sûre");
  const text = [
    "Banque, agence, ville, pays, page, 1, 2",
    "Titulaire, adresse, ville, pays, page, 1, 2",
    "Releve, mois, annee, devise, page, 1, 2",
    "Date;Libellé;Bordereau de retrait;Bordereau de versement;Montant",
    "01/12/2026;A;4521;;-25",
    "02/12/2026;B;;4522;40",
  ].join("\n");
  await choose(page, file("releve-separateur.csv", text));
  await expect(select(page, "Séparateur")).toHaveValue(",");
  await select(page, "Séparateur").selectOption(";");
  await expect(importButton(page)).toHaveText("Importer 2 lignes");
  await expect(doubt).toBeVisible();
});

test("FIN-11 the doubt about the amounts survives a change of account after an edit by hand", async ({
  page,
}) => {
  // The last statement of one account took the two slip numbers for the debit and the credit.
  const wrong = {
    ...statement(1).columns,
    label: 1,
    reference: 2,
    amount: { kind: "split" as const, debit: 3, credit: 4 },
  };
  const statements = [
    statement(1, { account: "Compte ancien", columns: wrong }),
    statement(2, {
      account: "Compte courant",
      columns: { ...statement(2).columns, amount: { kind: "signed", column: 5 } },
    }),
  ];
  await signIn(page, bankApi({ lines: [], statements }));
  await page.goto(IMPORT);
  const doubt = page
    .locator("main section")
    .nth(2)
    .getByText("La colonne du montant n’est pas sûre");
  const text = [
    "Date;Libellé;Référence;Bordereau de retrait;Bordereau de versement;Montant",
    "01/12/2026;A;R1;4521;;-25",
    "02/12/2026;B;R2;;4522;40",
  ].join("\n");
  await choose(page, file("releve-comptes.csv", text));
  const account = select(page, "Compte bancaire");
  await account.selectOption("Compte ancien");
  await expect(select(page, "Colonne du débit")).toHaveValue("3");
  await expect(doubt).toBeVisible();
  await select(page, "Colonne du libellé").selectOption("2");
  await expect(doubt).toBeVisible();
  for (const other of ["Compte courant", { label: "Un autre compte…" }, ""]) {
    await account.selectOption(other);
    await expect(select(page, "Colonne du débit")).toHaveValue("3");
    await expect(doubt).toBeVisible();
  }
  await select(page, "Montants").selectOption("signed");
  await select(page, "Colonne du montant").selectOption("5");
  await expect(doubt).toHaveCount(0);
});

test("FIN-11 an amount left in another column than the debit and the credit is doubted", async ({
  page,
}) => {
  await signIn(page, bankApi({ lines: [], statements: [] }));
  await page.goto(IMPORT);
  const text = [
    "Date;Libellé;Bordereau de retrait;Bordereau de versement;Montant",
    "01/12/2026;A;1200;0;1200",
    "02/12/2026;B;0;300;300",
    "03/12/2026;C;0;0;50",
  ].join("\n");
  await choose(page, file("releve-ailleurs.csv", text));
  await expect(select(page, "Montants")).toHaveValue("split");
  await expect(page.locator("main [data-skipped]")).toContainText("Ligne 4");
  await expect(
    page.locator("main section").nth(2).getByText("La colonne du montant n’est pas sûre"),
  ).toBeVisible();
});

test("FIN-11 a direction column with dots; a lost answer keeps its key and imports once", async ({
  page,
}) => {
  const api = bankApi({ lines: [], statements: [] });
  const { fake } = await signIn(page, api);
  await page.goto(IMPORT);
  await choose(page, file("releve-c.csv", DIRECTION));
  await expect(select(page, "Montants")).toHaveValue("direction");
  await expect(select(page, "Séparateur décimal")).toHaveValue(".");
  await expect(picture(page)).toContainText("320,000");
  await expect(picture(page)).toContainText("-4,000");
  // A wrong choice shows at once, and is put right without choosing the file again.
  await select(page, "Colonne de la date").selectOption("1");
  await expect(page.getByText("Aucune ligne ne peut être lue")).toBeVisible();
  await expect(importButton(page)).toBeDisabled();
  await select(page, "Colonne de la date").selectOption("0");
  await page.getByRole("textbox", { name: "Compte bancaire" }).fill("Compte C");
  await compared(page).check();
  api.state.loseNext = true;
  await importButton(page).click();
  await expect(page.locator("main").getByRole("alert")).toContainText("peut-être enregistré");
  await importButton(page).click();
  await expect(page.getByRole("heading", { name: "Relevé importé" })).toBeVisible();
  expect(api.state.writes).toBe(1);
  const [first, second] = keys(fake);
  expect(second).toBe(first);
  await page.getByRole("link", { name: "Voir les lignes" }).click();
  await expect(page).toHaveURL(/compte=Compte\+C$/);
  await expect(lineRow(page, "GAMMA")).toBeVisible();
  expect(fake.unexpected).toEqual([]);
});

test("FIN-11 confirm the suggestion, choose two payments, set aside and reopen", async ({
  page,
}) => {
  const { api, fake } = await signIn(page);
  await page.goto(HOME);
  await expect(chip(page, "toMatch")).toContainText("3");
  await page.getByRole("button", { name: /^Confirmer le règlement proposé/ }).click();
  await expect(page.getByText("La ligne est rapprochée.")).toBeVisible();
  await expect(page.locator("main tr[data-line]")).toHaveCount(2);
  await expect(chip(page, "matched")).toContainText("2");
  // The focus goes to the next line.
  await expect(lineRow(page, "MAISON RIM").getByRole("button").first()).toBeFocused();
  expect(posts(fake).at(-1)!.body).toEqual({ payment_ids: [PAYMENTS.suggested.id] });

  await page.getByRole("button", { name: /^Choisir des règlements.*MAISON RIM/ }).click();
  const dialog = page.getByRole("dialog", { name: "Choisir des règlements" });
  const match = dialog.getByRole("button", { name: "Rapprocher" });
  await expect(match).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /Maison Rim/ }).check();
  await expect(dialog.locator("[data-total]")).toContainText("Il manque 320,000");
  await expect(match).toBeDisabled();
  // A search keeps what is ticked, and its text stays out of the address.
  await dialog.getByRole("searchbox").fill("Salma");
  await dialog.getByRole("searchbox").press("Enter");
  await expect(dialog.getByRole("checkbox")).toHaveCount(2);
  await expect(page).not.toHaveURL(/Salma/);
  await dialog.getByRole("checkbox", { name: /Atelier Salma/ }).check();
  await expect(dialog.locator("[data-total]")).toContainText("égal à la ligne");
  api.state.loseNext = true;
  await match.click();
  await expect(dialog.getByRole("alert")).toContainText("peut-être enregistré");
  await expect(dialog.getByRole("checkbox", { name: /Atelier Salma/ })).toBeChecked();
  await match.click();
  await expect(dialog).toBeHidden();
  const [lost, again] = keys(fake).slice(-2);
  expect(again).toBe(lost);

  await page.getByRole("button", { name: /^Mettre de côté la ligne.*INTERETS/ }).click();
  const aside = page.getByRole("dialog", { name: "Mettre la ligne de côté ?" });
  await aside.getByRole("button", { name: "Mettre de côté" }).click();
  await expect(aside.getByText("Le motif est obligatoire.")).toBeVisible();
  await aside.getByRole("textbox", { name: "Motif" }).fill("Intérêts de la banque");
  await aside.getByRole("button", { name: "Mettre de côté" }).click();
  await expect(page.getByText("Aucune ligne à rapprocher.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "À rapprocher" })).toBeFocused();

  await chip(page, "setAside").click();
  await expect(page).toHaveURL(/etat=mises-de-cote$/);
  await expect(lineRow(page, "INTERETS")).toContainText("Intérêts de la banque");
  await page.getByRole("button", { name: /^Remettre à rapprocher la ligne.*INTERETS/ }).click();
  await expect(page.getByText("de nouveau à rapprocher")).toBeVisible();
  await expect(chip(page, "toMatch")).toContainText("1");

  await chip(page, "matched").click();
  const auto = lineRow(page, "EPICERIE");
  await expect(auto).toContainText("Automatique");
  await expect(auto.getByRole("link", { name: PAYMENTS.taken.invoice_number })).toHaveAttribute(
    "href",
    `/fr/factures/${PAYMENTS.taken.invoice_id}`,
  );
  await auto.getByRole("button", { name: /^Annuler le rapprochement/ }).click();
  const undo = page.getByRole("dialog", { name: "Annuler ce rapprochement ?" });
  await expect(undo).toContainText("restent enregistrés");
  await expect(undo.getByRole("button", { name: "Annuler le rapprochement" })).toHaveClass(
    /border-danger/,
  );
  await undo.getByRole("button", { name: "Annuler le rapprochement" }).click();
  await expect(auto).toHaveCount(0);
  expect(fake.unexpected).toEqual([]);
});

test("FIN-11 a line already matched by someone else is said, then the list is read again", async ({
  page,
}) => {
  const api = bankApi({
    lines: [line({ label: "VIR TEST PARTI", suggested_payment: PAYMENTS.suggested })],
  });
  await signIn(page, api);
  await page.goto(HOME);
  await expect(lineRow(page, "PARTI")).toBeVisible();
  api.state.lines[0]!.state = "matched";
  await page.getByRole("button", { name: /^Confirmer/ }).click();
  await expect(lineRow(page, "PARTI").getByRole("alert")).toContainText("n’est plus à rapprocher");
  await page.getByRole("button", { name: "Actualiser la liste" }).click();
  await expect(lineRow(page, "PARTI")).toHaveCount(0);
});

test("FIN-11 a line freed elsewhere shows again after the next read", async ({ page }) => {
  const { api } = await signIn(page);
  await page.goto(HOME);
  await page.getByRole("button", { name: /^Confirmer le règlement proposé/ }).click();
  await expect(page.locator("main tr[data-line]")).toHaveCount(2);
  // Its payment is canceled by someone else: the line is to match again.
  Object.assign(api.state.lines[0]!, { state: "toMatch", payments: [] });
  await page.getByRole("button", { name: /^Mettre de côté la ligne.*INTERETS/ }).click();
  const aside = page.getByRole("dialog", { name: "Mettre la ligne de côté ?" });
  await aside.getByRole("textbox", { name: "Motif" }).fill("Intérêts");
  await aside.getByRole("button", { name: "Mettre de côté" }).click();
  await expect(lineRow(page, "BOUTIQUE YASMINE")).toBeVisible();
  await expect(page.locator("main tr[data-line]")).toHaveCount(2);
});

test("FIN-11 a read asked before an action does not bring its line back", async ({ page }) => {
  const { api } = await signIn(page);
  await page.goto(HOME);
  const rows = page.locator("main tr[data-line]");
  await expect(rows).toHaveCount(3);
  // The read behind the first action is answered only after the second action; the read behind that one fails.
  const before = structuredClone(api.state.lines.slice(1, 3));
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let reads = 0;
  await page.route("**/v1/bank-lines?**", async (route) => {
    if (++reads > 1) return route.abort();
    const old = {
      items: before,
      next_cursor: null,
      counts: { to_match: 2, matched: 2, set_aside: 1, outgoing: 1 },
    };
    await held;
    return route.fulfill({ json: old, headers: { "access-control-allow-origin": "*" } });
  });
  await page.getByRole("button", { name: /^Confirmer le règlement proposé/ }).click();
  await expect(rows).toHaveCount(2);
  await page.getByRole("button", { name: /^Mettre de côté la ligne.*INTERETS/ }).click();
  const aside = page.getByRole("dialog", { name: "Mettre la ligne de côté ?" });
  await aside.getByRole("textbox", { name: "Motif" }).fill("Intérêts");
  await aside.getByRole("button", { name: "Mettre de côté" }).click();
  await expect(rows).toHaveCount(1);
  release();
  await expect(chip(page, "matched")).toContainText("2");
  await expect(rows).toHaveCount(1);
});

test("FIN-11 the columns of the last statement never keep its decimal mark in silence", async ({
  page,
}) => {
  const first = statement(1);
  const columns = {
    ...first.columns,
    reference: null,
    amount: { kind: "signed" as const, column: 2 },
  };
  await signIn(page, bankApi({ statements: [{ ...first, columns }] }));
  await page.goto(IMPORT);
  await choose(
    page,
    file("releve-h.csv", "Date;Libellé;Montant\n01/12/2026;VIR A;150.250\n02/12/2026;VIR B;75.500"),
  );
  await select(page, "Compte bancaire").selectOption("Compte courant");
  await expect(page.getByText("n’est plus celui du dernier relevé")).toBeVisible();
  await expect(picture(page)).toContainText("+225,750 TND");
});

test("FIN-11 the address keeps the account and the dates", async ({ page }) => {
  const { fake } = await signIn(page);
  await page.goto(HOME);
  await select(page, "Compte").selectOption("Compte courant");
  await page.getByLabel("Du", { exact: true }).fill("2026-12-01");
  await expect(page).toHaveURL(/\?compte=Compte\+courant&du=2026-12-01$/);
  await expect
    .poll(() => fake.calls.filter((c) => c.path === "/v1/bank-lines").at(-1)?.search)
    .toBe("?state=toMatch&account=Compte%20courant&from=2026-12-01");
});

test.describe("screenshots", () => {
  test.use({ deviceScaleFactor: 2 });
  test.skip(!process.env.SHOTS, "only when screenshots are asked for");
  const dir = "/tmp/yb2-shots";
  for (const locale of ["fr", "ar"]) {
    for (const scheme of ["light", "dark"] as const) {
      for (const viewport of VIEWPORTS) {
        test(`shots ${locale} ${scheme} ${viewport.width}`, async ({ page }) => {
          mkdirSync(dir, { recursive: true });
          await page.emulateMedia({ colorScheme: scheme });
          await page.setViewportSize(viewport);
          const api = bankApi({
            statements: [statement(1), statement(2, { removable: false, known_count: 3 })],
          });
          api.state.lookAlike = 2;
          await signIn(page, api);
          const shot = (name: string) =>
            page.screenshot({
              path: `${dir}/${name}-${locale}-${scheme}-${viewport.width}.png`,
              fullPage: true,
            });
          await page.goto(`/${locale}/reglements/releves`);
          await expect(lineRow(page, "INTERETS")).toBeVisible();
          await shot("lines");
          await lineRow(page, "MAISON RIM").getByRole("button").first().click();
          await page.getByRole("dialog").getByRole("checkbox").nth(1).check();
          await page.screenshot({
            path: `${dir}/match-${locale}-${scheme}-${viewport.width}.png`,
          });
          await page.keyboard.press("Escape");
          await chip(page, "matched").click();
          await expect(lineRow(page, "EPICERIE")).toBeVisible();
          await shot("matched");
          await page.goto(`/${locale}/reglements/releves/import`);
          await choose(page, file("releve.txt", SPLIT));
          await expect(picture(page)).toBeVisible();
          await shot("import");
          // A row left above the first data row, and the line kept is one an earlier file had.
          await page.locator('main input[type="number"]').fill("6");
          await shot("import-warning");
          api.state.knownRows = [6];
          await page.locator("main select").first().selectOption("Compte courant");
          await page.locator("#bank-compared").check();
          await page.locator("main section").nth(2).locator("button").last().click();
          await expect(page.locator("main [data-figure]")).toHaveCount(4);
          await shot("result");
        });
      }
    }
  }
});
