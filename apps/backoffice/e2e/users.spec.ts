import { expect, test, type Page } from "@playwright/test";
import frCatalog from "@fastgo/i18n/fr";
import { LOCALES, VIEWPORTS, checkPage, cutAfterWrite, fakeApi, me } from "./helpers";
import { usersApi } from "./users-fixtures";

// ADM7 (A31), DR33 DR34 CC3, against a stateful fake /v1 (users-fixtures.ts).

async function open(page: Page, role: string, path = "/fr/utilisateurs") {
  const users = usersApi();
  const api = await fakeApi(page, { me: me(role), handlers: [users.handler] });
  await page.goto(path);
  return { api, users };
}
const row = (page: Page, name: string) =>
  page.getByRole("tabpanel").locator("tr").filter({ hasText: name });
const usersCalls = (api: { calls: { path: string }[] }) =>
  api.calls.filter((c) => c.path.startsWith("/v1/users") || c.path.startsWith("/v1/role-changes"));

test("DR33: the admin sees the three tabs, the accounts and the invite button", async ({
  page,
}) => {
  await open(page, "admin");
  await expect(page.getByRole("tab")).toHaveText([
    "Utilisateurs",
    "Demandes de rôle",
    "Matrice des droits",
  ]);
  await expect(page.getByRole("button", { name: "Inviter", exact: true })).toBeVisible();
  await expect(row(page, "Nadia B.")).toContainText("Il y a 5 min");
  await expect(row(page, "Sana G.")).toContainText("Jamais");
  await expect(row(page, "Sana G.")).toContainText("Bloquée");
  await expect(row(page, "Omar L.")).toContainText("À configurer");
  await expect(row(page, "Hana T.")).toContainText("À valider");
  await expect(row(page, "Hana T.")).not.toContainText("Demandé");
  await expect(page.getByRole("button", { name: "Relancer", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Relancer l'invitation/ })).toHaveCount(1);
});

test("DR33: management has no accounts tab and never calls /v1/users", async ({ page }) => {
  const { api } = await open(page, "management", "/fr/utilisateurs?onglet=utilisateurs");
  await expect(page.getByRole("tab")).toHaveText(["Demandes de rôle", "Matrice des droits"]);
  await expect(row(page, "Hana T.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Inviter" })).toHaveCount(0);
  expect(api.calls.filter((c) => c.path.startsWith("/v1/users"))).toEqual([]);
});

for (const role of [
  "operations",
  "agent",
  "logistics",
  "customer_service",
  "accountant",
  "cashier",
])
  test(`DR33: the ${role} gets "Accès refusé" and nothing is called`, async ({ page }) => {
    const { api } = await open(page, role);
    await expect(page.locator("main h1")).toHaveText("Accès refusé");
    expect(usersCalls(api)).toEqual([]);
  });

test("DR33: the status chips are in the address", async ({ page }) => {
  const { api } = await open(page, "admin");
  await page.getByRole("button", { name: "Invités" }).click();
  await expect(page).toHaveURL(/statut=invited/);
  await expect(row(page, "Omar L.")).toBeVisible();
  await expect(row(page, "Sana G.")).toHaveCount(0);
  expect(api.calls.some((c) => c.search === "?status=invited")).toBe(true);
});

test("DR33: invite reads the answer, and an e-mail already used is said on the field", async ({
  page,
}) => {
  const { api } = await open(page, "admin");
  await expect(row(page, "Nadia B.")).toBeVisible();
  const invite = async (name: string, email: string, role: string) => {
    await page.getByRole("button", { name: "Inviter", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Inviter un utilisateur" });
    await dialog.getByRole("textbox", { name: "Nom" }).fill(name);
    await dialog.getByRole("textbox", { name: "E-mail professionnel" }).fill(email);
    await dialog.getByRole("combobox", { name: "Rôle" }).selectOption(role);
    return dialog;
  };
  let dialog = await invite("Rim K.", "nadia@fastgo.example", "agent");
  await dialog.getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(dialog).toContainText("Un compte existe déjà avec cet e-mail.");
  await dialog.getByRole("textbox", { name: "E-mail professionnel" }).fill("rim@fastgo.example");
  await dialog.getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Invitation envoyée.", { exact: true })).toBeVisible();
  await expect(row(page, "Rim K.")).toContainText("Invité");
  expect(api.calls.filter((c) => c.method === "POST").at(-1)!.body).toEqual({
    name: "Rim K.",
    email: "rim@fastgo.example",
    role: "agent",
    locale: "fr",
  });
  dialog = await invite("Ali M.", "ali@fastgo.example", "accountant");
  await expect(dialog).toContainText("la Direction doit d'abord valider");
  await dialog.getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(page.getByText("La Direction doit valider le rôle avant")).toBeVisible();
});

test("DR33: a lost answer says that the invitation may be made, and the list shows it once closed", async ({
  page,
}) => {
  const { users } = await open(page, "admin");
  await cutAfterWrite(page, users, /\/v1\/users$/);
  await page.getByRole("button", { name: "Inviter", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Inviter un utilisateur" });
  await dialog.getByRole("textbox", { name: "Nom" }).fill("Rim K.");
  await dialog.getByRole("textbox", { name: "E-mail professionnel" }).fill("rim@fastgo.example");
  await dialog.getByRole("combobox", { name: "Rôle" }).selectOption("agent");
  await dialog.getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(frCatalog.backoffice.hr.failures.unsure);
  // Sent again all the same: refused, no second account.
  await dialog.getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(dialog).toContainText("Un compte existe déjà avec cet e-mail.");
  // Another e-mail typed clears that message, not the need to read the list again.
  await dialog.getByRole("textbox", { name: "E-mail professionnel" }).fill("rim.k@fastgo.example");
  await expect(dialog).not.toContainText("Un compte existe déjà avec cet e-mail.");
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await expect(row(page, "Rim K.")).toHaveCount(1);
});

test("DR33: manage sends only what changed, and access is removed after a second confirmation", async ({
  page,
}) => {
  const { api } = await open(page, "admin");
  const patches = () => api.calls.filter((c) => c.method === "PATCH").map((c) => c.body);
  const manage = async (name: string) => {
    await page.getByRole("button", { name: `Gérer ${name}` }).click();
    return page.getByRole("dialog", { name: "Gérer un utilisateur" });
  };
  let dialog = await manage("Sana G.");
  await dialog.getByRole("button", { name: "Enregistrer" }).click();
  await expect(dialog).toBeHidden();
  expect(patches()).toEqual([]);
  dialog = await manage("Sana G.");
  await dialog.getByRole("combobox", { name: "Rôle" }).selectOption("logistics");
  await dialog.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByText("Rôle modifié.")).toBeVisible();
  dialog = await manage("Sana G.");
  await dialog.getByRole("button", { name: "Retirer l'accès" }).click();
  expect(patches()).toEqual([{ role: "logistics" }]);
  await expect(dialog).toContainText("Sana G. ne pourra plus se connecter");
  await dialog.getByRole("button", { name: "Confirmer le retrait" }).click();
  await expect(page.getByText("Accès retiré.")).toBeVisible();
  expect(patches().at(-1)).toEqual({ active: false });
  await expect(row(page, "Sana G.")).toContainText("Désactivé");
  dialog = await manage("Sana G.");
  await dialog.getByRole("button", { name: "Rendre l'accès" }).click();
  await expect(page.getByText("Accès rendu.")).toBeVisible();
  dialog = await manage("Nadia B.");
  await expect(dialog.getByRole("combobox", { name: "Rôle" })).toBeDisabled();
  await expect(dialog).toContainText("C'est votre compte");
  await expect(dialog.getByRole("button", { name: "Retirer l'accès" })).toHaveCount(0);
});

test("DR33 DR34: a waiting request shows on the account and the admin cancels it with the role already held", async ({
  page,
}) => {
  const { api } = await open(page, "admin");
  await page.getByRole("button", { name: "Gérer Sana G." }).click();
  const dialog = page.getByRole("dialog", { name: "Gérer un utilisateur" });
  await expect(dialog.getByRole("button", { name: "Annuler la demande" })).toHaveCount(0);
  await dialog.getByRole("combobox", { name: "Rôle" }).selectOption("accountant");
  await dialog.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByText("La Direction doit valider le rôle.")).toBeVisible();
  await expect(row(page, "Sana G.")).toContainText("Demandé : Comptable");
  await page.getByRole("button", { name: "Gérer Sana G." }).click();
  await expect(dialog).toContainText("Demande en attente : Comptable");
  await dialog.getByRole("button", { name: "Annuler la demande" }).click();
  await expect(page.getByText("Demande annulée. Le rôle ne change pas.")).toBeVisible();
  await expect(row(page, "Sana G.")).not.toContainText("Demandé");
  expect(api.calls.filter((c) => c.method === "PATCH").at(-1)?.body).toEqual({ role: "agent" });
});

test("CC3: canceling a request that Direction has just approved asks for nothing new", async ({
  page,
}) => {
  const { api, users } = await open(page, "admin");
  const sana = users.state.users[1]!;
  sana.pending_role_change = users.change({ user_id: sana.id, role_before: "agent" });
  users.state.changes = [users.change({ user_id: sana.id, role_before: "agent" })];
  await page.reload();
  await page.getByRole("button", { name: "Gérer Sana G." }).click();
  const dialog = page.getByRole("dialog", { name: "Gérer un utilisateur" });
  await expect(dialog).toContainText("Demande en attente : Comptable");
  Object.assign(users.state.changes[0]!, { status: "approved" });
  Object.assign(sana, { role: "accountant", pending_role_change: null });
  await dialog.getByRole("button", { name: "Annuler la demande" }).click();
  await expect(dialog).toContainText("Cette demande n'est plus en attente.");
  expect(api.calls.filter((c) => c.method === "PATCH")).toEqual([]);
  await dialog.getByRole("button", { name: "Fermer" }).click();
  await expect(row(page, "Sana G.")).toContainText("Comptable");
});

test("DR33: an emptied name is said, and a canceled invitation keeps nothing", async ({ page }) => {
  const { api } = await open(page, "admin");
  await page.getByRole("button", { name: "Gérer Sana G." }).click();
  const manage = page.getByRole("dialog", { name: "Gérer un utilisateur" });
  await manage.getByRole("textbox", { name: "Nom" }).fill(" ");
  await manage.getByRole("button", { name: "Enregistrer" }).click();
  await expect(manage).toContainText("Saisissez le nom.");
  await manage.getByRole("button", { name: "Fermer" }).click();
  const invite = page.getByRole("dialog", { name: "Inviter un utilisateur" });
  await page.getByRole("button", { name: "Inviter", exact: true }).click();
  await invite.getByRole("textbox", { name: "Nom" }).fill("Rim K.");
  await invite.getByRole("button", { name: "Annuler" }).click();
  await page.getByRole("button", { name: "Inviter", exact: true }).click();
  await expect(invite.getByRole("textbox", { name: "Nom" })).toHaveValue("");
  expect(api.calls.filter((c) => c.method !== "GET")).toEqual([]);
});

test("DR33: a refusal says why and the list is read again on close; Relancer sends", async ({
  page,
}) => {
  const users = usersApi();
  const api = await fakeApi(page, {
    me: me("admin"),
    handlers: [
      (call) =>
        call.method === "PATCH"
          ? users.refusal(409, "STATE_CONFLICT", "active", "lastManagement")
          : users.handler(call),
    ],
  });
  await page.goto("/fr/utilisateurs");
  await page.getByRole("button", { name: "Gérer Sana G." }).click();
  const dialog = page.getByRole("dialog", { name: "Gérer un utilisateur" });
  await dialog.getByRole("button", { name: "Retirer l'accès" }).click();
  await dialog.getByRole("button", { name: "Confirmer le retrait" }).click();
  await expect(dialog).toContainText("C'est le seul compte Direction actif qui peut se connecter.");
  await expect(dialog).not.toContainText("SERVER TEXT");
  const reads = () => api.calls.filter((c) => c.method === "GET" && c.path === "/v1/users").length;
  const before = reads();
  await page.keyboard.press("Escape");
  await expect.poll(reads).toBe(before + 1);
  await page.getByRole("button", { name: "Relancer l'invitation de Omar L." }).click();
  await expect(page.getByText("Invitation envoyée de nouveau.")).toBeVisible();
});

test("DR34 CC3: the admin reads the requests and has no button to approve", async ({ page }) => {
  await open(page, "admin", "/fr/utilisateurs?onglet=demandes");
  await expect(row(page, "Hana T.")).toContainText("Aucun → Comptable");
  await expect(row(page, "Hana T.")).toContainText("Ouvre l'accès");
  await expect(row(page, "Hana T.")).toContainText("Nadia B.");
  await expect(page.getByRole("button", { name: /^Valider le rôle/ })).toHaveCount(0);
});

test("DR34 CC3: management approves after a confirmation, a retry keeps the key", async ({
  page,
}) => {
  const users = usersApi();
  let cut = true;
  const api = await fakeApi(page, {
    me: me("management"),
    handlers: [
      (call) => {
        if (call.path.endsWith("/approve") && cut) {
          cut = false;
          return "abort";
        }
        return users.handler(call);
      },
    ],
  });
  await page.goto("/fr/utilisateurs");
  await page.getByRole("button", { name: "Valider le rôle de Hana T." }).click();
  const dialog = page.getByRole("dialog", { name: "Valider le rôle" });
  await expect(dialog).toContainText("hana@fastgo.example");
  await expect(dialog).toContainText("ouvre aussi l'accès");
  await dialog.getByRole("button", { name: "Valider le rôle" }).click();
  await expect(dialog).toContainText("Le service ne répond pas");
  await dialog.getByRole("button", { name: "Valider le rôle" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("Rôle validé.")).toBeVisible();
  const keys = api.calls
    .filter((c) => c.path.endsWith("/approve"))
    .map((c) => c.headers["idempotency-key"]);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
});

test("DR34: management refuses a role request after a confirmation", async ({ page }) => {
  const users = usersApi();
  const api = await fakeApi(page, { me: me("management"), handlers: [users.handler] });
  await page.goto("/fr/utilisateurs");
  await page.getByRole("button", { name: "Refuser le rôle de Hana T." }).click();
  const dialog = page.getByRole("dialog", { name: "Refuser le rôle" });
  await dialog.getByRole("button", { name: "Refuser le rôle" }).click();
  await expect(page.getByText("Demande refusée.")).toBeVisible();
  const sent = api.calls.filter((c) => c.path.endsWith("/refuse"));
  expect(sent).toHaveLength(1);
  expect(sent[0]!.headers["idempotency-key"]).toBeTruthy();
});

test("DR34 CC3: the requester and the person get the reason, not a button", async ({ page }) => {
  const users = usersApi();
  users.state.changes = [
    users.change({ requested_by: "acc-management", requested_by_name: null }),
    users.change({ id: "c2", user_id: "acc-management", user_name: "Karim S." }),
  ];
  await fakeApi(page, { me: me("management"), handlers: [users.handler] });
  await page.goto("/fr/utilisateurs");
  await expect(row(page, "Hana T.")).toContainText("Votre demande");
  await expect(row(page, "Hana T.")).toContainText("Nom non disponible");
  await expect(row(page, "Karim S.")).toContainText("Cette demande vous concerne");
  await expect(page.getByRole("button", { name: /^Valider le rôle/ })).toHaveCount(0);
});

test("DR34: the matrix has 36 rows and 9 columns, read only, each letter with its meaning", async ({
  page,
}) => {
  await open(page, "admin", "/fr/utilisateurs?onglet=matrice");
  const table = page.getByRole("region", { name: "Matrice des droits par rôle" });
  await expect(table.locator("tbody tr")).toHaveCount(36);
  await expect(table.locator("thead th")).toHaveCount(10);
  const dr33 = table.locator('tr[data-right="DR33"]');
  await expect(dr33).toContainText("Créer des comptes et attribuer des rôles");
  await expect(dr33.locator("td").nth(7)).toContainText("Gère");
});

for (const locale of LOCALES)
  for (const viewport of VIEWPORTS)
    test(`DR33: A31 passes checkPage in ${locale.code} at ${viewport.width}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await open(page, "admin", `/${locale.code}/utilisateurs`);
      await expect(page.locator("main tr[data-user]").first()).toBeVisible();
      await checkPage(page, locale);
      await page.getByRole("tab").nth(1).click();
      await expect(page.locator("main tr[data-change]")).toBeVisible();
      await checkPage(page, locale);
      await page.getByRole("tab").nth(2).click();
      await expect(page.locator('tr[data-right="DR36"]')).toBeVisible();
      await checkPage(page, locale);
    });

test("BO-01 the e-mail label of a card at 360 px in Arabic stays in one piece", async ({
  page,
}) => {
  await page.setViewportSize(VIEWPORTS[1]);
  await open(page, "admin", "/ar/utilisateurs");
  const label = page.locator("tbody tr").first().getByText("البريد الإلكتروني");
  await expect(label).toBeVisible();
  expect(await label.evaluate((e) => getComputedStyle(e).wordBreak)).toBe("normal");
});

for (const [locale, invite, manage, approve] of [
  [LOCALES[0], "Inviter", "Gérer Sana G.", "Valider le rôle de Hana T."],
  [LOCALES[2], "Invite", "Manage Sana G.", "Approve the role of Hana T."],
] as const) {
  test(`DR33 DR34: the dialogs pass checkPage in ${locale.code} at 360`, async ({ page }) => {
    await page.setViewportSize(VIEWPORTS[1]);
    await open(page, "admin", `/${locale.code}/utilisateurs`);
    await page.getByRole("button", { name: invite, exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await checkPage(page, locale);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: manage }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await checkPage(page, locale);
    const other = await page.context().newPage();
    await open(other, "management", `/${locale.code}/utilisateurs`);
    await other.getByRole("button", { name: approve }).click();
    await expect(other.getByRole("dialog")).toBeVisible();
    await checkPage(other, locale);
  });
}
