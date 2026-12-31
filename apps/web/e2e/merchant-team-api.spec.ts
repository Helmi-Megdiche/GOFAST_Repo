import { type Page, type Route } from "@playwright/test";
import { expect, test } from "./contract";
import { NOTIFICATIONS, apiError, uuid } from "./contract-fixtures";
import { addressBox } from "./flow";
import { funnelReply } from "./funnel-api";
import { CENTRE, routeTiles } from "@fastgo/config/e2e/tiles";
import { LOCALES, VIEWPORTS, checkPage, leavesOnce, noOverflow, axe } from "./helpers";

/**
 * MER6 (PRO-01, PRO-03, EX12): P06 pickup points and P07 team on the API adapter. Every /v1 call is
 * answered here with page.route: no API runs. The mock tables hold rows these screens must never
 * show (RV-28). Fake names and phones.
 */

type Row = Record<string, unknown>;
type Call = { method: string; path: string; body: Row | null; key: string | null };
type Reply = { status: number; body?: unknown };

const COMPANY = uuid(1);
const ADMIN_ID = uuid(11);
const OTHER_ID = uuid(12);

const err = (status: number, fields: { name: string; reason: string }[] = []) => {
  const body = apiError(status, fields);
  body.error.message = "SERVER TEXT, never shown";
  return body;
};

const member = (over: Row = {}): Row => ({
  account_id: ADMIN_ID,
  status: "member",
  name: "Nour Hamdi",
  phone: "+21620000011",
  email: "nour.h@example.tn",
  role: "admin",
  password_set: true,
  joined_at: "2026-10-01T09:00:00Z",
  expires_at: null,
  ...over,
});
const OTHER = member({
  account_id: OTHER_ID,
  status: "invited",
  name: "Malek Romdhani",
  phone: "+21620000012",
  email: null,
  role: "user",
  password_set: false,
  joined_at: "2026-11-02T09:00:00Z",
  expires_at: "2026-11-09T09:00:00Z",
});
/** The invited person, once they accepted. */
const asMember = (row: Row) =>
  Object.assign(row, { status: "member", password_set: true, expires_at: null });
const POINT = {
  id: uuid(501),
  label: "Dépôt Lac",
  text: "5 Rue des Entrepreneurs",
  landmark: "Portail bleu",
  pin: null,
  is_default: false,
};

async function fakeApi(page: Page, opts: { role?: "admin" | "user"; points?: Row[] } = {}) {
  const role = opts.role ?? "admin";
  const userId = role === "admin" ? ADMIN_ID : OTHER_ID;
  const state = {
    role,
    members: [member(), { ...OTHER }],
    points: opts.points ?? [{ ...POINT }],
    removed: [] as Row[],
    calls: [] as Call[],
    next: new Map<string, Reply>(),
  };
  await page.addInitScript(
    ({ accountId, userId, role }) => {
      // Once: a later change of the copy must survive a reload.
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem(
        "fg.mock.session",
        JSON.stringify({
          accountId,
          userId,
          role,
          kind: "merchant",
          contract: "validated",
          phoneVerified: true,
          maskedPhone: "+216 20 ••• 011",
        }),
      );
      // Mock rows the api screens must never render (RV-28), keyed as the mock reads them (RV-30).
      localStorage.setItem(
        "fg.mock.team",
        JSON.stringify({
          "mock-m": {
            userId: "mock-m",
            accountId,
            name: "Mock Fixture Member",
            phone: "+21620000999",
            email: null,
            role: "user",
            passwordSet: true,
            joinedAt: "2026-01-01T00:00:00Z",
            removed: false,
          },
        }),
      );
      localStorage.setItem(
        "fg.mock.pickupPoints",
        JSON.stringify({
          "mock-p": {
            id: "mock-p",
            accountId,
            label: "Mock Fixture Point",
            text: "Rue Mock 1",
            landmark: "",
          },
        }),
      );
    },
    { accountId: COMPANY, userId, role },
  );

  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const raw = request.postData();
    const body = raw ? (JSON.parse(raw) as Row) : null;
    const method = request.method();
    state.calls.push({
      method,
      path,
      body,
      key: (await request.headerValue("idempotency-key")) ?? null,
    });
    const planned = state.next.get(`${method} ${path}`);
    state.next.delete(`${method} ${path}`);
    const reply = planned ?? answer(method, path, body);
    return route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
    });
  });

  function answer(method: string, path: string, body: Row | null): Reply {
    if (method === "GET" && path === "/v1/me") {
      return {
        status: 200,
        body: {
          account_id: COMPANY,
          user_id: userId,
          kind: "merchant",
          role: state.role,
          contract: "validated",
          phone_verified: true,
          email_verified: false,
          password_set: true,
          name: "Boutique Test",
          phone: "+21620000011",
          email: null,
          google: false,
          locale: "fr",
          notifications: NOTIFICATIONS,
          suspended: false,
        },
      };
    }
    if (path === "/v1/me/team") {
      if (method === "GET") return { status: 200, body: state.members };
      // As the API: a removed person's phone brings them back, the name and e-mail sent ignored.
      const back = state.removed.findIndex((r) => r.phone === body?.phone);
      if (back >= 0) {
        const again = { ...state.removed.splice(back, 1)[0], role: body?.role };
        state.members.push(again);
        return { status: 201, body: again };
      }
      const row = member({
        ...(body as Row),
        account_id: uuid(13),
        status: "invited",
        password_set: false,
        joined_at: "2026-12-21T09:00:00Z",
        expires_at: "2026-12-28T09:00:00Z",
      });
      state.members.push(row);
      return { status: 201, body: row };
    }
    if (path === "/v1/me/pickup-points") {
      if (method === "GET") return { status: 200, body: state.points };
      const row = {
        id: uuid(600),
        landmark: "",
        pin: null,
        is_default: false,
        ...(body as Row),
      };
      state.points.push(row);
      return { status: 201, body: row };
    }
    const chosen = /^\/v1\/me\/pickup-points\/([^/]+)\/default$/.exec(path)?.[1];
    if (chosen) {
      if (!state.points.some((r) => r.id === chosen)) return { status: 404, body: err(404) };
      state.points = state.points.map((r) => ({ ...r, is_default: r.id === chosen }));
      return { status: 204 };
    }
    const item = /^\/v1\/me\/(team|pickup-points)\/(.+)$/.exec(path);
    if (item) {
      const team = item[1] === "team";
      const list = team ? state.members : state.points;
      const at = list.findIndex((r) => (team ? r.account_id : r.id) === item[2]);
      if (at < 0) return { status: 404, body: err(404) };
      if (method === "DELETE") {
        const [gone] = list.splice(at, 1);
        // An invitation is canceled: nothing brings it back.
        if (team && gone && gone.status === "member") state.removed.push(gone);
        return { status: 204 };
      }
      list[at] = { ...list[at], ...(body as Row) };
      return { status: 200, body: list[at] };
    }
    // The map and the address search of the point form (CMD-02).
    // Not faked by this spec: the contract fixture fails the test on a 501.
    return funnelReply(`${method} ${path}`, body) ?? { status: 501 };
  }

  return {
    state,
    calls: (method: string, path: string) =>
      state.calls.filter((c) => c.method === method && c.path === path),
    plan: (key: string, reply: Reply) => state.next.set(key, reply),
  };
}

const main = (page: Page) => page.locator("main");
/** The page column: `main` also holds the space nav and its sign-out button. */
const content = (page: Page) => page.locator("main h1").locator("..");
const dialog = (page: Page) => page.locator("dialog[open]");
const row = (page: Page, name: string) => main(page).getByRole("row").filter({ hasText: name });

async function openTeam(page: Page, locale = "fr") {
  await page.goto(`/${locale}/pro/equipe`);
  await expect(row(page, "Malek Romdhani")).toBeVisible();
}
async function openPoints(page: Page, locale = "fr") {
  await page.goto(`/${locale}/pro/points`);
  await expect(main(page).getByRole("heading", { name: "Dépôt Lac" })).toBeVisible();
}

test("PRO-01: the team comes from the API, with the phone, the role and the pending invite", async ({
  page,
}) => {
  await fakeApi(page);
  await openTeam(page);
  await expect(row(page, "Nour Hamdi")).toContainText("Administrateur");
  await expect(row(page, "Malek Romdhani")).toContainText("Utilisateur");
  await expect(row(page, "Malek Romdhani")).toContainText("Invitation envoyée");
  await expect(row(page, "Malek Romdhani")).toContainText("Valable jusqu'au 9 novembre 2026");
  await expect(row(page, "Nour Hamdi")).not.toContainText("Invitation envoyée");
  await expect(row(page, "Nour Hamdi")).not.toContainText("Valable");
  await expect(main(page).locator('[dir="ltr"]', { hasText: "+216 20 000 012" })).toBeVisible();
  await expect(main(page).getByText("Mock Fixture Member")).toHaveCount(0);
  for (const name of ["Points d'enlèvement", "Équipe"]) {
    await expect(page.getByRole("link", { name, exact: true }).first()).toBeVisible();
  }
});

test("PRO-01: invite, a phone already in the team, then the same content keeps its key (R101, R202)", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await openTeam(page);
  await main(page).getByRole("button", { name: "Inviter" }).click();
  await main(page).getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(main(page).getByRole("textbox", { name: "Nom", exact: true })).toBeFocused();
  await main(page).getByRole("textbox", { name: "Nom", exact: true }).fill("Amel Ben Ali");
  await main(page).getByRole("textbox", { name: "Téléphone", exact: true }).fill("+216 20 000 013");

  api.plan("POST /v1/me/team", {
    status: 422,
    body: err(422, [{ name: "phone", reason: "phoneTaken" }]),
  });
  await main(page).getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(main(page).getByText("Cette personne fait déjà partie de l'équipe.")).toBeVisible();
  await expect(main(page).getByText("SERVER TEXT")).toHaveCount(0);

  api.plan("POST /v1/me/team", { status: 500, body: err(500) });
  await main(page).getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(main(page).getByText("L'enregistrement a échoué.")).toBeVisible();
  await main(page).getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(row(page, "Amel Ben Ali")).toContainText("Invitation envoyée");

  const posts = api.calls("POST", "/v1/me/team");
  expect(posts.map((c) => c.body)).toEqual(
    Array(3).fill({ name: "Amel Ben Ali", phone: "+21620000013", email: null, role: "user" }),
  );
  expect(posts[0]?.key).toBeTruthy();
  expect(new Set(posts.map((c) => c.key)).size).toBe(1);
});

test("SEC2 PRO-01: a phone with a live invitation is said on the phone field", async ({ page }) => {
  const api = await fakeApi(page);
  await openTeam(page);
  await main(page).getByRole("button", { name: "Inviter" }).click();
  await main(page).getByRole("textbox", { name: "Nom", exact: true }).fill("Amel");
  await main(page).getByRole("textbox", { name: "Téléphone", exact: true }).fill("+216 20 000 012");
  api.plan("POST /v1/me/team", {
    status: 422,
    body: err(422, [{ name: "phone", reason: "alreadyInvited" }]),
  });
  await main(page).getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(main(page).getByRole("textbox", { name: "Téléphone", exact: true })).toBeFocused();
  await expect(main(page).getByText("Ce numéro a déjà une invitation en cours.")).toBeVisible();
});

test("PRO-01: too many invites is an inline message; the form stays filled", async ({ page }) => {
  const api = await fakeApi(page);
  await openTeam(page);
  await main(page).getByRole("button", { name: "Inviter" }).click();
  await main(page).getByRole("textbox", { name: "Nom", exact: true }).fill("Amel Ben Ali");
  await main(page).getByRole("textbox", { name: "Téléphone", exact: true }).fill("+216 20 000 013");
  api.plan("POST /v1/me/team", { status: 429, body: apiError(429) });
  await main(page).getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(content(page).getByRole("alert")).toHaveText(
    "Trop d'invitations en peu de temps. Réessayez plus tard.",
  );
  await expect(main(page).getByRole("textbox", { name: "Nom", exact: true })).toHaveValue(
    "Amel Ben Ali",
  );
  await expect(row(page, "Amel Ben Ali")).toHaveCount(0);
});

// The removal ends every session of the person on the server, so no answer is needed to leave.
test("R101 RV-33: removing oneself signs out even when DELETE /v1/sessions fails", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.plan("DELETE /v1/sessions", { status: 500, body: err(500) });
  await openTeam(page);
  await main(page).getByRole("button", { name: "Retirer Nour Hamdi" }).click();
  await dialog(page).getByRole("button", { name: "Oui, me retirer" }).click();
  await expect(page).toHaveURL(/\/fr\/connexion/);
  expect(api.calls("DELETE", "/v1/sessions")).toHaveLength(1);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("fg.mock.session"))).toBeNull();
});

test("EX12 PRO-01: a removed person is invited again and comes back", async ({ page }) => {
  const api = await fakeApi(page);
  asMember(api.state.members[1]!);
  await openTeam(page);
  await main(page).getByRole("button", { name: "Retirer Malek Romdhani" }).click();
  await dialog(page).getByRole("button", { name: "Oui, retirer" }).click();
  await expect(row(page, "Malek Romdhani")).toHaveCount(0);
  await main(page).getByRole("button", { name: "Inviter" }).click();
  await main(page).getByRole("textbox", { name: "Nom", exact: true }).fill("Autre Nom");
  await main(page).getByRole("textbox", { name: "Téléphone", exact: true }).fill("+216 20 000 012");
  await main(page).getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(row(page, "Malek Romdhani")).toBeVisible();
  await expect(row(page, "Autre Nom")).toHaveCount(0);
});

test("SEC2 EX12 PRO-01: a canceled invitation is made anew", async ({ page }) => {
  await fakeApi(page);
  await openTeam(page);
  await main(page).getByRole("button", { name: "Retirer Malek Romdhani" }).click();
  await dialog(page).getByRole("button", { name: "Oui, annuler" }).click();
  await expect(main(page).getByRole("status")).toHaveText("Invitation annulée.");
  await expect(row(page, "Malek Romdhani")).toHaveCount(0);
  await main(page).getByRole("button", { name: "Inviter" }).click();
  await main(page).getByRole("textbox", { name: "Nom", exact: true }).fill("Autre Nom");
  await main(page).getByRole("textbox", { name: "Téléphone", exact: true }).fill("+216 20 000 012");
  await main(page).getByRole("button", { name: "Envoyer l'invitation" }).click();
  await expect(main(page).getByRole("status")).toHaveText("Invitation envoyée.");
  await expect(row(page, "Autre Nom")).toBeVisible();
  await expect(row(page, "Malek Romdhani")).toHaveCount(0);
});

test("EX12: role change and removal; the last admin is refused inline", async ({ page }) => {
  const api = await fakeApi(page);
  asMember(api.state.members[1]!);
  await openTeam(page);

  await main(page).getByRole("button", { name: "Gérer Nour Hamdi" }).click();
  await main(page).getByRole("combobox", { name: "Rôle" }).selectOption("user");
  api.plan(`PATCH /v1/me/team/${ADMIN_ID}`, {
    status: 409,
    body: err(409, [{ name: "role", reason: "lastAdmin" }]),
  });
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(main(page).getByText("doit garder au moins un administrateur")).toBeVisible();
  await main(page).getByRole("button", { name: "Annuler" }).click();

  await main(page).getByRole("button", { name: "Retirer Nour Hamdi" }).click();
  api.plan(`DELETE /v1/me/team/${ADMIN_ID}`, {
    status: 409,
    body: err(409, [{ name: "role", reason: "lastAdmin" }]),
  });
  await dialog(page).getByRole("button", { name: "Oui, me retirer" }).click();
  await expect(main(page).getByText("doit garder au moins un administrateur")).toBeVisible();
  await expect(row(page, "Nour Hamdi")).toBeVisible();

  await main(page).getByRole("button", { name: "Gérer Malek Romdhani" }).click();
  await main(page).getByRole("combobox", { name: "Rôle" }).selectOption("admin");
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(row(page, "Malek Romdhani")).toContainText("Administrateur");
  expect(api.calls("PATCH", `/v1/me/team/${OTHER_ID}`).map((c) => c.body)).toEqual([
    { role: "admin" },
  ]);

  await main(page).getByRole("button", { name: "Retirer Malek Romdhani" }).click();
  await dialog(page).getByRole("button", { name: "Non, garder" }).click();
  expect(api.calls("DELETE", `/v1/me/team/${OTHER_ID}`)).toHaveLength(0);
  await main(page).getByRole("button", { name: "Retirer Malek Romdhani" }).click();
  await dialog(page).getByRole("button", { name: "Oui, retirer" }).click();
  await expect(row(page, "Malek Romdhani")).toHaveCount(0);
  expect(api.calls("DELETE", `/v1/me/team/${OTHER_ID}`)).toHaveLength(1);
});

test("EX12: an admin who becomes a user loses the team at once (H5) (RV-33)", async ({ page }) => {
  const api = await fakeApi(page);
  await openTeam(page);
  await main(page).getByRole("button", { name: "Gérer Nour Hamdi" }).click();
  await main(page).getByRole("combobox", { name: "Rôle" }).selectOption("user");
  api.state.role = "user";
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(main(page)).toContainText("réservée à un administrateur de votre entreprise");
  await expect(content(page).getByRole("button")).toHaveCount(0);
  await expect(main(page).getByText("Nour Hamdi")).toHaveCount(0);
});

test("EX12: a 403 (demoted elsewhere) says so and removes the write buttons", async ({ page }) => {
  const api = await fakeApi(page);
  await openPoints(page);
  api.plan(`DELETE /v1/me/pickup-points/${POINT.id}`, { status: 403, body: err(403) });
  api.state.role = "user";
  await main(page).getByRole("button", { name: "Supprimer Dépôt Lac" }).click();
  await dialog(page).getByRole("button", { name: "Oui, supprimer" }).click();
  await expect(main(page).getByRole("alert")).toContainText("Vous n'avez pas le droit");
  await expect(content(page).getByRole("button")).toHaveCount(0);
});

test("EX12 H5: a 403 on a team write (demoted elsewhere) takes the team off the screen", async ({
  page,
}) => {
  const api = await fakeApi(page);
  asMember(api.state.members[1]!);
  await openTeam(page);
  api.plan(`DELETE /v1/me/team/${OTHER_ID}`, { status: 403, body: err(403) });
  api.state.role = "user";
  await main(page).getByRole("button", { name: "Retirer Malek Romdhani" }).click();
  await dialog(page).getByRole("button", { name: "Oui, retirer" }).click();
  await expect(main(page)).toContainText("réservée à un administrateur de votre entreprise");
  await expect(main(page).getByText("Malek Romdhani")).toHaveCount(0);
});

test("PRO-03 S2: a 401 on a write leaves for sign-in once", async ({ page }) => {
  const api = await fakeApi(page);
  await openPoints(page);
  api.plan(`DELETE /v1/me/pickup-points/${POINT.id}`, { status: 401, body: err(401) });
  await main(page).getByRole("button", { name: "Supprimer Dépôt Lac" }).click();
  await leavesOnce(
    page,
    () => dialog(page).getByRole("button", { name: "Oui, supprimer" }).click(),
    /\/fr\/connexion\?next=%2Fpro%2Fpoints$/,
  );
});

test("EX12 H5: a user reads the points without any button, and not the team", async ({ page }) => {
  await fakeApi(page, { role: "user" });
  await page.goto("/fr/pro/equipe");
  await expect(main(page)).toContainText("réservée à un administrateur de votre entreprise");
  await expect(main(page).getByRole("table")).toHaveCount(0);
  await openPoints(page);
  await expect(content(page).getByRole("button")).toHaveCount(0);
});

test("PRO-03: add, edit and delete a pickup point", async ({ page }) => {
  const api = await fakeApi(page);
  await openPoints(page);
  await expect(main(page).getByText("Mock Fixture Point")).toHaveCount(0);
  await main(page).getByRole("button", { name: "Ajouter un point" }).click();
  await main(page).getByLabel("Nom du point").fill("Boutique");
  await addressBox(page, "Adresse").fill("Avenue Habib Bourguiba");
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(main(page).getByRole("heading", { name: "Boutique" })).toBeVisible();
  expect(api.calls("POST", "/v1/me/pickup-points").map((c) => c.body)).toEqual([
    { label: "Boutique", text: "Avenue Habib Bourguiba", landmark: "", pin: null },
  ]);

  await main(page).getByRole("button", { name: "Modifier Boutique" }).click();
  await main(page).getByLabel("Nom du point").fill("Magasin");
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(main(page).getByRole("heading", { name: "Magasin" })).toBeVisible();

  await main(page).getByRole("button", { name: "Supprimer Magasin" }).click();
  await expect(dialog(page)).toContainText("Supprimer ce point d'enlèvement ?");
  await dialog(page).getByRole("button", { name: "Oui, supprimer" }).click();
  await expect(main(page).getByRole("heading", { name: "Magasin" })).toHaveCount(0);
  expect(api.state.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
});

test("PRO-03: an empty list shows the empty state, not the mock rows (RV-28)", async ({ page }) => {
  await fakeApi(page, { points: [] });
  await page.goto("/fr/pro/points");
  await expect(main(page).getByText("Aucun point d'enlèvement.")).toBeVisible();
  await expect(main(page).getByText("Mock Fixture Point")).toHaveCount(0);
});

const card = (page: Page, name: string) =>
  main(page).getByRole("listitem").filter({ hasText: name });
const map = (page: Page) => main(page).getByTestId("street-map");
const save = (page: Page) => main(page).getByRole("button", { name: "Enregistrer" }).click();
const PINNED = "Repère placé sur la carte";
const NOT_PINNED = "Aucun repère sur la carte";

const FOUND: Reply = {
  status: 200,
  body: {
    available: true,
    suggestions: [
      {
        name: "Rue de Rome",
        area: "Bab Bhar, Tunis",
        text: "12 Rue de Rome, Tunis",
        pin: CENTRE,
        zone_id: null,
      },
    ],
  },
};

test("PRO-03 CMD-02 R209: a searched address places the pin; another street unchecked drops it", async ({
  page,
}) => {
  // No map animation: the click below must land on the view that shows the pin.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await routeTiles(page);
  const api = await fakeApi(page);
  await openPoints(page);
  await expect(card(page, POINT.label)).toContainText(NOT_PINNED);
  await main(page).getByRole("button", { name: "Ajouter un point" }).click();
  await main(page).getByLabel("Nom du point").fill("Boutique");
  await expect(map(page)).toHaveAttribute("data-ready", "");
  api.plan("POST /v1/address-searches", FOUND);
  await addressBox(page, "Adresse").fill("rue de Rome");
  await main(page).getByRole("option").filter({ hasText: "Rue de Rome" }).click();
  await expect(main(page).getByTestId("map-pin")).toBeVisible();
  // Move it: a click east of the searched place.
  const box = (await map(page).boundingBox())!;
  await map(page).click({ position: { x: box.width / 2 + 60, y: box.height / 2 } });
  await expect(main(page).getByTestId("pin-placed")).toHaveText(/^Repère placé( près de .+)?$/);
  await save(page);
  await expect(card(page, "Boutique")).toContainText(PINNED);
  const [created] = api.calls("POST", "/v1/me/pickup-points");
  expect((created!.body!.pin as { x: number }).x).toBeGreaterThan(CENTRE.x);

  await main(page).getByRole("button", { name: "Modifier Boutique" }).click();
  await expect(map(page)).toHaveAttribute("data-ready", "");
  await addressBox(page, "Adresse").fill("1 Rue Autre");
  await expect(main(page).getByTestId("pin-placed")).toContainText("vérifiez");
  await save(page);
  await expect(card(page, "Boutique")).toContainText(NOT_PINNED);
  const [updated] = api.calls("PATCH", `/v1/me/pickup-points/${uuid(600)}`);
  expect(updated!.body).toMatchObject({ text: "1 Rue Autre", pin: null });
});

test("PRO-03 CMD-02: with no tile file the point is saved without a pin", async ({ page }) => {
  await routeTiles(page, false);
  const api = await fakeApi(page);
  await openPoints(page);
  await main(page).getByRole("button", { name: "Ajouter un point" }).click();
  await main(page).getByLabel("Nom du point").fill("Boutique");
  await addressBox(page, "Adresse").fill("1 Rue Autre");
  await expect(map(page)).toHaveCount(0);
  await save(page);
  await expect(card(page, "Boutique")).toContainText(NOT_PINNED);
  expect(api.calls("POST", "/v1/me/pickup-points")[0]!.body).toMatchObject({ pin: null });
});

for (const present of [true, false]) {
  test(`PRO-03 CMD-02: the map ${present ? "opening" : "missing"} during a click on Enregistrer does not lose it`, async ({
    page,
  }) => {
    await routeTiles(page, present);
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    const api = await fakeApi(page);
    await openPoints(page);
    // From here the map's own code and its tiles wait.
    for (const late of ["**/tiles/tunisia.pmtiles", "**/_next/static/**/*.js"])
      await page.route(late, async (route) => {
        await held;
        await route.fallback();
      });
    await main(page).getByRole("button", { name: "Ajouter un point" }).click();
    await main(page).getByLabel("Nom du point").fill("Boutique");
    await addressBox(page, "Adresse").fill("1 Rue Autre");
    await expect(main(page).getByTestId("pin-map-frame")).toBeVisible();
    const button = main(page).getByRole("button", { name: "Enregistrer" });
    await button.hover();
    const before = (await button.boundingBox())!;
    await page.mouse.down();
    answer();
    if (present) await expect(map(page)).toHaveAttribute("data-ready", "");
    else await expect(main(page).getByText(/^La carte n.est pas disponible/)).toBeVisible();
    expect((await button.boundingBox())!.y).toBeCloseTo(before.y, 0);
    await page.mouse.up();
    await expect(card(page, "Boutique")).toBeVisible();
    expect(api.calls("POST", "/v1/me/pickup-points")).toHaveLength(1);
  });
}

test("PRO-03 CMD-02 EX12: a user reads which points have a pin, without any button", async ({
  page,
}) => {
  await fakeApi(page, { role: "user", points: [{ ...POINT, pin: CENTRE }] });
  await openPoints(page);
  await expect(card(page, POINT.label)).toContainText(PINNED);
  await expect(content(page).getByRole("button")).toHaveCount(0);
});

for (const locale of [...LOCALES, { code: "en", dir: "ltr" } as const]) {
  for (const viewport of VIEWPORTS) {
    test(`PRO-03 CMD-02: the point form and its map, ${locale.code} ${viewport.width}px, axe, no overflow`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await routeTiles(page);
      await fakeApi(page, { points: [{ ...POINT, pin: CENTRE }] });
      await openPoints(page, locale.code);
      await content(page).getByRole("listitem").getByRole("button").first().click();
      await expect(map(page)).toHaveAttribute("data-ready", "");
      await expect(main(page).getByTestId("map-pin")).toBeVisible();
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe, point form").toEqual([]);
    });
  }
}

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`PRO-01 PRO-03 EX12: P06 and P07 ${locale.code} ${viewport.width}px, axe, no overflow`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await fakeApi(page);
      await openPoints(page, locale.code);
      await checkPage(page, locale, `P06-Points-api-${locale.code}-${viewport.width}`);
      await openTeam(page, locale.code);
      await checkPage(page, locale, `P07-Equipe-api-${locale.code}-${viewport.width}`);
      // The invite form and the confirm dialog too.
      await content(page)
        .getByRole("button", { name: locale.code === "fr" ? "Inviter" : "دعوة" })
        .click();
      await expect(content(page).locator("form[aria-labelledby]")).toBeVisible();
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe, invite form").toEqual([]);
    });
  }
}

const SHOP = {
  id: uuid(502),
  label: "Boutique Test",
  text: "8 Rue Inventée",
  landmark: "",
  pin: null,
  is_default: false,
};
const pointCard = (page: Page, name: string) =>
  main(page).getByRole("listitem").filter({ hasText: name });
const badge = (page: Page, name: string) =>
  pointCard(page, name).getByText("Par défaut", { exact: true });
const setDefault = (page: Page, name: string) =>
  main(page).getByRole("button", { name: `Définir par défaut ${name}`, exact: true });

test("PRO-03 P06: an admin chooses the default point, and the badge moves", async ({ page }) => {
  const api = await fakeApi(page, { points: [{ ...POINT, is_default: true }, { ...SHOP }] });
  await page.setViewportSize({ width: 360, height: 800 });
  await openPoints(page);
  await expect(badge(page, POINT.label)).toBeVisible();
  await expect(setDefault(page, POINT.label)).toHaveCount(0);
  await setDefault(page, SHOP.label).click();
  await expect(main(page).getByRole("status")).toContainText("Point par défaut enregistré.");
  await expect(badge(page, SHOP.label)).toBeVisible();
  await expect(badge(page, POINT.label)).toHaveCount(0);
  await expect(main(page).getByRole("heading", { level: 1 })).toBeFocused();
  expect(api.calls("POST", `/v1/me/pickup-points/${SHOP.id}/default`)).toHaveLength(1);
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
  expect(await axe(page)).toEqual([]);
});

test("PRO-03 P06: a user sees which point is the default, and no button", async ({ page }) => {
  await fakeApi(page, { role: "user", points: [{ ...POINT, is_default: true }, { ...SHOP }] });
  await openPoints(page);
  await expect(badge(page, POINT.label)).toBeVisible();
  await expect(content(page).getByRole("button")).toHaveCount(0);
});

test("PRO-03 P06: a failed choice of the default says so and reads the list again", async ({
  page,
}) => {
  const api = await fakeApi(page, { points: [{ ...POINT, is_default: true }, { ...SHOP }] });
  await openPoints(page);
  const reads = api.calls("GET", "/v1/me/pickup-points").length;
  api.plan(`POST /v1/me/pickup-points/${SHOP.id}/default`, { status: 500, body: err(500) });
  await setDefault(page, SHOP.label).click();
  await expect(main(page).getByRole("alert")).toContainText(
    "Le point par défaut n'a pas pu être changé.",
  );
  await expect.poll(() => api.calls("GET", "/v1/me/pickup-points").length).toBeGreaterThan(reads);
  await expect(badge(page, POINT.label)).toBeVisible();
  await expect(badge(page, SHOP.label)).toHaveCount(0);
});
