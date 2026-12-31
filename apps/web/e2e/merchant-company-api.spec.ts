import { type Page, type Route } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { expect, test } from "./contract";
import { NOTIFICATIONS, apiError, uuid } from "./contract-fixtures";
import { LOCALES, VIEWPORTS, checkPage } from "./helpers";

/**
 * PRO-01: /pro/entreprise on the API adapter. Every /v1 call is answered here with page.route: no
 * API runs. Fake names and amounts.
 */

type S = components["schemas"];
type Reply = { status: number; body?: unknown } | "abort";

const COMPANY_ID = uuid(1);
const COMPANY: S["Company"] = {
  id: COMPANY_ID,
  legal_name: "Boutique Test SARL",
  tax_number: "1234567A/M/000",
  billing_address: "5 rue Exemple, Tunis",
  status: "active",
  created_at: "2025-03-01T10:00:00Z",
};

const contract = (status: "draft" | "approved"): S["Contract"] => ({
  id: uuid(status === "approved" ? 2 : 3),
  company_id: COMPANY_ID,
  company_name: COMPANY.legal_name,
  status,
  // Different figures, so that a draft's terms on the page would be seen.
  credit_limit_millimes: status === "approved" ? 1_500_000 : 7_777_000,
  payment_terms_days: status === "approved" ? 30 : 77,
  cod_cycle: "weekly",
  created_by: uuid(9),
  created_at: "2025-04-01T10:00:00Z",
  approved_by: status === "approved" ? uuid(8) : null,
  approved_at: status === "approved" ? "2025-04-02T10:00:00Z" : null,
  ended_at: null,
});

const member = (n: number): S["TeamMember"] => ({
  account_id: uuid(100 + n),
  status: "member",
  name: `Membre ${n}`,
  phone: `+2162000001${n}`,
  email: null,
  role: n === 1 ? "admin" : "user",
  password_set: true,
  joined_at: "2026-01-01T09:00:00Z",
  expires_at: null,
});
const point = {
  id: uuid(201),
  label: "Dépôt",
  text: "5 Rue A, Tunis",
  landmark: "Portail",
  pin: null,
  is_default: false,
};

type Options = {
  company?: S["Company"];
  contracts?: S["Contract"][];
  role?: "admin" | "user";
};

async function fakeApi(
  page: Page,
  { company = COMPANY, contracts = [contract("approved")], role = "admin" }: Options = {},
) {
  const state = {
    next: new Map<string, Reply[]>(),
    calls: [] as { method: string; path: string; search: URLSearchParams; body: unknown }[],
  };
  let current = company;
  await page.addInitScript(
    (session) => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem("fg.mock.session", JSON.stringify(session));
    },
    {
      accountId: COMPANY_ID,
      userId: uuid(101),
      role,
      kind: "merchant",
      contract: "validated",
      phoneVerified: true,
      maskedPhone: "+216 20 ••• 011",
    },
  );

  const answer = (path: string, search: URLSearchParams): Exclude<Reply, "abort"> => {
    const ok = (body: unknown) => ({ status: 200, body });
    if (path === "/v1/me")
      return ok({
        account_id: COMPANY_ID,
        user_id: uuid(101),
        kind: "merchant",
        role,
        contract: "validated",
        phone_verified: true,
        email_verified: false,
        password_set: true,
        name: "Membre Test",
        phone: "+21620000011",
        email: null,
        google: false,
        locale: "fr",
        notifications: NOTIFICATIONS,
        suspended: false,
      });
    if (path === "/v1/me/company") return ok(current);
    // H5, as the API: the contracts are the admins'.
    if (path === "/v1/contracts" && role === "user") return { status: 403, body: apiError(403) };
    if (path === "/v1/contracts") {
      const status = search.getAll("status");
      return ok({ items: contracts.filter((c) => status.includes(c.status)), next_cursor: null });
    }
    if (path === "/v1/me/team") return ok([member(1), member(2), member(3)]);
    if (path === "/v1/me/pickup-points") return ok([point]);
    return { status: 501 };
  };

  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const body: unknown = request.postData() ? request.postDataJSON() : undefined;
    state.calls.push({ method, path: url.pathname, search: url.searchParams, body });
    const planned = state.next.get(`${method} ${url.pathname}`)?.shift();
    if (planned === "abort") return route.abort("failed");
    if (!planned && method === "PATCH" && url.pathname === "/v1/me/company") {
      current = { ...current, ...(body as S["CompanyIdentityUpdate"]) };
    }
    const reply = (planned ?? answer(url.pathname, url.searchParams)) as Exclude<Reply, "abort">;
    return route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
    });
  });

  return {
    state,
    patches: () => state.calls.filter((c) => c.method === "PATCH").map((c) => c.body),
  };
}

const main = (page: Page) => page.getByRole("main");
const card = (page: Page, name: "legal" | "contract" | "team" | "points") =>
  main(page).locator(`[data-company="${name}"]`);

test("PRO-01: the legal information, the validated contract, the team and the pickup points", async ({
  page,
}) => {
  await fakeApi(page);
  await page.goto("/fr/pro/entreprise");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Mon entreprise");
  await expect(card(page, "legal")).toContainText("Boutique Test SARL");
  await expect(card(page, "legal")).toContainText("1234567A/M/000");
  await expect(card(page, "legal")).toContainText("1er mars 2025");
  await expect(card(page, "legal").getByRole("link", { name: /Apex Delivery/ })).toHaveAttribute(
    "href",
    "/fr/contact",
  );
  await expect(card(page, "legal")).toContainText("5 rue Exemple, Tunis");
  await expect(card(page, "legal")).toContainText("Pour corriger la raison sociale");
  // Nothing to type or to send until "Modifier".
  await expect(main(page).locator("input, textarea, form")).toHaveCount(0);
  await expect(card(page, "contract")).toContainText("Validé");
  await expect(card(page, "contract")).toContainText("30 jours");
  await expect(card(page, "contract")).toContainText(/1[\s ]?500,000\sTND/);
  await expect(card(page, "contract")).toContainText("mardi");
  await expect(card(page, "contract")).toContainText("2 avril 2025");
  await expect(card(page, "contract").getByRole("link")).toHaveAttribute("href", "/fr/pro/releves");
  await expect(card(page, "team")).toContainText("3");
  await expect(card(page, "team").getByRole("link")).toHaveAttribute("href", "/fr/pro/equipe");
  await expect(card(page, "points")).toContainText("1");
  await expect(card(page, "points").getByRole("link")).toHaveAttribute("href", "/fr/pro/points");
  await expect(
    page.getByRole("navigation").getByRole("link", { name: "Mon entreprise" }),
  ).toHaveAttribute("aria-current", "page");
});

test("PRO-01: a company without a tax number says it is not provided", async ({ page }) => {
  await fakeApi(page, { company: { ...COMPANY, tax_number: null } });
  await page.goto("/fr/pro/entreprise");
  await expect(card(page, "legal")).toContainText("Non renseigné");
  await expect(card(page, "legal")).not.toContainText("Vos factures ne porteront");
});

test("PRO-01 FIN-01: with neither value, a hint says the invoices will not carry them", async ({
  page,
}) => {
  await fakeApi(page, { company: { ...COMPANY, tax_number: null, billing_address: null } });
  await page.goto("/fr/pro/entreprise");
  await expect(card(page, "legal")).toContainText(
    "Vos factures ne porteront ni matricule fiscal ni adresse de facturation.",
  );
});

const openForm = async (page: Page) => {
  await page.goto("/fr/pro/entreprise");
  await card(page, "legal").getByRole("button", { name: "Modifier" }).click();
};
const tax = (page: Page) => card(page, "legal").locator('input[name="taxNumber"]');
const address = (page: Page) => card(page, "legal").locator('input[name="billingAddress"]');
const save = (page: Page) => card(page, "legal").getByRole("button", { name: "Enregistrer" });

test("PRO-01 FIN-01 R602: only the changed field is sent, and the card shows the answer", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await openForm(page);
  await expect(tax(page)).toBeFocused();
  await expect(tax(page)).toHaveValue("1234567A/M/000");
  // The value is in the input only, not shown a second time above it.
  await expect(card(page, "legal").locator("dl")).not.toContainText("1234567A/M/000");
  await expect(card(page, "legal")).toContainText(
    "Les factures déjà émises restent telles quelles.",
  );
  await address(page).fill("  8 rue Nouvelle, Sfax  ");
  await save(page).click();
  await expect(card(page, "legal").getByRole("status")).toHaveText("Informations enregistrées.");
  await expect(card(page, "legal")).toContainText("8 rue Nouvelle, Sfax");
  await expect(card(page, "legal").locator("form")).toHaveCount(0);
  await expect(card(page, "legal").getByRole("button", { name: "Modifier" })).toBeFocused();
  expect(api.patches()).toEqual([{ billing_address: "8 rue Nouvelle, Sfax" }]);
});

test("PRO-01: an emptied field is removed with null", async ({ page }) => {
  const api = await fakeApi(page);
  await openForm(page);
  await tax(page).fill("   ");
  await save(page).click();
  await expect(card(page, "legal")).toContainText("Non renseigné");
  expect(api.patches()).toEqual([{ tax_number: null }]);
});

test("PRO-01: nothing changed, or Annuler, closes the form without a call", async ({ page }) => {
  const api = await fakeApi(page);
  await openForm(page);
  await save(page).click();
  await expect(card(page, "legal").locator("form")).toHaveCount(0);
  await card(page, "legal").getByRole("button", { name: "Modifier" }).click();
  await address(page).fill("Autre");
  await card(page, "legal").getByRole("button", { name: "Annuler" }).click();
  await expect(card(page, "legal").getByRole("button", { name: "Modifier" })).toBeFocused();
  await expect(card(page, "legal")).toContainText("5 rue Exemple, Tunis");
  expect(api.patches()).toEqual([]);
});

test("PRO-01: an invalid tax number is said on the field and nothing is sent", async ({ page }) => {
  const api = await fakeApi(page);
  await openForm(page);
  await tax(page).fill("ABC");
  await address(page).focus();
  await save(page).click();
  await expect(tax(page)).toHaveAttribute("aria-invalid", "true");
  await expect(tax(page)).toBeFocused();
  await expect(card(page, "legal")).toContainText("Matricule fiscal invalide");
  expect(api.patches()).toEqual([]);
});

for (const [field, message, input] of [
  ["tax_number", "Matricule fiscal invalide", tax],
  ["billing_address", "Adresse de facturation invalide.", address],
] as const) {
  test(`PRO-01: a server refusal of ${field} is said on its field`, async ({ page }) => {
    const api = await fakeApi(page);
    api.state.next.set("PATCH /v1/me/company", [
      { status: 400, body: apiError(400, [{ name: field, reason: "invalid" }]) },
    ]);
    await openForm(page);
    await input(page).fill("123");
    await save(page).click();
    await expect(input(page)).toHaveAttribute("aria-invalid", "true");
    await expect(input(page)).toBeFocused();
    await expect(card(page, "legal")).toContainText(message);
    await expect(input(page)).toHaveValue("123");
  });
}

test("PRO-01: a lost answer keeps the form filled, and a retry saves", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.next.set("PATCH /v1/me/company", ["abort"]);
  await openForm(page);
  await address(page).fill("8 rue Nouvelle, Sfax");
  await save(page).click();
  await expect(card(page, "legal").getByRole("alert")).toContainText("L'enregistrement a échoué");
  await expect(address(page)).toHaveValue("8 rue Nouvelle, Sfax");
  await save(page).click();
  await expect(card(page, "legal").getByRole("status")).toHaveText("Informations enregistrées.");
  expect(api.patches()).toHaveLength(2);
});

test("PRO-01: a closed company account is said, the form stays", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.next.set("PATCH /v1/me/company", [
    { status: 409, body: apiError(409, [{ name: "id", reason: "closed" }]) },
  ]);
  await openForm(page);
  await address(page).fill("Autre");
  await save(page).click();
  await expect(card(page, "legal").getByRole("alert")).toContainText("est fermé");
});

test("PRO-01 EX12: a 403 on save says access is refused and closes the form", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.next.set("PATCH /v1/me/company", [{ status: 403, body: apiError(403) }]);
  await openForm(page);
  await address(page).fill("Autre");
  await save(page).click();
  await expect(card(page, "legal").getByRole("alert")).toContainText("Vous n'avez pas le droit");
  await expect(card(page, "legal").locator("form")).toHaveCount(0);
});

test("PRO-01 R104: a draft contract is waiting and none of its terms show", async ({ page }) => {
  await fakeApi(page, { contracts: [contract("draft")] });
  await page.goto("/fr/pro/entreprise");
  await expect(card(page, "contract")).toContainText("En attente de validation");
  await expect(card(page, "contract")).toContainText(
    "une fois le contrat validé par Apex Delivery",
  );
  await expect(card(page, "contract")).not.toContainText("77");
  await expect(card(page, "contract")).not.toContainText("TND");
});

test("PRO-01 R104: with no contract the page says so", async ({ page }) => {
  await fakeApi(page, { contracts: [] });
  await page.goto("/fr/pro/entreprise");
  await expect(card(page, "contract")).toContainText("Aucun contrat");
  await expect(card(page, "contract")).toContainText(
    "une fois le contrat validé par Apex Delivery",
  );
});

test("PRO-01: one failing read stays in its card, and retry brings it back", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.next.set("GET /v1/me/company", [{ status: 500, body: apiError(500) }]);
  await page.goto("/fr/pro/entreprise");
  await expect(card(page, "legal").getByRole("alert")).toContainText(
    "Impossible de charger les informations légales.",
  );
  await expect(card(page, "contract")).toContainText("30 jours");
  await expect(card(page, "team")).toContainText("3");
  await card(page, "legal").getByRole("button", { name: "Réessayer" }).click();
  await expect(card(page, "legal")).toContainText("Boutique Test SARL");

  api.state.next.set("GET /v1/contracts", [{ status: 500, body: apiError(500) }]);
  await page.reload();
  await expect(card(page, "contract").getByRole("alert")).toBeVisible();
  await expect(card(page, "legal")).toContainText("Boutique Test SARL");
});

test("PRO-01 EX12 H5: a user of the company is told the page is the admins', nothing is asked for", async ({
  page,
}) => {
  const api = await fakeApi(page, { role: "user" });
  await page.goto("/fr/pro/entreprise");
  await expect(main(page)).toContainText("réservées à un administrateur de votre entreprise");
  await expect(main(page).locator("[data-company]")).toHaveCount(0);
  await expect(
    page.getByRole("navigation").getByRole("link", { name: "Points d'enlèvement" }),
  ).toBeVisible();
  await expect(
    page.getByRole("navigation").getByRole("link", { name: "Mon entreprise" }),
  ).toHaveCount(0);
  const asked = api.state.calls.map((c) => c.path);
  for (const path of ["/v1/me/company", "/v1/me/team", "/v1/contracts"])
    expect(asked).not.toContain(path);
});

for (const locale of [...LOCALES, { code: "en", dir: "ltr" }]) {
  for (const viewport of VIEWPORTS) {
    test(`PRO-01: page check in ${locale.code} at ${viewport.width}`, async ({ page }) => {
      await fakeApi(page);
      await page.setViewportSize(viewport);
      await page.goto(`/${locale.code}/pro/entreprise`);
      await expect(card(page, "legal")).toContainText("Boutique Test SARL");
      await expect(card(page, "contract").getByRole("link")).toBeVisible();
      await expect(card(page, "points").getByRole("link")).toBeVisible();
      await checkPage(page, locale, `pro01-${locale.code}-${viewport.width}`);
      await card(page, "legal").locator("button").click();
      await expect(card(page, "legal").locator("form")).toBeVisible();
      await checkPage(page, locale, `pro01-edit-${locale.code}-${viewport.width}`);
    });
  }
}
