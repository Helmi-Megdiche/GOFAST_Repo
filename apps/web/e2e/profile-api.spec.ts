import { type Page, type Route } from "@playwright/test";
import { expect, offContract, test } from "./contract";
import { NOTIFICATIONS, uuid } from "./contract-fixtures";
import type { components, ErrorBody, ErrorCode } from "@fastgo/contract";

/**
 * The client profile on the API adapter (#20, PR 20-d): GET and PATCH /v1/me behind the `account` flag.
 * Built with NEXT_PUBLIC_API_DOMAINS=auth,orders,pricing,account (playwright.api.config.ts, port 3200). Every /v1
 * call is answered here with page.route: no API runs. Fake names and phones only.
 * Screens with no API route are hidden and say so: each has a test that fails if mock data shows (RV-28).
 */

type Reply = { status: number; body?: unknown } | "abort";
type Call = {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  /** The Idempotency-Key header, null when none was sent. */
  key: string | null;
};
type Handler = (call: Call) => Reply | Promise<Reply>;

const ACCOUNT_ID = uuid(1);

const meBody = (over: Record<string, unknown> = {}) => ({
  account_id: ACCOUNT_ID,
  user_id: ACCOUNT_ID,
  kind: "customer",
  role: null,
  contract: null,
  phone_verified: false,
  name: "Nour Hamdi",
  phone: "+21655123456",
  email: null,
  google: false,
  locale: "fr",
  notifications: NOTIFICATIONS,
  ...over,
});

/** An error body typed on the contract: a code or a field that is not in it does not compile. */
const err = (code: ErrorCode, fields: components["schemas"]["FieldError"][] = []): ErrorBody => ({
  error: { code, message: "SERVER TEXT, never shown", fields, trace_id: "tr-e2e" },
});

async function fakeApi(page: Page, on: Record<string, Handler> = {}) {
  const state = { me: meBody(), calls: [] as Call[], unexpected: [] as string[] };
  await page.addInitScript(
    (accountId) =>
      localStorage.setItem(
        "fg.mock.session",
        JSON.stringify({
          accountId,
          userId: accountId,
          role: null,
          kind: "customer",
          contract: null,
          phoneVerified: true,
          maskedPhone: "+216 55 ••• 456",
        }),
      ),
    ACCOUNT_ID,
  );
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const key = `${request.method()} ${path}`;
    const raw = request.postData();
    const call: Call = {
      method: request.method(),
      path,
      body: raw ? JSON.parse(raw) : null,
      key: request.headers()["idempotency-key"] ?? null,
    };
    state.calls.push(call);
    const handler =
      on[key] ?? (key === "GET /v1/me" ? () => ({ status: 200, body: state.me }) : undefined);
    if (!handler) {
      state.unexpected.push(key);
      // 501 is the "not faked by this spec" fallback: it fails the test through `unexpected`.
      return route.fulfill({
        status: 501,
        headers: offContract("fallback: this spec fakes no such route"),
      });
    }
    const reply = await handler(call);
    if (reply === "abort") return route.abort("failed");
    return route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
    });
  });
  return {
    state,
    calls: (key: string) => state.calls.filter((c) => `${c.method} ${c.path}` === key),
  };
}

const main = (page: Page) => page.locator("main");
const NOT_YET = "Cette section n’est pas encore disponible.";

async function openProfile(page: Page) {
  await page.goto("/fr/compte/profil");
  await expect(main(page).getByLabel("Nom complet")).toBeVisible();
}

test("C09: the profile reads GET /v1/me and shows what the API says, nothing defaulted", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await openProfile(page);
  await expect(main(page).getByLabel("Nom complet")).toHaveValue("Nour Hamdi");
  await expect(main(page).getByText("Vérifié", { exact: true })).toHaveCount(0);
  await expect(main(page).getByText("Aucun e-mail")).toBeVisible();
  await expect(main(page).getByLabel("SMS pour mes livraisons")).toBeChecked();
  await expect(main(page).getByLabel("E-mail pour mes factures")).not.toBeChecked();
  expect(api.calls("GET /v1/me").length).toBeGreaterThan(0);
  expect(api.state.unexpected).toEqual([]);
});

test("C09: no e-mail link and no Google card on the API; the page says only Google is missing", async ({
  page,
}) => {
  await fakeApi(page);
  await openProfile(page);
  await expect(main(page).getByRole("link", { name: "Ajouter un e-mail" })).toHaveCount(0);
  await expect(main(page).getByText("Compte Google")).toHaveCount(0);
  await expect(main(page).getByText("Google n'est pas encore disponible.")).toBeVisible();
  // GH-160: DELETE /v1/me exists, so the notice no longer claims the closing is missing.
  await expect(main(page).getByText("fermeture du compte")).toHaveCount(0);
  await expect(main(page).getByRole("button", { name: "Fermer mon compte" })).toBeVisible();
});

test("C09: a verified phone shows the badge", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.me = meBody({ phone_verified: true });
  await openProfile(page);
  await expect(main(page).getByText("Vérifié", { exact: true })).toBeVisible();
});

test("C09: saving the name sends only {name}", async ({ page }) => {
  const api = await fakeApi(page, {
    "PATCH /v1/me": (c) => ({ status: 200, body: meBody({ name: c.body?.name }) }),
  });
  await openProfile(page);
  await main(page).getByLabel("Nom complet").fill("Lina Mansour");
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByText("Enregistré.").first()).toBeVisible();
  expect(api.calls("PATCH /v1/me").map((c) => c.body)).toEqual([{ name: "Lina Mansour" }]);
});

test("C09: a 400 on the name shows an inline error, not the server text", async ({ page }) => {
  await fakeApi(page, {
    "PATCH /v1/me": () => ({
      status: 400,
      body: err("VALIDATION_FAILED", [{ name: "name", reason: "minLength" }]),
    }),
  });
  await openProfile(page);
  await main(page).getByLabel("Nom complet").fill("L");
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(main(page).getByLabel("Nom complet")).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
});

test("C09: a 500 on save shows the failure message, not the server text", async ({ page }) => {
  await fakeApi(page, { "PATCH /v1/me": () => ({ status: 500, body: err("INTERNAL_ERROR") }) });
  await openProfile(page);
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByText("L'enregistrement a échoué. Réessayez.")).toBeVisible();
  await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
});

test("S2: a 401 on load goes to sign-in with the page to come back to", async ({ page }) => {
  await fakeApi(page, { "GET /v1/me": () => ({ status: 401, body: err("AUTH_REQUIRED") }) });
  await page.goto("/fr/compte/profil");
  await page.waitForURL(/\/fr\/connexion\?next=%2Fcompte%2Fprofil/);
});

test("S2: a 401 on a save also goes to sign-in", async ({ page }) => {
  await fakeApi(page, { "PATCH /v1/me": () => ({ status: 401, body: err("AUTH_REQUIRED") }) });
  await openProfile(page);
  await main(page).getByRole("button", { name: "Enregistrer" }).click();
  await page.waitForURL(/\/fr\/connexion\?next=%2Fcompte%2Fprofil/);
});

test("R902 / RV-17: picking a language sends {locale} alone", async ({ page }) => {
  const api = await fakeApi(page, {
    "PATCH /v1/me": (c) => ({ status: 200, body: meBody({ locale: c.body?.locale }) }),
  });
  await openProfile(page);
  await main(page).getByText("English", { exact: true }).click();
  await expect.poll(() => api.calls("PATCH /v1/me").length).toBeGreaterThan(0);
  expect(api.calls("PATCH /v1/me")[0]?.body).toEqual({ locale: "en" });
});

test("20-d: two quick notification toggles end with both saved, one PATCH at a time", async ({
  page,
}) => {
  let inFlight = 0;
  let maxInFlight = 0;
  const bodies: Record<string, unknown>[] = [];
  await fakeApi(page, {
    "PATCH /v1/me": async (c) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      bodies.push(c.body ?? {});
      await new Promise((resolve) => setTimeout(resolve, 300));
      inFlight -= 1;
      return { status: 200, body: meBody({ notifications: c.body?.notifications }) };
    },
  });
  await openProfile(page);
  await main(page).getByLabel("E-mail pour mes factures").check();
  await main(page).getByLabel("Offres GOFAST").check();
  await expect.poll(() => bodies.length).toBeGreaterThanOrEqual(1);
  await expect
    .poll(() => JSON.stringify(bodies[bodies.length - 1]))
    .toBe(JSON.stringify({ notifications: { sms: true, email: true, offers: true } }));
  expect(maxInFlight).toBe(1);
  await expect(main(page).getByLabel("E-mail pour mes factures")).toBeChecked();
  await expect(main(page).getByLabel("Offres GOFAST")).toBeChecked();
});

test("RV-35: the answer is lost, the server did save: the box stays checked", async ({ page }) => {
  const api = await fakeApi(page, { "PATCH /v1/me": () => "abort" });
  await openProfile(page);
  // The write reached the server, only the answer was cut: GET /v1/me now says it is saved.
  api.state.me = meBody({ notifications: { sms: true, email: false, offers: true } });
  await main(page).getByLabel("Offres GOFAST").check();
  await expect.poll(() => api.calls("PATCH /v1/me").length).toBeGreaterThanOrEqual(1);
  await expect.poll(() => api.calls("GET /v1/me").length).toBeGreaterThanOrEqual(2);
  await expect(main(page).getByLabel("Offres GOFAST")).toBeChecked();
  await expect(page.getByText("L'enregistrement a échoué. Réessayez.")).toHaveCount(0);
});

test("20-d: a failed notification save puts the toggle back", async ({ page }) => {
  await fakeApi(page, { "PATCH /v1/me": () => ({ status: 500, body: err("INTERNAL_ERROR") }) });
  await openProfile(page);
  // click(), not check(): the box goes back at once, and check() throws when the state did not change (RV-29).
  await main(page).getByLabel("Offres GOFAST").click();
  await expect(page.getByText("L'enregistrement a échoué. Réessayez.")).toBeVisible();
  await expect(main(page).getByLabel("Offres GOFAST")).not.toBeChecked();
});

// RV-28: screens with no API route are hidden. Each fails if mock data renders with the flag on.
// The fixture values a mock screen would print: a known e-mail, an invoice number.
const FIXTURE_EMAIL = "sami.t@example.tn";
const FIXTURE_INVOICE = "FAC-2026-0000001";
const HIDDEN = [
  ["ESP-01 e-mail", "/fr/compte/email", FIXTURE_EMAIL],
  ["C04 invoices", "/fr/compte/factures", FIXTURE_INVOICE],
  ["C05 invoice detail", "/fr/compte/factures/F-2026-0001", FIXTURE_INVOICE],
  ["C06 claims", "/fr/compte/reclamations", FIXTURE_INVOICE],
  ["C07 new claim", "/fr/compte/reclamations/nouvelle", FIXTURE_INVOICE],
  ["C07 claim detail", "/fr/compte/reclamations/R-0001", FIXTURE_INVOICE],
] as const;

for (const [name, path, absent] of HIDDEN) {
  test(`hidden (${name}): says "not available yet", seeds no mock table, shows no fixture value`, async ({
    page,
  }) => {
    const api = await fakeApi(page);
    await page.goto(path);
    await expect(main(page).getByText(NOT_YET)).toBeVisible();
    // "No seed key" alone cannot fail for screens that read the book or the account table.
    await expect(page.locator("body")).not.toContainText(absent);
    const seeded = await page.evaluate(() =>
      Object.keys(localStorage).filter((k) => k.startsWith("fg.mock.seed")),
    );
    expect(seeded).toEqual([]);
    expect(api.state.unexpected).toEqual([]);
  });
}

// 20-e: C08 and the saved pickers are on the API now: see address-book-api.spec.ts.

test("hidden: the space nav offers no invoices or claims entry", async ({ page }) => {
  await fakeApi(page);
  await openProfile(page);
  for (const href of ["/fr/compte/factures", "/fr/compte/reclamations"]) {
    await expect(page.locator(`nav a[href="${href}"]`)).toHaveCount(0);
  }
  await expect(page.locator('nav a[href="/fr/compte/commandes"]').first()).toBeVisible();
  await expect(page.locator('nav a[href="/fr/compte/profil"]').first()).toBeVisible();
});

// GH-160 (C09, R105): closing the account through DELETE /v1/me. Irreversible, so every status has a test
// that says what is cleared on this device. The session is `fg.mock.session`, the order draft `fg.order.draft.v1`.

const SESSION_KEY = "fg.mock.session";
const DRAFT_KEY = "fg.order.draft.v1";
const stored = (page: Page, key: string) => page.evaluate((k) => localStorage.getItem(k), key);
const CLOSE = "Fermer mon compte";
const CONFIRM = "Oui, fermer mon compte";
const noContent = (): Reply => ({ status: 204 });

/** A real order draft (the order form saves one on its first step), so "the draft is removed" can fail. */
async function seedDraft(page: Page) {
  await page.goto("/fr/commander/expediteur");
  await expect.poll(() => stored(page, DRAFT_KEY)).not.toBeNull();
}

async function openClose(page: Page) {
  await openProfile(page);
  await main(page).getByRole("button", { name: CLOSE }).click();
  await expect(page.getByRole("dialog")).toContainText("Fermer votre compte ?");
}
const confirmButton = (page: Page) => page.getByRole("button", { name: CONFIRM });

test("GH-160 R105: confirm sends one DELETE /v1/me without a key, ends the session and the draft, goes home", async ({
  page,
}) => {
  const api = await fakeApi(page, { "DELETE /v1/me": noContent });
  await seedDraft(page);
  await openClose(page);
  await confirmButton(page).click();
  await expect(page).toHaveURL(/\/fr$/);
  await page.waitForLoadState("networkidle");
  // Still home: the page guard did not send the closed person to sign-in on the way.
  await expect(page).toHaveURL(/\/fr$/);
  expect(api.calls("DELETE /v1/me")).toEqual([
    { method: "DELETE", path: "/v1/me", body: null, key: null },
  ]);
  expect(await stored(page, SESSION_KEY)).toBeNull();
  expect(await stored(page, DRAFT_KEY)).toBeNull();
});

test("GH-160: a locked draft (hidden by an earlier 401) is removed with the account", async ({
  page,
}) => {
  await fakeApi(page, { "DELETE /v1/me": noContent });
  await seedDraft(page);
  await page.evaluate(
    ({ key, userId }) => {
      const draft = JSON.parse(localStorage.getItem(key)!) as object;
      const lock = { userId, until: Date.now() + 30 * 60_000 };
      localStorage.setItem(key, JSON.stringify({ ...draft, lock }));
    },
    { key: DRAFT_KEY, userId: ACCOUNT_ID },
  );
  await openClose(page);
  await confirmButton(page).click();
  await expect(page).toHaveURL(/\/fr$/);
  expect(await stored(page, DRAFT_KEY)).toBeNull();
});

test("GH-160: a double click on confirm sends one DELETE", async ({ page }) => {
  const api = await fakeApi(page, {
    "DELETE /v1/me": async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return noContent();
    },
  });
  await openClose(page);
  await confirmButton(page).dblclick();
  await expect(page).toHaveURL(/\/fr$/);
  expect(api.calls("DELETE /v1/me")).toHaveLength(1);
});

test("GH-160: a click after the 204, while the home page loads, sends nothing more", async ({
  page,
}) => {
  const api = await fakeApi(page, { "DELETE /v1/me": noContent });
  // The way home is slow, so the dialog is still open after the answer.
  await page.route(/\/fr\?_rsc=/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  await openClose(page);
  await confirmButton(page).click();
  await expect.poll(() => api.calls("DELETE /v1/me").length).toBe(1);
  await confirmButton(page).click({ force: true, noWaitAfter: true });
  await expect(page).toHaveURL(/\/fr$/);
  expect(api.calls("DELETE /v1/me")).toHaveLength(1);
  expect(page.url()).not.toContain("connexion");
});

test("GH-160: 409 activeOrder shows the active-order text and keeps the session and the draft", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    "DELETE /v1/me": () => ({
      status: 409,
      body: err("STATE_CONFLICT", [{ name: "orders", reason: "activeOrder" }]),
    }),
  });
  await seedDraft(page);
  await openClose(page);
  await confirmButton(page).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Vous ne pouvez pas fermer votre compte pour le moment");
  await expect(dialog).toContainText(
    "Une commande est encore en cours. Vous pourrez fermer votre compte quand elle sera terminée.",
  );
  await expect(dialog.getByRole("link", { name: "Voir mes commandes" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: CONFIRM })).toHaveCount(0);
  await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
  expect(await stored(page, SESSION_KEY)).not.toBeNull();
  expect(await stored(page, DRAFT_KEY)).not.toBeNull();
  expect(api.calls("DELETE /v1/me")).toHaveLength(1);
  // Dismissed and opened again: a new confirmation is the person's own act, not a retry.
  await dialog.getByRole("button", { name: "Fermer", exact: true }).click();
  await main(page).getByRole("button", { name: CLOSE }).click();
  await expect(confirmButton(page)).toBeVisible();
  expect(api.calls("DELETE /v1/me")).toHaveLength(1);
});

for (const [name, reply] of [
  ["500", (): Reply => ({ status: 500, body: err("INTERNAL_ERROR") })],
  ["a network cut", (): Reply | "abort" => "abort"],
] as const) {
  test(`GH-160: ${name} says it failed, clears nothing, and a new confirmation tries again`, async ({
    page,
  }) => {
    let answer: () => Reply | "abort" = reply;
    const api = await fakeApi(page, { "DELETE /v1/me": () => answer() });
    await seedDraft(page);
    await openClose(page);
    await confirmButton(page).click();
    await expect(page.getByRole("dialog")).toContainText("La fermeture a échoué. Réessayez.");
    await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
    expect(await stored(page, SESSION_KEY)).not.toBeNull();
    expect(await stored(page, DRAFT_KEY)).not.toBeNull();
    await expect(page).toHaveURL(/\/fr\/compte\/profil$/);
    // No automatic retry: one request so far.
    expect(api.calls("DELETE /v1/me")).toHaveLength(1);
    answer = noContent;
    await confirmButton(page).click();
    await expect(page).toHaveURL(/\/fr$/);
    expect(api.calls("DELETE /v1/me")).toHaveLength(2);
    expect(await stored(page, SESSION_KEY)).toBeNull();
    expect(await stored(page, DRAFT_KEY)).toBeNull();
  });
}

test("GH-160: 401 goes to sign-in, never says the account is closed, and the draft is removed", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    "DELETE /v1/me": () => ({ status: 401, body: err("AUTH_REQUIRED") }),
  });
  await seedDraft(page);
  await openClose(page);
  await confirmButton(page).click();
  await page.waitForURL(/\/fr\/connexion/);
  expect(await stored(page, SESSION_KEY)).toBeNull();
  // B1: removed, not locked. The person just confirmed erasing the account, and a lock would stay
  // on the device for good if the account is closed (nobody can unlock it).
  expect(await stored(page, DRAFT_KEY)).toBeNull();
  await expect(page.getByText("fermé")).toHaveCount(0);
  expect(api.calls("DELETE /v1/me")).toHaveLength(1);
});

test("GH-160: 403 says the action is not allowed and keeps the session and the draft", async ({
  page,
}) => {
  const api = await fakeApi(page, {
    "DELETE /v1/me": () => ({ status: 403, body: err("ACCESS_DENIED") }),
  });
  await seedDraft(page);
  await openClose(page);
  await confirmButton(page).click();
  await expect(page.getByRole("dialog")).toContainText(
    "Vous n'avez pas le droit d'effectuer cette action.",
  );
  await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
  expect(await stored(page, SESSION_KEY)).not.toBeNull();
  expect(await stored(page, DRAFT_KEY)).not.toBeNull();
  await expect(page).toHaveURL(/\/fr\/compte\/profil$/);
  expect(api.calls("DELETE /v1/me")).toHaveLength(1);
});

test("GH-160 RV-30: no mock table answers for the close (nothing seeded, DELETE reaches the API)", async ({
  page,
}) => {
  const api = await fakeApi(page, { "DELETE /v1/me": noContent });
  await openClose(page);
  const seeded = await page.evaluate(() =>
    Object.keys(localStorage).filter((k) => k.startsWith("fg.mock.") && k !== "fg.mock.session"),
  );
  expect(seeded).toEqual([]);
  await confirmButton(page).click();
  await expect(page).toHaveURL(/\/fr$/);
  expect(api.calls("DELETE /v1/me")).toHaveLength(1);
});

test("GH-160 N3: keeping the account (Garder) sends no DELETE and clears nothing", async ({
  page,
}) => {
  const api = await fakeApi(page, { "DELETE /v1/me": noContent });
  await seedDraft(page);
  await openClose(page);
  await page.getByRole("button", { name: "Non, garder mon compte" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(api.calls("DELETE /v1/me")).toHaveLength(0);
  expect(await stored(page, SESSION_KEY)).not.toBeNull();
  expect(await stored(page, DRAFT_KEY)).not.toBeNull();
});

// S1: the DELETE was sent but its answer is lost. GET /v1/me tells whether the account is still there.
for (const [name, lost] of [
  ["a 500", (): Reply => ({ status: 500, body: err("INTERNAL_ERROR") })],
  ["a network cut", (): Reply | "abort" => "abort"],
] as const) {
  test(`GH-160 S1: ${name}, then GET /v1/me answers 401: signed out, draft removed, never "closed"`, async ({
    page,
  }) => {
    let accountGone = false;
    const api = await fakeApi(page, {
      "DELETE /v1/me": () => {
        accountGone = true;
        return lost();
      },
      "GET /v1/me": () =>
        accountGone ? { status: 401, body: err("AUTH_REQUIRED") } : { status: 200, body: meBody() },
    });
    await seedDraft(page);
    await openClose(page);
    await confirmButton(page).click();
    await page.waitForURL(/\/fr\/connexion/);
    expect(await stored(page, SESSION_KEY)).toBeNull();
    expect(await stored(page, DRAFT_KEY)).toBeNull();
    await expect(page.getByText("fermé")).toHaveCount(0);
    expect(api.calls("DELETE /v1/me")).toHaveLength(1);
  });

  test(`GH-160 S1: ${name}, then GET /v1/me also fails: says the result is unknown, clears nothing`, async ({
    page,
  }) => {
    let sent = false;
    const api = await fakeApi(page, {
      "DELETE /v1/me": () => {
        sent = true;
        return lost();
      },
      "GET /v1/me": () => (sent ? "abort" : { status: 200, body: meBody() }),
    });
    await seedDraft(page);
    await openClose(page);
    await confirmButton(page).click();
    await expect(page.getByRole("dialog")).toContainText(
      "Nous ne savons pas si votre compte a été fermé. Connectez-vous pour le vérifier.",
    );
    await expect(page.getByRole("dialog")).not.toContainText("La fermeture a échoué");
    expect(await stored(page, SESSION_KEY)).not.toBeNull();
    expect(await stored(page, DRAFT_KEY)).not.toBeNull();
    await expect(page).toHaveURL(/\/fr\/compte\/profil$/);
    expect(api.calls("DELETE /v1/me")).toHaveLength(1);
  });
}

test("GH-160 S1: a 500 then GET /v1/me answers 200: the account exists, failure text, new confirm allowed", async ({
  page,
}) => {
  let answer: () => Reply = () => ({ status: 500, body: err("INTERNAL_ERROR") });
  const api = await fakeApi(page, { "DELETE /v1/me": () => answer() });
  await openClose(page);
  const before = api.calls("GET /v1/me").length;
  await confirmButton(page).click();
  await expect(page.getByRole("dialog")).toContainText("La fermeture a échoué. Réessayez.");
  expect(api.calls("GET /v1/me").length).toBe(before + 1);
  answer = noContent;
  await confirmButton(page).click();
  await expect(page).toHaveURL(/\/fr$/);
  expect(api.calls("DELETE /v1/me")).toHaveLength(2);
});
