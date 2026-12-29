import { writeFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import {
  BLANK_PDF,
  BLANK_PNG,
  CUSTOMER_ID,
  DRIVER_ID,
  ORDER_ID,
  doc,
  documents,
  VEHICLE_ID,
  library,
  otherSources,
  PURCHASE_ID,
} from "./documents-fixtures";
import { LOCALES, VIEWPORTS, alertOf, checkPage, fakeApi, me } from "./helpers";
import { readableKinds } from "@fastgo/domain";
import type { ShellRole } from "../src/lib/nav";

// GES-02 A28 XA5, DR31: the documents screen against a faked /v1/documents. Who may really read, add and remove is tested in the API.

const rows = (page: Page) => page.locator("main tbody tr");
const row = (page: Page, name: string) => rows(page).filter({ hasText: name });
const nav = (page: Page) => page.getByRole("navigation", { name: "Back-office" });
const chips = (page: Page) =>
  page.getByRole("group", { name: "Filtrer par type" }).getByRole("button");
const search = (page: Page) => page.getByRole("searchbox", { name: "Numéro, nom ou type" });
const addButton = (page: Page) => page.locator("main").getByRole("button", { name: "Ajouter" });
const dialog = (page: Page) => page.getByRole("dialog");

const ALL_CHIPS = [
  "Tous",
  "Factures",
  "Preuves",
  "Contrats",
  "Véhicules",
  "Justificatifs",
  "Réclamations",
  "Reversements",
  "Autres",
];

const ROLES = [
  {
    role: "management",
    add: [],
    chips: [
      "Tous",
      "Factures",
      "Contrats",
      "Véhicules",
      "Justificatifs",
      "Réclamations",
      "Reversements",
      "RH",
      "Autres",
    ],
  },
  { role: "operations", add: [], chips: ALL_CHIPS },
  {
    role: "agent",
    add: ["Document de commande", "Document client"],
    chips: ["Tous", "Preuves", "Réclamations", "Autres"],
  },
  {
    role: "logistics",
    add: [
      "Document de commande",
      "Document livreur",
      "Document véhicule",
      "Justificatif de dépense",
    ],
    chips: ["Tous", "Véhicules", "Justificatifs", "Réclamations", "Autres"],
  },
  {
    role: "customer_service",
    add: ["Document de commande", "Document client"],
    chips: ["Tous", "Factures", "Preuves", "Réclamations", "Autres"],
  },
  {
    role: "accountant",
    add: ["Document client", "Contrat client", "Justificatif de dépense", "Pièce d'achat"],
    chips: [
      "Tous",
      "Factures",
      "Contrats",
      "Justificatifs",
      "Réclamations",
      "Reversements",
      "Autres",
    ],
  },
  {
    role: "admin",
    add: [
      "Document de commande",
      "Document client",
      "Contrat client",
      "Document livreur",
      "Document véhicule",
      "Justificatif de dépense",
      "Pièce d'achat",
    ],
    chips: ALL_CHIPS,
  },
  { role: "hr", add: ["Document livreur", "Document RH"], chips: ["Tous", "RH", "Autres"] },
];

for (const r of ROLES) {
  test(`DR31 ${r.role}: Documents in Gestion, its chips and the kinds it may add`, async ({
    page,
  }) => {
    await library(page, r.role);
    await page.goto("/fr/documents");
    await expect(page.locator("main h1")).toHaveText("Documents");
    await expect(nav(page).getByRole("link", { name: "Documents" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(chips(page)).toHaveText(r.chips);
    if (!r.add.length) return expect(addButton(page)).toHaveCount(0);
    await addButton(page).click();
    await expect(dialog(page).getByLabel("Type de document").locator("option")).toHaveText(r.add);
  });
}

test("DR31 the cashier is refused, sees no item and asks for no document", async ({ page }) => {
  const api = await library(page, "cashier");
  await page.goto("/fr/documents");
  await expect(page.locator("main h1")).toHaveText("Accès refusé");
  await expect(nav(page).getByRole("link", { name: "Documents" })).toHaveCount(0);
  expect(api.lists).toEqual([]);
});

test("hr sees RH and Documents only, and the shell of the documents calls nothing else", async ({
  page,
}) => {
  const sockets: string[] = [];
  page.on("websocket", (ws) => {
    if (ws.url().includes("/v1/")) sockets.push(ws.url());
  });
  const api = await library(page, "hr", {
    items: [documents()[3]!].map((d) => ({ ...d, kind: "driver_document" as const })),
  });
  await page.goto("/fr/documents");
  await expect(rows(page)).toHaveCount(1);
  await expect(nav(page).getByRole("link")).toHaveText(["RH", "Documents"]);
  await expect(page.getByRole("link", { name: /alerte/i })).toHaveCount(0);
  // Its driver is a name, not a link: hr does not read the drivers (DR19).
  await expect(rows(page).getByRole("link")).toHaveCount(0);
  await page.getByRole("button", { name: /Nadia B\./ }).click();
  await expect(page.getByText("Gestionnaire RH")).toBeVisible();
  expect([...new Set(api.api.calls.map((c) => c.path))]).toEqual(["/v1/me"]);
  expect(sockets).toEqual([]);
  expect(api.api.unexpected).toEqual([]);
});

test("hr is refused on every other page, without a call of that page", async ({ page }) => {
  const api = await fakeApi(page, { me: me("hr") });
  for (const path of ["commandes", "tableau-de-bord", "alertes", "livreurs", "parametres"]) {
    await page.goto(`/fr/${path}`);
    await expect(page.locator("main h1"), path).toHaveText("Accès refusé");
  }
  expect([...new Set(api.calls.map((c) => c.path))]).toEqual(["/v1/me"]);
});

test("the list: names, types, links, dates and Conservation", async ({ page }) => {
  await library(page, "admin", {
    items: [
      ...documents(),
      doc({ id: "a1", name: "vieux.pdf", kind: "driver_document", expires_on: "2026-12-01" }),
      doc({ id: "a2", name: "jour.pdf", kind: "driver_document", expires_on: "2026-12-23" }),
      doc({ id: "a3", name: "dix-huit.pdf", keep_months: 18 }),
      doc({ id: "a4", name: "sans-duree.pdf", link: { type: "customer", id: "x", label: "" } }),
    ],
  });
  await page.goto("/fr/documents");
  await expect(row(page, "FAC-2026-0001290.pdf")).toContainText("Facture");
  await expect(row(page, "FAC-2026-0001290.pdf")).toContainText("1er nov. 2026");
  await expect(row(page, "FAC-2026-0001290.pdf")).toContainText("10 ans");
  await expect(row(page, "FG-3WNA-9TZD-photo.png")).toContainText("1 an");
  await expect(row(page, "Contrat Maison Rim v2.pdf")).toContainText("Durée du contrat");
  await expect(row(page, "Assurance 118 TU 9921.pdf")).toContainText("Expire dans 7 j");
  await expect(row(page, "vieux.pdf")).toContainText("Expiré depuis le 1er déc. 2026");
  await expect(row(page, "jour.pdf")).toContainText("Expire aujourd'hui");
  await expect(row(page, "dix-huit.pdf")).toContainText("18 mois");
  await expect(row(page, "sans-duree.pdf")).toContainText("À fixer");
  await expect(row(page, "sans-duree.pdf")).toContainText("Nom effacé");

  await expect(
    row(page, "FG-3WNA-9TZD-photo.png").getByRole("link", { name: "FG-3WNA-9TZD" }),
  ).toHaveAttribute("href", `/fr/commandes/${ORDER_ID}`);
  await expect(
    row(page, "Contrat Maison Rim").getByRole("link", { name: "Maison Rim" }),
  ).toHaveAttribute("href", `/fr/clients/${CUSTOMER_ID}`);
  // GES-03: a vehicle document opens its vehicle.
  await expect(
    row(page, "Assurance").getByRole("link", { name: "118 TU 9921 · Moto Sym · Youssef K." }),
  ).toHaveAttribute("href", `/fr/flotte/${VEHICLE_ID}`);
});

test("a role that may not open a page gets the name as text", async ({ page }) => {
  await library(page, "customer_service", { items: documents().slice(1, 2) });
  await page.goto("/fr/documents");
  await expect(rows(page).getByRole("link", { name: "FG-3WNA-9TZD" })).toHaveCount(1);
  await library(page, "accountant", {
    items: [{ ...documents()[3]!, kind: "driver_document" }],
  });
  await page.goto("/fr/documents");
  await expect(row(page, "Assurance")).toContainText("Youssef K.");
  await expect(rows(page).getByRole("link")).toHaveCount(0);
});

test("chips send their kinds and live in the address", async ({ page }) => {
  const api = await library(page, "admin");
  await page.goto("/fr/documents");
  await expect(rows(page)).toHaveCount(4);
  await chips(page).filter({ hasText: "Factures" }).click();
  await expect(page).toHaveURL(/\?vue=factures$/);
  await expect(rows(page)).toHaveCount(1);
  expect(api.lists.at(-1)!.getAll("kind")).toEqual(["invoice", "credit_note"]);
  await chips(page).filter({ hasText: "Autres" }).click();
  await expect(page).toHaveURL(/\?vue=autres$/);
  await expect(page.getByText("Aucun document.")).toBeVisible();
  expect(api.lists.at(-1)!.getAll("kind")).toEqual([
    "order_document",
    "customer_document",
    "driver_document",
  ]);
  await page.goBack();
  await expect(chips(page).filter({ hasText: "Factures" })).toHaveAttribute("aria-pressed", "true");
});

test("search waits for the typing to stop, keeps the address, and adds the kinds whose label matches", async ({
  page,
}) => {
  const api = await library(page, "admin");
  await page.goto("/fr/documents");
  await expect(rows(page)).toHaveCount(4);
  await search(page).pressSequentially("vehic", { delay: 30 });
  await expect(page).toHaveURL(/\?q=vehic$/);
  await expect.poll(() => api.lists.at(-1)!.get("q")).toBe("vehic");
  expect(api.lists.at(-1)!.getAll("match_kind")).toEqual(["vehicle_document"]);
  expect(api.lists).toHaveLength(2);
  await page.reload();
  await expect(search(page)).toHaveValue("vehic");
});

test("load more follows the cursor", async ({ page }) => {
  const api = await library(page, "admin");
  api.pageSize = 3;
  await page.goto("/fr/documents");
  await expect(rows(page)).toHaveCount(3);
  await page.getByRole("button", { name: "Afficher plus" }).click();
  await expect(rows(page)).toHaveCount(4);
  expect(api.lists.at(-1)!.get("cursor")).toBe("3");
});

const openButton = (page: Page, name: string) =>
  page.getByRole("button", { name: `Ouvrir ${name}` });

test("Ouvrir: nothing is read before the click; a pdf is saved, a picture is shown, an invoice takes the language", async ({
  page,
}) => {
  const api = await library(page, "admin");
  await page.goto("/fr/documents");
  await expect(rows(page)).toHaveCount(4);
  await expect(page.locator("main img")).toHaveCount(0);
  expect(api.opened).toEqual([]);

  const download = page.waitForEvent("download");
  await openButton(page, "FAC-2026-0001290.pdf").click();
  expect((await download).suggestedFilename()).toBe("FAC-2026-0001290.pdf");
  expect(api.opened).toEqual([`/v1/documents/invoice/${documents()[0]!.id}/file?lang=fr`]);

  await openButton(page, "FG-3WNA-9TZD-photo.png").click();
  await expect(dialog(page).getByRole("img", { name: "FG-3WNA-9TZD-photo.png" })).toBeVisible();
  expect(api.opened.at(-1)).toBe(`/v1/documents/proof/${documents()[1]!.id}/file`);
});

for (const [status, message] of [
  [404, "Ce document n'est plus disponible : il a été retiré ou effacé."],
  [503, "Le service des fichiers ne répond pas. Réessayez dans un instant."],
] as const) {
  test(`Ouvrir: a ${status} is said beside the button`, async ({ page }) => {
    const api = await library(page, "admin");
    api.openAnswer = status;
    await page.goto("/fr/documents");
    await openButton(page, "Contrat Maison Rim v2.pdf").click();
    await expect(row(page, "Contrat Maison Rim v2.pdf").getByRole("alert")).toHaveText(message);
  });
}

// ---- Ajouter ----------------------------------------------------------------------------------------------------------------------

const png = { name: "scan.png", mimeType: "image/png", buffer: BLANK_PNG };
const UNSURE =
  "Nous ne savons pas si le fichier est arrivé. Renvoyez le même fichier : il ne sera pas ajouté deux fois.";
const linkBox = (page: Page) => dialog(page).getByRole("combobox", { name: /\(/ });
const submit = (page: Page) => dialog(page).getByRole("button", { name: "Ajouter" });
const pick = async (page: Page, file: Parameters<Page["setInputFiles"]>[1]) =>
  dialog(page).locator('input[type="file"]').setInputFiles(file);

async function openAdd(page: Page, role = "hr") {
  const api = await library(page, role);
  await page.goto("/fr/documents");
  await addButton(page).click();
  return api;
}

/** By keyboard: two letters, then Down and Enter. */
async function chooseDriver(page: Page) {
  await linkBox(page).fill("you");
  await expect(dialog(page).getByRole("listbox").getByRole("option")).toHaveCount(2);
  await linkBox(page).press("ArrowDown");
  await linkBox(page).press("ArrowUp");
  await linkBox(page).press("Enter");
  await expect(linkBox(page)).toHaveValue("Youssef K.");
  await expect(dialog(page).getByRole("listbox").getByRole("option")).toHaveCount(0);
}

test("add: the link is searched from 2 characters, chosen by keyboard, sent with the date and the file", async ({
  page,
}) => {
  const api = await openAdd(page);
  await linkBox(page).fill("y");
  await page.waitForTimeout(500);
  expect(api.links).toEqual([]);
  await chooseDriver(page);
  expect(api.links.map((l) => l.toString())).toEqual(["kind=driver_document&q=you"]);
  await dialog(page).getByLabel("Date d'expiration (facultative)").fill("2027-05-01");
  await pick(page, { ...png, name: "scan d'essai.png" });
  await submit(page).click();

  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Document ajouté." })).toBeVisible();
  await expect(row(page, "scan.png")).toBeVisible();
  const body = api.uploads[0]!.body;
  expect(body).toMatch(/name="kind"\r\n\r\ndriver_document\r\n/);
  expect(body).toContain(`name="link_id"\r\n\r\n${DRIVER_ID}\r\n`);
  expect(body).toMatch(/name="expires_on"\r\n\r\n2027-05-01\r\n/);
  // The proxy's firewall refuses an apostrophe in a file name.
  expect(body).not.toContain("d'essai");
  expect(api.uploads[0]!.key).toMatch(/^[0-9a-f-]{36}$/);
});

test("add: Escape closes the list first, then the dialog", async ({ page }) => {
  await openAdd(page);
  await linkBox(page).fill("you");
  await expect(dialog(page).getByRole("listbox").getByRole("option")).toHaveCount(2);
  await linkBox(page).press("Escape");
  await expect(dialog(page).getByRole("listbox").getByRole("option")).toHaveCount(0);
  await expect(dialog(page)).toBeVisible();
});

test("add: nothing is sent without a link and a file, nor a file of a refused type or size", async ({
  page,
}) => {
  const api = await openAdd(page);
  await submit(page).click();
  await expect(dialog(page)).toContainText("Choisissez un élément dans la liste.");
  await expect(dialog(page)).toContainText("Choisissez un fichier.");
  await chooseDriver(page);
  await pick(page, { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("x") });
  await expect(dialog(page).getByRole("alert")).toHaveText(
    "Type non accepté : images (JPEG, PNG, WebP) ou PDF.",
  );
  await submit(page).click();
  await pick(page, {
    name: "gros.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.concat([BLANK_PDF, Buffer.alloc(5 * 1024 * 1024)]),
  });
  await expect(dialog(page).getByRole("alert")).toHaveText("Le fichier dépasse 5 Mo.");
  await submit(page).click();
  expect(api.uploads).toEqual([]);
});

test("add (RV-05): another kind drops the link only when what can be chosen changes", async ({
  page,
}) => {
  await openAdd(page, "admin");
  const kind = dialog(page).getByLabel("Type de document");
  const box = dialog(page).getByRole("combobox", { name: /\(/ });
  await kind.selectOption("driver_document");
  await chooseDriver(page);
  // GES-03: a vehicle document belongs to a vehicle: the driver chosen does not follow, and the other way round.
  await kind.selectOption("vehicle_document");
  await expect(box).toHaveValue("");
  await expect(box).toHaveAccessibleName(/Véhicule \(immatriculation, nom ou livreur\)/);
  await box.fill("118");
  await dialog(page)
    .getByRole("listbox")
    .getByRole("option", { name: "118 TU 9921 · Moto Sym · Youssef K." })
    .click();
  await kind.selectOption("customer_document");
  await expect(box).toHaveValue("");
  await box.fill("rim");
  await dialog(page).getByRole("listbox").getByRole("option", { name: "Rim Ben Salah" }).click();
  await kind.selectOption("contract");
  await expect(box).toHaveValue("");
  await expect(box).toHaveAccessibleName(/Société/);
  await kind.selectOption("order_document");
  await expect(dialog(page).getByLabel(/Date d'expiration/)).toHaveCount(0);
});

for (const [name, answer, message] of [
  [
    "infected",
    { status: 422, name: "file", reason: "infected" },
    "L'antivirus a refusé ce fichier.",
  ],
  [
    "badType",
    { status: 400, name: "file", reason: "badType" },
    "Type non accepté : images (JPEG, PNG, WebP) ou PDF.",
  ],
  ["tooLarge", { status: 400, name: "file", reason: "tooLarge" }, "Le fichier dépasse 5 Mo."],
  [
    "linkNotFound",
    { status: 422, name: "link_id", reason: "linkNotFound" },
    "Cet élément est introuvable. Choisissez-en un autre.",
  ],
  ["403", { status: 403 }, "Vous n'avez pas le droit d'ajouter ce type de document."],
  ["429", { status: 429 }, "Trop d'envois en peu de temps. Réessayez dans un instant."],
  [
    "T59 GES-02 503 scan",
    { status: 503, name: "file", reason: "scanUnavailable" },
    "L'analyse antivirus ne répond pas. Réessayez.",
  ],
  [
    "T59 GES-02 503 store",
    { status: 503, name: "file", reason: "storeUnavailable" },
    "Le stockage des fichiers ne répond pas. Réessayez.",
  ],
  [
    "T59 GES-02 503 full",
    { status: 503, name: "file", reason: "storageFull" },
    "L'espace de stockage des fichiers est plein pour le moment. Réessayez plus tard.",
  ],
  [
    "T59 GES-02 503 with no reason",
    { status: 503 },
    "Le service n'est pas disponible pour le moment. Réessayez.",
  ],
] as const) {
  test(`add: ${name} is said in our own words`, async ({ page }) => {
    const api = await openAdd(page);
    api.uploadAnswers = [answer];
    await chooseDriver(page);
    await pick(page, png);
    await submit(page).click();
    await expect(dialog(page)).toContainText(message);
    await expect(dialog(page)).not.toContainText("SERVER TEXT");
  });
}

test("R202 add: the server says it lost the first answer (409 answerLost): not sure, same key", async ({
  page,
}, testInfo) => {
  const onDisk = testInfo.outputPath("scan.png");
  writeFileSync(onDisk, BLANK_PNG);
  const api = await openAdd(page);
  api.uploadAnswers = [{ status: 409, name: "request", reason: "answerLost" }];
  await chooseDriver(page);
  await pick(page, onDisk);
  await submit(page).click();
  // the app's notice of the lost answer is over the form
  const notice = page.getByRole("dialog", { name: "Demande déjà reçue" });
  await expect(notice).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(notice).toHaveCount(0);
  await expect(dialog(page)).toContainText(UNSURE);
  await submit(page).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(api.uploads).toHaveLength(2);
  expect(api.uploads[1]!.key).toBe(api.uploads[0]!.key);
});

test("add: a lost answer keeps the key, also after the dialog is opened again; another content takes a new one", async ({
  page,
}, testInfo) => {
  // A file on disk keeps its date between two picks, as a person's file does.
  const onDisk = testInfo.outputPath("scan.png");
  writeFileSync(onDisk, BLANK_PNG);
  const api = await openAdd(page);
  api.uploadAnswers = ["abort", "abort", "abort"];
  const attempt = async () => {
    await submit(page).click();
    await expect(dialog(page)).toContainText(UNSURE);
  };
  await chooseDriver(page);
  await pick(page, onDisk);
  await attempt();
  await attempt();
  await dialog(page).getByRole("button", { name: "Annuler" }).click();
  await addButton(page).click();
  await chooseDriver(page);
  await pick(page, onDisk);
  // The same content, the same key; then another date, on a new form.
  await attempt();
  await dialog(page).getByRole("button", { name: "Annuler" }).click();
  await addButton(page).click();
  await chooseDriver(page);
  await pick(page, onDisk);
  await dialog(page)
    .getByLabel(/Date d'expiration/)
    .fill("2027-05-01");
  await submit(page).click();
  await expect(dialog(page)).toHaveCount(0);
  const keys = api.uploads.map((u) => u.key);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).toBe(keys[0]);
  expect(keys[3]).not.toBe(keys[0]);
});

// ---- Review round 1 -------------------------------------------------------------------------------------------------------------

const expiryBox = (page: Page) => dialog(page).getByLabel(/Date d'expiration/);
const listHeading = (page: Page) =>
  page.locator("main").getByRole("heading", { level: 2, name: "Liste des documents" });

async function ready(page: Page) {
  await chooseDriver(page);
  await pick(page, png);
}

test("add: a date typed in part is refused on its field, focused, and nothing is sent", async ({
  page,
}) => {
  const api = await openAdd(page);
  await ready(page);
  await expiryBox(page).focus();
  await page.keyboard.type("0501");
  expect(await expiryBox(page).evaluate((el: HTMLInputElement) => el.validity.badInput)).toBe(true);
  await submit(page).click();
  await expect(dialog(page)).toContainText("Saisissez une date valide.");
  await expect(expiryBox(page)).toBeFocused();
  await expect(expiryBox(page)).toHaveAttribute("aria-invalid", "true");
  expect(api.uploads).toEqual([]);
});

test("add: a year of five digits is refused before sending", async ({ page }) => {
  const api = await openAdd(page);
  await ready(page);
  await expect(expiryBox(page)).toHaveAttribute("max", "9999-12-31");
  await expiryBox(page).fill("12027-05-01");
  await submit(page).click();
  await expect(dialog(page)).toContainText("Saisissez une date valide.");
  await expect(expiryBox(page)).toBeFocused();
  expect(api.uploads).toEqual([]);
});

test("add: the server's refusal of the date is said as a bad date", async ({ page }) => {
  const api = await openAdd(page);
  api.uploadAnswers = [{ status: 400, name: "expires_on", reason: "invalid" }];
  await ready(page);
  await expiryBox(page).fill("2027-05-01");
  await submit(page).click();
  await expect(dialog(page)).toContainText("Saisissez une date valide.");
});

test("add: the active option is scrolled into view", async ({ page }) => {
  const api = await openAdd(page);
  api.linkOptions = Array.from({ length: 20 }, (_, i) => ({ id: `o${i}`, label: `Youssef ${i}` }));
  await linkBox(page).fill("you");
  const options = dialog(page).getByRole("listbox").getByRole("option");
  await expect(options).toHaveCount(20);
  await linkBox(page).press("ArrowUp");
  await expect(options.last()).toHaveAttribute("aria-selected", "true");
  await expect(options.last()).toBeInViewport({ ratio: 0.9 });
});

test("add: closing after a lost answer reads the list again", async ({ page }) => {
  const api = await openAdd(page);
  api.uploadAnswers = ["abort"];
  await ready(page);
  await submit(page).click();
  await expect(dialog(page)).toContainText(UNSURE);
  const before = api.lists.length;
  await dialog(page).getByRole("button", { name: "Annuler" }).click();
  await expect.poll(() => api.lists.length).toBe(before + 1);
});

test("R202 add: after a lost answer nothing can change, and the retry adds no second document", async ({
  page,
}) => {
  const api = await openAdd(page);
  // Stored but the answer lost, then a 429 and a 403, which say nothing about the first send.
  api.uploadAnswers = ["lost", { status: 429 }, { status: 403 }];
  await ready(page);
  const open = dialog(page).locator("input:enabled, select:enabled");
  await expect(open).not.toHaveCount(0);
  await submit(page).click();
  await expect(dialog(page)).toContainText(UNSURE);
  for (let sends = 1; sends <= 3; sends++) {
    await expect(submit(page)).toBeEnabled();
    expect(api.uploads).toHaveLength(sends);
    await expect(open).toHaveCount(0);
    await expect(dialog(page).getByRole("button", { name: "Changer de fichier" })).toBeDisabled();
    await expect(submit(page)).toBeFocused();
    if (sends === 1) await checkPage(page, LOCALES[0]!);
    await submit(page).click();
    if (sends < 3) await expect.poll(() => api.uploads.length).toBe(sends + 1);
  }
  await expect(dialog(page)).toHaveCount(0);
  await expect(rows(page)).toHaveCount(5);
  expect(new Set(api.uploads.map((u) => u.key)).size).toBe(1);
});

test("R202 add: closed after a lost answer, no filter hides the document and no form opens until the list is read", async ({
  page,
}) => {
  const api = await library(page, "hr");
  await page.goto("/fr/documents?q=zzz");
  await expect(rows(page)).toHaveCount(0);
  await addButton(page).click();
  // A proxy's 503: the document may be stored.
  api.uploadAnswers = [{ status: 503 }];
  await ready(page);
  await submit(page).click();
  await expect(expiryBox(page)).toBeDisabled();
  let down = true;
  await page.route(/\/v1\/documents(\?|$)/, (route) =>
    down && route.request().method() === "GET"
      ? route.fulfill({ status: 503, body: "" })
      : route.fallback(),
  );
  await dialog(page).getByRole("button", { name: "Annuler" }).click();
  const retry = page.locator("main").getByRole("button", { name: "Réessayer" });
  await expect(retry).toBeVisible();
  await expect(addButton(page)).toHaveAttribute("aria-disabled", "true");
  await expect(addButton(page)).toBeFocused();
  await addButton(page).click({ force: true });
  await expect(dialog(page)).toHaveCount(0);
  down = false;
  await retry.click();
  await expect(rows(page)).toHaveCount(4);
  await addButton(page).click();
  await expect(expiryBox(page)).toBeEnabled();
  await expect(linkBox(page)).toHaveValue("");
  await expect(dialog(page).getByRole("alert")).toHaveCount(0);
});

test("add: A lost, then B, then A again sends A's first key", async ({ page }, testInfo) => {
  const onDisk = testInfo.outputPath("scan.png");
  writeFileSync(onDisk, BLANK_PNG);
  const api = await openAdd(page);
  api.uploadAnswers = ["abort", "abort", "abort"];
  for (const [i, date] of ["", "2027-05-01", ""].entries()) {
    if (i) await addButton(page).click();
    await chooseDriver(page);
    await pick(page, onDisk);
    await expiryBox(page).fill(date);
    await submit(page).click();
    await expect(dialog(page)).toContainText(UNSURE);
    expect(api.uploads).toHaveLength(i + 1);
    await dialog(page).getByRole("button", { name: "Annuler" }).click();
  }
  const keys = api.uploads.map((u) => u.key);
  expect(keys[1]).not.toBe(keys[0]);
  expect(keys[2]).toBe(keys[0]);
});

test("add: stored but the answer lost, then removed, then added again: it is stored again", async ({
  page,
}, testInfo) => {
  const onDisk = testInfo.outputPath("scan.png");
  writeFileSync(onDisk, BLANK_PNG);
  const api = await openAdd(page);
  api.uploadAnswers = ["lost"];
  await chooseDriver(page);
  await pick(page, onDisk);
  await submit(page).click();
  await expect(dialog(page)).toContainText(UNSURE);
  await dialog(page).getByRole("button", { name: "Annuler" }).click();
  await expect(rows(page)).toHaveCount(5);
  await page.getByRole("button", { name: "Retirer scan.png" }).click();
  await expect(dialog(page).getByRole("button", { name: "Retirer", exact: true })).toHaveClass(
    /border-danger/,
  );
  await dialog(page).getByRole("button", { name: "Retirer", exact: true }).click();
  await expect(rows(page)).toHaveCount(4);
  await addButton(page).click();
  await chooseDriver(page);
  await pick(page, onDisk);
  await submit(page).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(rows(page)).toHaveCount(5);
  expect(api.uploads[1]!.key).not.toBe(api.uploads[0]!.key);
});

for (const how of ["success", "refused", "cancelled", "Escape"] as const) {
  test(`add: the focus is on Ajouter after the dialog closes (${how})`, async ({ page }) => {
    const api = await openAdd(page);
    if (how === "refused") api.uploadAnswers = [{ status: 403 }];
    if (how === "success" || how === "refused") {
      await ready(page);
      await submit(page).click();
    }
    if (how === "refused") await expect(dialog(page)).toContainText("Vous n'avez pas le droit");
    if (how === "refused" || how === "cancelled")
      await dialog(page).getByRole("button", { name: "Annuler" }).click();
    if (how === "Escape") await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    if (how === "success") await expect(rows(page)).toHaveCount(5);
    await expect(addButton(page)).toBeFocused();
  });
}

// Safari does not focus a button on click, so the browser then has no opener to give the focus back to.
test("add: the focus is on Ajouter even when the opening click did not focus it", async ({
  page,
}) => {
  await library(page, "hr");
  await page.goto("/fr/documents");
  await addButton(page).dispatchEvent("click");
  await dialog(page).getByRole("button", { name: "Annuler" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(addButton(page)).toBeFocused();
});

const askRemoval = async (page: Page) => {
  await page.getByRole("button", { name: "Retirer Contrat Maison Rim v2.pdf" }).click();
  await dialog(page).getByRole("button", { name: "Retirer", exact: true }).click();
};

test("Retirer: the focus goes to the list heading after a removal", async ({ page }) => {
  await library(page, "admin");
  await page.goto("/fr/documents");
  await askRemoval(page);
  await expect(rows(page)).toHaveCount(3);
  await expect(listHeading(page)).toBeFocused();
});

test("Retirer: the next click on a row works at once, and its failure clears the earlier success", async ({
  page,
}) => {
  const api = await library(page, "admin", {
    items: [...documents(), doc({ id: "a1", name: "autre.pdf", can_remove: true })],
  });
  await page.goto("/fr/documents");
  const success = page.getByRole("status").filter({ hasText: "Document retiré." });
  await askRemoval(page);
  await expect(success).toBeVisible();
  await expect(rows(page)).toHaveCount(4);
  await expect(listHeading(page)).toBeFocused();
  // A press as a hand makes it: whatever moves between down and up loses the click.
  const next = page.getByRole("button", { name: "Retirer autre.pdf" });
  await next.scrollIntoViewIfNeeded();
  const box = (await next.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(80);
  await page.mouse.up();
  await expect(dialog(page)).toBeVisible();
  await expect(success).toHaveCount(0);
  api.removeAnswer = 503;
  await dialog(page).getByRole("button", { name: "Retirer", exact: true }).click();
  await expect(dialog(page).getByRole("alert")).toBeVisible();
  await dialog(page).getByRole("button", { name: "Annuler" }).click();
  await expect(rows(page)).toHaveCount(4);
  await expect(success).toHaveCount(0);
});

test("add: the file is announced as required (RV-16)", async ({ page }) => {
  await openAdd(page);
  await expect(
    dialog(page).getByRole("group", { name: "Fichier obligatoire", exact: true }),
  ).toBeVisible();
});

test("Retirer: the focus goes to the list heading when a refusal is closed", async ({ page }) => {
  const api = await library(page, "admin");
  api.removeAnswer = 403;
  await page.goto("/fr/documents");
  await askRemoval(page);
  await expect(dialog(page).getByRole("alert")).toBeVisible();
  await dialog(page).getByRole("button", { name: "Annuler" }).click();
  await expect(rows(page)).toHaveCount(4);
  await expect(listHeading(page)).toBeFocused();
});

for (const [answer, message] of [
  ["abort", "Aucune réponse reçue : le document a peut-être été retiré."],
  [503, "Le retrait n'a pas abouti. Réessayez."],
] as const) {
  test(`Retirer: ${answer} is said, and the list is read again on closing`, async ({ page }) => {
    const api = await library(page, "admin");
    api.removeAnswer = answer;
    await page.goto("/fr/documents");
    await askRemoval(page);
    await expect(dialog(page).getByRole("alert")).toContainText(message);
    const before = api.lists.length;
    await dialog(page).getByRole("button", { name: "Annuler" }).click();
    await expect.poll(() => api.lists.length).toBe(before + 1);
  });
}

// ---- Retirer ----------------------------------------------------------------------------------------------------------------------

test("Retirer: only where can_remove, says the file is kept, then the row goes", async ({
  page,
}) => {
  const api = await library(page, "admin");
  await page.goto("/fr/documents");
  await expect(
    row(page, "FAC-2026-0001290.pdf").getByRole("button", { name: /Retirer/ }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Retirer Contrat Maison Rim v2.pdf" }).click();
  await expect(dialog(page)).toContainText("Le fichier n'est pas effacé maintenant");
  await expect(dialog(page)).toContainText("durée de conservation");
  await dialog(page).getByRole("button", { name: "Retirer", exact: true }).click();
  await expect(rows(page)).toHaveCount(3);
  await expect(page.getByRole("status").filter({ hasText: "Document retiré." })).toBeVisible();
  expect(api.removed).toEqual([documents()[2]!.id]);
});

test("Retirer: a refusal stays in the dialog, and the list is read again on closing", async ({
  page,
}) => {
  const api = await library(page, "admin");
  api.removeAnswer = 403;
  await page.goto("/fr/documents");
  await page.getByRole("button", { name: "Retirer Contrat Maison Rim v2.pdf" }).click();
  await dialog(page).getByRole("button", { name: "Retirer", exact: true }).click();
  await expect(dialog(page).getByRole("alert")).toHaveText(
    "Vous n'avez pas le droit de retirer ce document.",
  );
  const before = api.lists.length;
  await dialog(page).getByRole("button", { name: "Annuler" }).click();
  await expect.poll(() => api.lists.length).toBe(before + 1);
});

test("a list that fails says so and retries", async ({ page }) => {
  await fakeApi(page, {
    me: me("admin"),
    handlers: [(c) => (c.path === "/v1/documents" ? "abort" : undefined)],
  });
  await page.goto("/fr/documents");
  await expect(alertOf(page)).toContainText("Impossible de charger les documents.");
  await expect(page.getByRole("button", { name: "Réessayer" })).toBeVisible();
});

// ---- The three languages and the two widths -----------------------------------------------------------------------------------

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`A28 in ${locale.code} at ${viewport.width}px: the list and the dialog, no horizontal scroll, axe`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await library(page, "admin");
      await page.goto(`/${locale.code}/documents`);
      await expect(rows(page)).toHaveCount(4);
      await checkPage(page, locale);
      const add = { fr: "Ajouter", ar: "إضافة", en: "Add" }[locale.code];
      await page.getByRole("button", { name: add, exact: true }).click();
      await expect(dialog(page)).toBeVisible();
      await dialog(page).getByRole("combobox").last().fill("3wn");
      await expect(dialog(page).getByRole("listbox").getByRole("option").first()).toBeVisible();
      await checkPage(page, locale);
    });
  }
}

// ---- A33: the five periods ----------------------------------------------------------------------------------------------------

const PERIOD_NAMES = ["order", "customer", "contract", "driver", "vehicle"].map(
  (kind) => `document_${kind}_months`,
);
const periods = PERIOD_NAMES.map((setting, i) => ({
  setting,
  unit: "months",
  value: i === 2 ? 120 : null,
  nullable: true,
  minimum: 1,
  maximum: 1200,
  changed_at: null,
  changed_by: null,
  texts: null,
}));
const settingsCalls = [
  (c: { method: string; path: string }) =>
    c.path === "/v1/settings" ? { status: 200, body: { items: periods } } : undefined,
  (c: { method: string; path: string }) =>
    c.path === "/v1/setting-changes" && c.method === "GET"
      ? { status: 200, body: { items: [], next_cursor: null } }
      : undefined,
];

test("A33: the document periods, in months, 'À fixer' while not decided, and the warning of an erasing period", async ({
  page,
}) => {
  await fakeApi(page, { me: me("admin"), handlers: settingsCalls });
  await page.goto("/fr/parametres");
  const card = page.getByRole("region", { name: "Conservation des documents" });
  await expect(card.locator("li")).toHaveCount(5);
  await expect(card.locator('li[data-setting="document_order_months"]')).toContainText("À fixer");
  await expect(card.locator('li[data-setting="document_contract_months"]')).toContainText(
    "120 mois",
  );
  await card
    .getByRole("button", {
      name: "Modifier : Conservation des documents de commande, en mois",
    })
    .click();
  await expect(dialog(page)).toContainText("efface définitivement les fichiers plus anciens");
  await expect(dialog(page)).toContainText("Entre 1 et 1200.");
  await expect(dialog(page).getByLabel("Aucune durée : rien n'est effacé")).toBeVisible();
  const value = dialog(page).getByRole("textbox", { name: "Nouvelle durée (mois)" });
  await value.fill("1201");
  await dialog(page).getByRole("button", { name: "Envoyer la demande" }).click();
  await expect(dialog(page)).toContainText("Cette valeur est hors des limites autorisées.");
});

test("GES-03 A28: the documents of one vehicle from its address, its row opens the vehicle, and the filter is cleared", async ({
  page,
}) => {
  const api = await library(page, "logistics");
  await page.goto(`/fr/documents?vue=vehicules&vehicule=${VEHICLE_ID}`);
  await expect(rows(page)).toHaveCount(1);
  expect(api.lists.at(-1)!.get("link_type")).toBe("vehicle");
  expect(api.lists.at(-1)!.get("link_id")).toBe(VEHICLE_ID);
  await expect(page.getByText("Documents d'un seul véhicule.")).toBeVisible();
  await expect(
    rows(page).getByRole("link", { name: "118 TU 9921 · Moto Sym · Youssef K." }),
  ).toHaveAttribute("href", `/fr/flotte/${VEHICLE_ID}`);
  await expect(page.getByRole("link", { name: "Voir le véhicule" })).toHaveAttribute(
    "href",
    `/fr/flotte/${VEHICLE_ID}`,
  );
  // Another chip keeps the vehicle.
  await chips(page).filter({ hasText: "Tous" }).click();
  await expect(page).toHaveURL(new RegExp(`/fr/documents\\?vehicule=${VEHICLE_ID}$`));
  await page.getByRole("link", { name: "Voir tous les documents" }).click();
  await expect(page).toHaveURL(/\/fr\/documents$/);
  await expect(rows(page)).toHaveCount(4);
});

test("GES-06 DR36 the documents of one person: the filter from their file, and the link back", async ({
  page,
}) => {
  const staffId = "5a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0001";
  const api = await library(page, "hr", {
    items: [
      doc({
        id: "s1",
        name: "contrat-nadia.pdf",
        kind: "staff_document",
        link: { type: "staff", id: staffId, label: "Nadia Exemple" },
      }),
    ],
  });
  await page.goto(`/fr/documents?vue=rh&personne=${staffId}`);
  await expect(row(page, "contrat-nadia.pdf")).toContainText("Document RH");
  await expect(rows(page).getByRole("link", { name: "Nadia Exemple" })).toHaveAttribute(
    "href",
    `/fr/rh/${staffId}`,
  );
  expect(api.lists.at(-1)!.get("link_type")).toBe("staff");
  expect(api.lists.at(-1)!.get("link_id")).toBe(staffId);
  await expect(page.getByText("Documents d'une seule personne.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Voir le dossier" })).toHaveAttribute(
    "href",
    `/fr/rh/${staffId}`,
  );
  await checkPage(page, LOCALES[0]);
});

// GES-10, GES-02 (DR31): the purchase files, the claim files, the payment proofs and the COD statements.

/** What the API answers a role: the kinds it reads (packages/domain), as the server's filter does. */
const seenBy = (role: ShellRole) => {
  const readable: readonly string[] = readableKinds(role);
  return otherSources().filter((d) => readable.includes(d.kind));
};
const SEEN = [
  [
    "accountant",
    ["Pièce d'achat", "Pièce jointe de réclamation", "Preuve de paiement", "Relevé COD"],
  ],
  ["operations", ["Pièce d'achat", "Pièce jointe de réclamation", "Relevé COD"]],
  ["logistics", ["Pièce jointe de réclamation"]],
] as const;

for (const [role, types] of SEEN) {
  test(`DR31 ${role}: the chips of the new kinds ask for what the role reads`, async ({ page }) => {
    const api = await library(page, role, { items: seenBy(role) });
    await page.goto("/fr/documents");
    await expect(rows(page)).toHaveCount(types.length);
    for (const type of types) await expect(row(page, type)).toHaveCount(1);
    const expected: Record<string, string[]> = {
      accountant: ["expense_receipt", "purchase_document", "payment_proof"],
      operations: ["expense_receipt", "purchase_document"],
      logistics: ["expense_receipt"],
    };
    await chips(page).filter({ hasText: "Justificatifs" }).click();
    await expect(page).toHaveURL(/vue=justificatifs$/);
    await expect.poll(() => api.lists.at(-1)!.getAll("kind")).toEqual(expected[role]);
    await chips(page).filter({ hasText: "Réclamations" }).click();
    await expect(rows(page)).toHaveCount(1);
    expect(api.lists.at(-1)!.getAll("kind")).toEqual(["claim_file"]);
    if (role === "logistics")
      return expect(chips(page).filter({ hasText: "Reversements" })).toHaveCount(0);
    await chips(page).filter({ hasText: "Reversements" }).click();
    await expect(row(page, "Relevé COD")).toHaveCount(1);
    await expect(rows(page)).toHaveCount(1);
    expect(api.lists.at(-1)!.getAll("kind")).toEqual(["cod_statement"]);
  });
}

test("GES-02 the links and periods of the new kinds", async ({ page }) => {
  await library(page, "accountant", { items: otherSources() });
  await page.goto("/fr/documents");
  const purchase = row(page, "facture-el-amen.pdf");
  await expect(purchase).toContainText("15 déc. 2026 · Papeterie El Amen · FA-2026-0412");
  await expect(purchase.getByRole("link")).toHaveAttribute("href", "/fr/achats");
  await expect(purchase).toContainText("10 ans");
  const claim = row(page, "colis-abime.png");
  await expect(claim.getByRole("link")).toHaveAttribute("href", "/fr/reclamations/REC-000042");
  await expect(claim.locator('[dir="ltr"]').filter({ hasText: "REC-000042" })).toHaveCount(1);
  await expect(claim).toContainText("Durée de la réclamation");
  await expect(claim).not.toContainText("À fixer");
  await expect(row(page, "payment.pdf").getByRole("link")).toHaveAttribute(
    "href",
    `/fr/clients/${CUSTOMER_ID}`,
  );
});

test("GES-02 a role without the purchases reads the claim link and no purchase link", async ({
  page,
}) => {
  await library(page, "logistics", { items: otherSources().slice(0, 2) });
  await page.goto("/fr/documents");
  await expect(row(page, "facture-el-amen.pdf").getByRole("link")).toHaveCount(0);
  await expect(row(page, "colis-abime.png").getByRole("link")).toHaveCount(1);
});

test("GES-02 opening each new kind asks its source, a COD statement in the language", async ({
  page,
}) => {
  const items = otherSources();
  const api = await library(page, "accountant", { items });
  await page.goto("/fr/documents");
  await expect(rows(page)).toHaveCount(4);
  for (const [at, path] of [
    [0, `upload/${items[0]!.id}/file`],
    [1, `claim_file/${items[1]!.id}/file`],
    [2, `payment_proof/${items[2]!.id}/file`],
    [3, `cod_statement/${items[3]!.id}/file?lang=fr`],
  ] as const) {
    await openButton(page, items[at]!.name).click();
    await expect.poll(() => api.opened.at(-1)).toBe(`/v1/documents/${path}`);
    if (items[at]!.content_type !== "image/png") continue;
    await expect(dialog(page).getByRole("img", { name: items[at]!.name })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
  }
});

test("GES-10 add a purchase file from the library", async ({ page }) => {
  const api = await library(page, "accountant");
  await page.goto("/fr/documents");
  await addButton(page).click();
  await dialog(page).getByLabel("Type de document").selectOption("purchase_document");
  await dialog(page)
    .getByRole("combobox", { name: "Achat (fournisseur, numéro ou jour AAAA-MM-JJ)" })
    .fill("Amen");
  await dialog(page)
    .getByRole("option", { name: /Papeterie El Amen/ })
    .click();
  await expect(dialog(page).getByLabel(/Date d'expiration/)).toHaveCount(0);
  await pick(page, png);
  await submit(page).click();
  await expect(dialog(page)).toHaveCount(0);
  expect(api.uploads[0]!.body).toContain("purchase_document");
  expect(api.uploads[0]!.body).toContain(PURCHASE_ID);
});

for (const locale of LOCALES.filter((l) => l.code !== "en")) {
  for (const size of VIEWPORTS) {
    test(`GES-02 ${locale.code} ${size.width}: the new kinds pass axe without sideways scroll`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      await library(page, "accountant", { items: [...otherSources(), ...documents()] });
      await page.goto(`/${locale.code}/documents`);
      await expect(rows(page)).toHaveCount(8);
      await checkPage(page, locale);
    });
  }
}
