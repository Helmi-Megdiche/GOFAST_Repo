import { expect, test, type Page } from "@playwright/test";
import {
  A_LINA,
  A_SAMI,
  FILES,
  FORGOTTEN,
  F_HEDI,
  F_NADIA,
  F_NEW,
  F_SAMI,
  HR_NOW,
  SHIFTS,
  S_OPEN,
  errorReply,
  hrFake,
} from "./hr-fixtures";
import { LOCALES, VIEWPORTS, checkPage, fakeApi, me } from "./helpers";

// GES-06 DR36, screen A26: the HR files, leave and clocking, against a faked /v1 (hr-fixtures.ts). Who may really read and write is tested
// in the API.

// A browser far from Tunis: every time typed and shown stays the one of Africa/Tunis.
test.use({ timezoneId: "America/New_York" });

type Options = Parameters<typeof hrFake>[0];
async function open(page: Page, role: string, path = "/fr/rh", options: Options = {}) {
  const fake = hrFake(options);
  const api = await fakeApi(page, { me: me(role), handlers: [fake.handler] });
  await page.clock.setFixedTime(new Date(HR_NOW));
  await page.goto(path);
  return { api, fake };
}
const rows = (page: Page) => page.locator("main tbody tr");
const row = (page: Page, text: string) => rows(page).filter({ hasText: text });
const dialog = (page: Page) => page.getByRole("dialog");
const tab = (page: Page, name: string | RegExp) => page.getByRole("tab", { name });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const nav = (page: Page) => page.getByRole("navigation", { name: "Back-office" });
const sent = (fake: ReturnType<typeof hrFake>, method: string) =>
  fake.state.calls.filter((c) => c.method === method).map((c) => [c.path, c.body]);
const listTable = (page: Page) => page.getByRole("region", { name: "Pointages du mois" });
const hoursTable = (page: Page) => page.getByRole("region", { name: "Heures par personne" });
const person = (page: Page) => dialog(page).getByRole("combobox", { name: "Personne" });

test.describe("GES-06 screens", () => {
  for (const locale of LOCALES) {
    for (const viewport of VIEWPORTS) {
      const size = `${locale.code}-${viewport.width}`;
      // One tab, one test (CI8): the three and the file in one test took 11 s of their 30.
      for (const [onglet, ready] of [
        ["employes", "Nadia Exemple"],
        ["conges", "Mariage"],
        ["pointage", "Sami Testeur"],
      ] as const)
        test(`GES-06 DR36 A26 the tab ${onglet} and its dialog in ${size}: lang, dir, no horizontal scroll, axe`, async ({
          page,
        }) => {
          await page.setViewportSize(viewport);
          // with a clocking left open, so that its card is checked too
          const { api } = await open(page, "hr", `/${locale.code}/rh?onglet=${onglet}`, {
            shifts: [...SHIFTS, FORGOTTEN],
          });
          await expect(rows(page).filter({ hasText: ready }).first()).toBeVisible();
          await checkPage(page, locale);
          await page.locator("main button").first().click();
          await expect(dialog(page)).toBeVisible();
          await checkPage(page, locale);
          await page.keyboard.press("Escape");
          await expect(dialog(page)).toHaveCount(0);
          expect(api.unexpected).toEqual([]);
        });

      test(`GES-06 DR36 A26 a file in ${size}: lang, dir, no horizontal scroll, axe`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const { api } = await open(page, "hr", `/${locale.code}/rh/${F_SAMI}`, {
          shifts: [...SHIFTS, FORGOTTEN],
        });
        await expect(page.locator("main h1")).toHaveText("Sami Testeur");
        await expect(rows(page)).toHaveCount(2);
        await checkPage(page, locale);
        expect(api.unexpected).toEqual([]);
      });
    }
  }
});

test("DR36 hr lands on RH, sees RH and Documents, and may add on each tab", async ({ page }) => {
  await open(page, "hr", "/fr");
  await expect(page).toHaveURL(/\/fr\/rh$/);
  await expect(nav(page).getByRole("link")).toHaveText(["RH", "Documents"]);
  await expect(page.locator("main h1")).toHaveText("RH");
  await expect(page.getByRole("tab")).toHaveText(["Employés", "Congés (1)", "Pointage"]);
  await expect(button(page, "Ajouter un dossier")).toBeVisible();
  await tab(page, /Congés/).click();
  await expect(page).toHaveURL(/\?onglet=conges$/);
  await expect(button(page, "Ajouter un congé")).toBeVisible();
  await tab(page, "Pointage").click();
  await expect(button(page, "Ajouter un pointage")).toBeVisible();
});

test("DR36 the direction reads and is offered no action", async ({ page }) => {
  const { fake } = await open(page, "management");
  await expect(row(page, "Nadia Exemple")).toBeVisible();
  await expect(button(page, "Ajouter un dossier")).toHaveCount(0);
  await tab(page, /Congés/).click();
  await expect(row(page, "Mariage")).toBeVisible();
  await expect(rows(page).getByRole("button")).toHaveCount(0);
  await expect(button(page, "Ajouter un congé")).toHaveCount(0);
  await tab(page, "Pointage").click();
  await expect(listTable(page).locator("tbody tr")).toHaveCount(3);
  await expect(listTable(page).getByRole("button")).toHaveCount(0);
  await page.goto(`/fr/rh/${F_SAMI}`);
  await expect(page.locator("main h1")).toHaveText("Sami Testeur");
  await expect(page.locator("main form")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Ouvrir la fiche livreur" })).toHaveAttribute(
    "href",
    `/fr/livreurs/${A_SAMI}`,
  );
  expect(fake.state.calls.filter((c) => c.method !== "GET")).toEqual([]);
});

for (const role of ["admin", "operations", "accountant", "logistics"]) {
  test(`DR36 ${role} has no RH: no item, no access, and nothing is asked`, async ({ page }) => {
    const { api } = await open(page, role);
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    await expect(nav(page).getByRole("link", { name: "RH" })).toHaveCount(0);
    await page.goto(`/fr/rh/${F_SAMI}`);
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    expect([...new Set(api.calls.map((c) => c.path))].filter((p) => p.includes("staff"))).toEqual(
      [],
    );
  });
}

test("GES-06 A26 Employés: the columns, present and left, and a search that stays out of the address", async ({
  page,
}) => {
  const { fake } = await open(page, "hr");
  await expect(page.getByRole("columnheader")).toHaveText([
    "Nom",
    "Poste",
    "Statut",
    "Rôle du compte",
    "Entrée",
    "Dernier jour",
  ]);
  await expect(rows(page)).toHaveCount(2);
  await expect(row(page, "Nadia")).toContainText("Agent de commandes");
  await expect(row(page, "Sami")).toContainText("Indépendant");
  await expect(row(page, "Sami")).toContainText("Livreur");
  await expect(row(page, "Sami").getByRole("link")).toHaveAttribute("href", `/fr/rh/${F_SAMI}`);
  await button(page, "Partis").click();
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, "Hedi")).toContainText("Sans compte");
  await expect(row(page, "Hedi")).toContainText("30 sept. 2026");
  await button(page, "Présents").click();
  await page.getByRole("searchbox", { name: "Rechercher par nom" }).fill("sami");
  await expect(rows(page)).toHaveCount(1);
  expect(fake.state.calls.at(-1)!.query.get("q")).toBe("sami");
  await expect(page).toHaveURL(/\/fr\/rh$/);
  await page.getByRole("searchbox", { name: "Rechercher par nom" }).fill("zz");
  await expect(page.getByText("Aucun dossier à ce nom.")).toBeVisible();
});

test("GES-06 A26 a new file: what is missing, the account fills the name, and the file opens", async ({
  page,
}) => {
  const { fake } = await open(page, "hr");
  await button(page, "Ajouter un dossier").click();
  await button(page, "Ajouter").click();
  await expect(dialog(page)).toContainText("Indiquez le nom.");
  await expect(dialog(page)).toContainText("Choisissez le statut.");
  await expect(dialog(page)).toContainText("Indiquez la date.");
  expect(sent(fake, "POST")).toEqual([]);
  await dialog(page).getByRole("combobox", { name: "Compte (facultatif)" }).fill("lin");
  await page.getByRole("option", { name: /Lina Nouvelle/ }).click();
  await expect(dialog(page).getByRole("textbox", { name: "Nom complet" })).toHaveValue(
    "Lina Nouvelle",
  );
  await dialog(page).getByRole("combobox", { name: "Statut" }).selectOption("independent");
  await dialog(page).getByLabel("Date d'entrée").fill("2026-12-14");
  await button(page, "Ajouter").click();
  await expect(page).toHaveURL(new RegExp(`/fr/rh/${F_NEW}$`));
  expect(sent(fake, "POST")).toEqual([
    [
      "/v1/staff-files",
      {
        full_name: "Lina Nouvelle",
        account_id: A_LINA,
        job: null,
        status: "independent",
        hired_on: "2026-12-14",
      },
    ],
  ]);
});

for (const [status, name, reason, text] of [
  [409, "full_name", "sameFile", "Un dossier à ce nom et à cette date d'entrée existe déjà."],
  [409, "account_id", "accountHasFile", "Ce compte a déjà un dossier."],
  [422, "account_id", "accountNotFound", "Ce compte est introuvable ou fermé."],
] as const) {
  test(`GES-06 A26 a new file refused (${reason}) says so under its field`, async ({ page }) => {
    await open(page, "hr", "/fr/rh", {
      reply: (call) =>
        call.method === "POST"
          ? errorReply(status, "STATE_CONFLICT", [{ name, reason }])
          : undefined,
    });
    await button(page, "Ajouter un dossier").click();
    await dialog(page).getByRole("textbox", { name: "Nom complet" }).fill("Nour Test");
    await dialog(page).getByRole("combobox", { name: "Statut" }).selectOption("employee");
    await dialog(page).getByLabel("Date d'entrée").fill("2026-12-14");
    await button(page, "Ajouter").click();
    await expect(dialog(page)).toContainText(text);
    await expect(dialog(page).locator('[aria-invalid="true"]')).toBeFocused();
  });
}

test("GES-06 A26 the file: only what changed is sent, a departure that would cut entries is refused", async ({
  page,
}) => {
  let refuse = true;
  const { fake } = await open(page, "hr", `/fr/rh/${F_SAMI}`, {
    reply: (call) =>
      call.method === "PATCH" && refuse
        ? errorReply(409, "STATE_CONFLICT", [{ name: "left_on", reason: "entriesOutside" }])
        : undefined,
  });
  await button(page, "Enregistrer").click();
  await expect(page.getByText("Rien n'a changé.")).toBeVisible();
  const left = page.getByLabel("Dernier jour (si la personne part)");
  await left.fill("2025-01-01");
  await button(page, "Enregistrer").click();
  await expect(page.getByText("Le dernier jour est avant la date d'entrée.")).toBeVisible();
  expect(sent(fake, "PATCH")).toEqual([]);
  await left.fill("2026-12-10");
  await button(page, "Enregistrer").click();
  await expect(
    page.getByText("Des congés ou des pointages tomberaient hors de la période d'emploi."),
  ).toBeVisible();
  refuse = false;
  await button(page, "Enregistrer").click();
  await expect(page.getByRole("status").filter({ hasText: "Dossier enregistré." })).toBeFocused();
  expect(sent(fake, "PATCH").at(-1)).toEqual([
    `/v1/staff-files/${F_SAMI}`,
    { left_on: "2026-12-10" },
  ]);
  // RH does not read the drivers (DR19): no way to the driver page.
  await expect(page.getByRole("link", { name: "Ouvrir la fiche livreur" })).toHaveCount(0);
});

test("GES-06 A26 the file: after a lost answer it is read again first, so the old value typed back is sent", async ({
  page,
}) => {
  let lose = true;
  let down = false;
  const { fake } = await open(page, "hr", `/fr/rh/${F_SAMI}`, {
    reply: (call) => {
      if (call.method === "PATCH" && lose) {
        // applied, and the answer never arrives
        lose = false;
        Object.assign(
          fake.state.files.find((f) => f.id === F_SAMI)!,
          call.body,
        );
        return "abort";
      }
      return call.method === "GET" && down ? errorReply(503, "INTERNAL_ERROR") : undefined;
    },
  });
  const job = page.getByLabel("Poste (facultatif)");
  await job.fill("Livreur");
  await button(page, "Enregistrer").click();
  await expect(page.locator("main").getByRole("alert")).toHaveText(
    "Aucune réponse reçue : le dossier a peut-être été enregistré. Enregistrez à nouveau : il sera d'abord relu.",
  );
  await job.fill("Coursier");
  // meanwhile a colleague records the departure
  const kept = fake.state.files.find((f) => f.id === F_SAMI)!;
  kept.left_on = "2027-01-31";
  kept.status = "employee";
  down = true;
  await button(page, "Enregistrer").click();
  await expect(page.locator("main").getByRole("alert")).toHaveText(
    "Impossible de relire le dossier : rien n'a été envoyé. Réessayez.",
  );
  expect(sent(fake, "PATCH")).toHaveLength(1);
  down = false;
  await button(page, "Enregistrer").click();
  await expect(page.getByRole("status").filter({ hasText: "Dossier enregistré." })).toBeFocused();
  expect(sent(fake, "PATCH")).toEqual([
    [`/v1/staff-files/${F_SAMI}`, { job: "Livreur" }],
    // the colleague's changes are not sent back
    [`/v1/staff-files/${F_SAMI}`, { job: "Coursier" }],
  ]);
  await expect(page.getByLabel(/^Dernier jour/)).toHaveValue("2027-01-31");
});

test("GES-06 A26 the file: a save followed by a failed reading does not put the old value back", async ({
  page,
}) => {
  let down = false;
  const { fake } = await open(page, "hr", `/fr/rh/${F_SAMI}`, {
    reply: (call) =>
      call.method === "GET" && down ? errorReply(503, "INTERNAL_ERROR") : undefined,
  });
  // a colleague recorded the departure after the page was opened
  await expect(page.getByLabel("Poste (facultatif)")).toBeVisible();
  fake.state.files.find((f) => f.id === F_SAMI)!.left_on = "2027-01-31";
  const job = page.getByLabel("Poste (facultatif)");
  await job.fill("Livreur");
  down = true;
  await button(page, "Enregistrer").click();
  await expect(page.getByRole("status").filter({ hasText: "Dossier enregistré." })).toBeFocused();
  await job.fill("Coursier");
  await button(page, "Enregistrer").click();
  await expect.poll(() => sent(fake, "PATCH")).toHaveLength(2);
  expect(sent(fake, "PATCH")[1]).toEqual([`/v1/staff-files/${F_SAMI}`, { job: "Coursier" }]);
});

test("GES-06 A26 the file: one that is gone says so in its own words", async ({ page }) => {
  await open(page, "hr", `/fr/rh/${F_SAMI}`, {
    reply: (call) => (call.method === "PATCH" ? errorReply(404, "NOT_FOUND") : undefined),
  });
  await page.getByLabel("Poste (facultatif)").fill("Livreur");
  await button(page, "Enregistrer").click();
  await expect(page.locator("main").getByRole("alert")).toHaveText(
    "Ce dossier n'existe plus. Revenez à la liste des dossiers.",
  );
});

test("GES-06 A26 Pointage: a person with no clocking that month is still named and prefilled, never in the address", async ({
  page,
}) => {
  // neither the hours nor the clockings of October name the person
  await open(page, "hr", `/fr/rh?onglet=pointage&mois=2026-10&personne=${F_NADIA}`, {
    hours: [],
    shifts: [],
  });
  await expect(page.getByRole("heading", { name: "Pointages de Nadia Exemple" })).toBeVisible();
  await button(page, "Ajouter un pointage").click();
  await expect(person(page)).toHaveValue("Nadia Exemple");
  await expect(page).toHaveURL(new RegExp(`\\?onglet=pointage&mois=2026-10&personne=${F_NADIA}$`));
});

test("GES-06 A26 the file leads to its clockings and its documents; an unknown one is not found", async ({
  page,
}) => {
  await open(page, "hr", `/fr/rh/${F_NADIA}`);
  await expect(page.getByRole("link", { name: "Voir ses pointages" })).toHaveAttribute(
    "href",
    `/fr/rh?onglet=pointage&personne=${F_NADIA}`,
  );
  await expect(page.getByRole("link", { name: "Voir ses documents" })).toHaveAttribute(
    "href",
    `/fr/documents?vue=rh&personne=${F_NADIA}`,
  );
  await page.goto("/fr/rh/5a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b9999");
  await expect(page.locator("main h1")).toHaveText("Dossier introuvable");
});

test("GES-06 A26 Congés: the waiting ones first, then all, and a decision after a confirmation", async ({
  page,
}) => {
  const { fake } = await open(page, "hr", "/fr/rh?onglet=conges");
  await expect(rows(page)).toHaveCount(1);
  expect(
    fake.state.calls.find((c) => c.path === "/v1/staff-leaves")!.query.getAll("status"),
  ).toEqual(["requested"]);
  await button(page, "Tous").click();
  await expect(rows(page)).toHaveCount(3);
  await expect(row(page, "Maladie")).toContainText("par Rim RH");
  await expect(row(page, "Sans solde").getByRole("button")).toHaveCount(0);
  await expect(row(page, "Maladie").getByRole("button")).toHaveText(["Annuler"]);
  await page.getByRole("button", { name: "Accepter le congé de Nadia Exemple" }).click();
  await expect(dialog(page)).toContainText("Accepter ce congé ?");
  expect(sent(fake, "PATCH")).toEqual([]);
  await button(page, "Accepter le congé").click();
  await expect(page.getByRole("status").filter({ hasText: "Congé accepté." })).toBeFocused();
  expect(sent(fake, "PATCH")).toEqual([
    [`/v1/staff-leaves/${fake.state.leaves[0]!.id}`, { status: "approved" }],
  ]);
  // Nothing waits any more: no number on the tab.
  await expect(page.getByRole("tab")).toHaveText(["Employés", "Congés", "Pointage"]);
});

test("GES-06 A26 a leave already decided says so, and the list is read again on closing", async ({
  page,
}) => {
  const { fake } = await open(page, "hr", "/fr/rh?onglet=conges", {
    reply: (call) =>
      call.method === "PATCH"
        ? errorReply(409, "STATE_CONFLICT", [{ name: "status", reason: "alreadyDecided" }])
        : undefined,
  });
  await page.getByRole("button", { name: "Refuser le congé de Nadia Exemple" }).click();
  await expect(button(page, "Refuser le congé")).toHaveClass(/border-danger/);
  await button(page, "Refuser le congé").click();
  await expect(dialog(page)).toContainText("Ce congé a déjà été décidé.");
  const reads = () => fake.state.calls.filter((c) => c.path === "/v1/staff-leaves").length;
  const before = reads();
  await button(page, "Retour").click();
  await expect.poll(reads).toBeGreaterThan(before);
});

test("GES-06 A26 a new leave: the person, the days, and an overlap refused under the first day", async ({
  page,
}) => {
  let refuse = true;
  const { fake } = await open(page, "hr", "/fr/rh?onglet=conges", {
    reply: (call) =>
      call.method === "POST" && refuse
        ? errorReply(409, "STATE_CONFLICT", [{ name: "first_day", reason: "leaveOverlap" }])
        : undefined,
  });
  await button(page, "Ajouter un congé").click();
  await person(page).fill("sa");
  await page.getByRole("option", { name: /Sami Testeur/ }).click();
  await dialog(page).getByRole("combobox", { name: "Type de congé" }).selectOption("paid");
  await dialog(page).getByLabel("Premier jour").fill("2026-12-21");
  await dialog(page).getByLabel("Dernier jour").fill("2026-12-20");
  await button(page, "Ajouter").click();
  await expect(dialog(page)).toContainText("Le dernier jour est avant le premier.");
  await dialog(page).getByLabel("Dernier jour").fill("2026-12-23");
  await button(page, "Ajouter").click();
  await expect(dialog(page)).toContainText("Un autre congé, en attente ou accepté");
  refuse = false;
  await button(page, "Ajouter").click();
  await expect(page.getByRole("status").filter({ hasText: "Congé ajouté." })).toBeFocused();
  expect(sent(fake, "POST").at(-1)).toEqual([
    "/v1/staff-leaves",
    {
      staff_file_id: F_SAMI,
      kind: "paid",
      first_day: "2026-12-21",
      last_day: "2026-12-23",
      note: null,
    },
  ]);
  await expect(page).not.toHaveURL(/Sami/);
});

test("GES-06 A26 Pointage: the current Tunis month, the hours, Tunis times, and one person by id", async ({
  page,
}) => {
  const { fake } = await open(page, "hr", "/fr/rh?onglet=pointage");
  await expect(page.getByRole("combobox", { name: "Mois" })).toHaveValue("2026-12");
  await expect(hoursTable(page).locator("tbody tr").first()).toContainText("152 h 30");
  await expect(hoursTable(page).locator("tbody tr").nth(1)).toContainText("Toujours au travail");
  const monthReads = () =>
    fake.state.calls.filter((c) => c.path === "/v1/staff-shifts" && !c.query.has("open"));
  const query = monthReads()[0]!.query;
  expect([query.get("from"), query.get("to")]).toEqual(["2026-12-01", "2026-12-31"]);
  // 21:00 UTC to 05:00 UTC is 22 h 00 to 06 h 00 of Tunis, on the next day.
  const night = listTable(page).locator("tbody tr").nth(1);
  await expect(night).toContainText("16 déc. 2026");
  await expect(night).toContainText("22 h 00");
  await expect(night).toContainText("06 h 00");
  await expect(night).toContainText("17 déc. 2026");
  await expect(night).toContainText("8 h 00");
  await page.getByRole("button", { name: "Voir les pointages de Sami Testeur" }).click();
  await expect(page).toHaveURL(new RegExp(`\\?onglet=pointage&mois=2026-12&personne=${F_SAMI}$`));
  await expect(page.getByRole("heading", { name: "Pointages de Sami Testeur" })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Pointages du mois" }).locator("tbody tr"),
  ).toHaveCount(2);
  await button(page, "Voir tout le monde").click();
  await expect(page).not.toHaveURL(/personne/);
  await page.getByRole("combobox", { name: "Mois" }).selectOption("2026-11");
  await expect(page).toHaveURL(/mois=2026-11/);
  await expect.poll(() => monthReads().at(-1)!.query.get("to")).toBe("2026-11-30");
});

test("GES-06 A26 a night shift is added in Tunis time and sent in UTC; its refusals are under the fields", async ({
  page,
}) => {
  let refusal: [string, string] | null = ["started_at", "shiftOverlap"];
  const { fake } = await open(page, "hr", "/fr/rh?onglet=pointage", {
    reply: (call) =>
      call.method === "POST" && refusal
        ? errorReply(409, "STATE_CONFLICT", [{ name: refusal[0], reason: refusal[1] }])
        : undefined,
  });
  await button(page, "Ajouter un pointage").click();
  await person(page).fill("na");
  await page.getByRole("option", { name: /Nadia Exemple/ }).click();
  await expect(dialog(page).locator('input[name="day"]')).toHaveValue("2026-12-18");
  await expect(dialog(page).getByLabel("Jour de fin")).toHaveValue("2026-12-18");
  await dialog(page).locator('input[name="day"]').fill("2026-12-15");
  await dialog(page).getByLabel("Heure de début").fill("22:00");
  await dialog(page).getByLabel("Heure de fin").fill("06:00");
  await button(page, "Enregistrer").click();
  await expect(dialog(page)).toContainText("La fin doit être après le début.");
  await dialog(page).getByLabel("Jour de fin").fill("2026-12-16");
  await button(page, "Enregistrer").click();
  await expect(dialog(page)).toContainText("Ce pointage en chevauche un autre");
  refusal = null;
  await button(page, "Enregistrer").click();
  await expect(page.getByRole("status").filter({ hasText: "Pointage ajouté." })).toBeFocused();
  expect(sent(fake, "POST").at(-1)).toEqual([
    "/v1/staff-shifts",
    {
      staff_file_id: F_NADIA,
      started_at: "2026-12-15T21:00:00Z",
      ended_at: "2026-12-16T05:00:00Z",
    },
  ]);
});

test("GES-06 A26 the end of day of an open clocking, and a removal that says the row is kept", async ({
  page,
}) => {
  const { fake } = await open(page, "hr", "/fr/rh?onglet=pointage");
  await page.getByRole("button", { name: "Fin de journée de Sami Testeur" }).click();
  await expect(dialog(page).getByLabel("Jour de fin")).toHaveValue("2026-12-18");
  await dialog(page).getByLabel("Heure de fin").fill("15:15");
  await button(page, "Enregistrer").click();
  await expect(
    page.getByRole("status").filter({ hasText: "Fin de journée enregistrée." }),
  ).toBeFocused();
  expect(sent(fake, "PATCH")).toEqual([
    [`/v1/staff-shifts/${S_OPEN}`, { ended_at: "2026-12-18T14:15:00Z" }],
  ]);
  await page.getByRole("button", { name: "Retirer le pointage de Nadia Exemple" }).click();
  await expect(dialog(page)).toContainText("La ligne reste dans l'historique.");
  await expect(dialog(page)).toContainText("retirez-le, puis ajoutez le bon pointage");
  await expect(button(page, "Retirer le pointage")).toHaveClass(/border-danger/);
  await button(page, "Retirer le pointage").click();
  await expect(page.getByRole("status").filter({ hasText: "Pointage retiré." })).toBeFocused();
  await expect(listTable(page).locator("tbody tr")).toHaveCount(2);
});

test("GES-06 A26 clockings left open before the month shown are listed above the hours and can be closed", async ({
  page,
}) => {
  const { fake } = await open(page, "hr", "/fr/rh?onglet=pointage", {
    shifts: [...SHIFTS, FORGOTTEN],
  });
  const card = page.getByRole("region", { name: "Toujours ouverts depuis un mois précédent" });
  await expect(card.first().locator("tbody tr")).toHaveCount(1);
  await expect(card.first()).toContainText("20 nov. 2026");
  const asked = fake.state.calls.find((c) => c.query.get("open") === "true")!.query;
  expect([asked.get("from"), asked.get("to"), asked.get("staff_file_id")]).toEqual([
    "2025-12-01",
    "2026-11-30",
    null,
  ]);
  // above the hours
  const headings = await page.locator("main h2").allTextContents();
  expect(headings[0]).toBe("Toujours ouverts depuis un mois précédent");
  await page.getByRole("button", { name: "Fin de journée de Nadia Exemple" }).first().click();
  await expect(dialog(page).getByLabel("Jour de fin")).toHaveValue("2026-11-20");
  await dialog(page).getByLabel("Heure de fin").fill("16:00");
  await button(page, "Enregistrer").click();
  await expect(
    page.getByRole("status").filter({ hasText: "Fin de journée enregistrée." }),
  ).toBeFocused();
  await expect(card).toHaveCount(0);
});

test("GES-06 A26 a clocking left open is offered for one person, and may be removed; the direction only reads it", async ({
  page,
}) => {
  const { fake } = await open(page, "hr", `/fr/rh?onglet=pointage&personne=${F_NADIA}`, {
    shifts: [...SHIFTS, FORGOTTEN],
  });
  const title = "Toujours ouverts depuis un mois précédent";
  const card = page.getByRole("region", { name: title });
  await expect(card.first().locator("tbody tr")).toHaveCount(1);
  expect(
    fake.state.calls.find((c) => c.query.get("open") === "true")!.query.get("staff_file_id"),
  ).toBe(F_NADIA);
  await card.first().getByRole("button", { name: "Retirer le pointage de Nadia Exemple" }).click();
  await button(page, "Retirer le pointage").click();
  await expect(card).toHaveCount(0);
});

test("GES-06 A26 the direction sees a clocking left open and is offered no action", async ({
  page,
}) => {
  await open(page, "management", "/fr/rh?onglet=pointage", { shifts: [...SHIFTS, FORGOTTEN] });
  const card = page.getByRole("region", { name: "Toujours ouverts depuis un mois précédent" });
  await expect(card.first().locator("tbody tr")).toHaveCount(1);
  await expect(card.first().getByRole("button")).toHaveCount(0);
});

test("GES-06 A26 a lost answer: it may be saved, and the list is read again on closing", async ({
  page,
}) => {
  const { fake } = await open(page, "hr", "/fr/rh?onglet=pointage", {
    reply: (call) => (call.method === "DELETE" ? "abort" : undefined),
  });
  await page.getByRole("button", { name: "Retirer le pointage de Nadia Exemple" }).click();
  await button(page, "Retirer le pointage").click();
  await expect(dialog(page)).toContainText("l'enregistrement a peut-être été fait");
  const reads = () => fake.state.calls.filter((c) => c.path === "/v1/staff-hours").length;
  const before = reads();
  await button(page, "Retour").click();
  await expect.poll(reads).toBeGreaterThan(before);
});

test("GES-06 A26 the files that do not answer can be asked again", async ({ page }) => {
  let down = true;
  await open(page, "hr", "/fr/rh", {
    files: FILES.filter((f) => f.id !== F_HEDI),
    reply: () => (down ? errorReply(503, "INTERNAL_ERROR") : undefined),
  });
  await expect(page.locator("main").getByRole("alert")).toContainText(
    "Impossible de charger les données.",
  );
  down = false;
  await button(page, "Réessayer").click();
  await expect(rows(page)).toHaveCount(2);
});
