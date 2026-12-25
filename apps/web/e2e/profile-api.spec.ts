import { type Page, type Route } from "@playwright/test";
import { expect, offContract, test } from "./contract";
import { NOTIFICATIONS, uuid } from "./contract-fixtures";
import { axe, leavesOnce, noOverflow, shot } from "./helpers";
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
  email_verified: false,
  name: "Nour Hamdi",
  phone: "+21655123456",
  email: null,
  google: false,
  locale: "fr",
  notifications: NOTIFICATIONS,
  suspended: false,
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

test("C09: no Google card on the API; the page says only Google is missing", async ({ page }) => {
  await fakeApi(page);
  await openProfile(page);
  await expect(main(page).getByRole("link", { name: "Ajouter un e-mail" })).toBeVisible();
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
  await leavesOnce(
    page,
    () => main(page).getByRole("button", { name: "Enregistrer" }).click(),
    /\/fr\/connexion\?next=%2Fcompte%2Fprofil$/,
  );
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
  // the server writes only the flags given (BO-18) and answers with all three
  let held = { ...NOTIFICATIONS };
  await fakeApi(page, {
    "PATCH /v1/me": async (c) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      bodies.push(c.body ?? {});
      await new Promise((resolve) => setTimeout(resolve, 300));
      inFlight -= 1;
      held = { ...held, ...(c.body?.notifications as Partial<typeof held>) };
      return { status: 200, body: meBody({ notifications: held }) };
    },
  });
  await openProfile(page);
  await main(page).getByLabel("E-mail pour mes factures").check();
  await main(page).getByLabel("Offres GOFAST").check();
  await expect.poll(() => bodies.length).toBeGreaterThanOrEqual(1);
  // each request holds only what changed since the last save
  await expect
    .poll(() => bodies)
    .toEqual([{ notifications: { email: true } }, { notifications: { offers: true } }]);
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
// The fixture value a mock screen would print: an invoice number.
const FIXTURE_INVOICE = "FAC-2026-0000001";
const HIDDEN = [
  ["C04 invoices", "/fr/compte/factures", FIXTURE_INVOICE],
  ["C05 invoice detail", "/fr/compte/factures/F-2026-0001", FIXTURE_INVOICE],
  // ESP-06 (GH-33): C06 and C07 are on the API now, see claims-api.spec.ts.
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

// ESP-01 (R101, R102): the e-mail of the account, POST /v1/me/email-checks then PUT /v1/me/email.
const EMAIL = "nour.hamdi@example.tn";
const CODE = "482615";

const sent: Handler = () => ({
  status: 202,
  body: {
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    resend_at: new Date(Date.now() + 60_000).toISOString(),
  },
});
const refused = (name: string, reason: string, details?: { attempts_left: number }) => ({
  status: 422,
  body: err("RULE_REFUSED", [{ name, reason, ...(details ? { details } : {}) }]),
});
const field = (page: Page) => main(page).locator('input[type="email"]');
const codeBox = (page: Page) => page.locator('main input[autocomplete="one-time-code"]');
const verify = (page: Page) => main(page).getByRole("button", { name: "Vérifier", exact: true });

async function sendTo(page: Page, email: string) {
  await field(page).fill(email);
  await main(page).getByRole("button", { name: "Recevoir un code" }).click();
  await expect(codeBox(page)).toBeVisible();
  await expect(main(page).getByText(/Renvoyer dans \d+ s/)).toBeVisible();
}

test("ESP-01: add an e-mail; the profile then shows it verified", async ({ page }) => {
  const api = await fakeApi(page, {
    "POST /v1/me/email-checks": sent,
    "PUT /v1/me/email": () => {
      api.state.me = meBody({ email: EMAIL, email_verified: true });
      return { status: 200, body: api.state.me };
    },
  });
  await openProfile(page);
  await main(page).getByRole("link", { name: "Ajouter un e-mail" }).click();
  await expect(field(page)).toHaveValue("");
  await sendTo(page, "Nour.Hamdi@Example.tn");
  await codeBox(page).fill(CODE);
  await verify(page).click();
  await expect(main(page).getByText("Votre e-mail est confirmé")).toBeVisible();
  expect(api.calls("POST /v1/me/email-checks")[0]?.body).toEqual({ email: EMAIL });
  expect(api.calls("PUT /v1/me/email")[0]?.body).toEqual({ email: EMAIL, code: CODE });
  await main(page).getByRole("link", { name: "Retour au profil" }).click();
  await expect(main(page).getByText(EMAIL)).toBeVisible();
  await expect(main(page).getByText("Vérifié", { exact: true })).toBeVisible();
  await expect(main(page).getByRole("link", { name: "Vérifier cette adresse" })).toHaveCount(0);
  await expect(main(page).getByRole("link", { name: "Changer l'e-mail" })).toBeVisible();
  expect(api.state.unexpected).toEqual([]);
});

test("ESP-01: change the e-mail; a wrong code says the attempts left, the right one passes", async ({
  page,
}) => {
  let n = 0;
  const api = await fakeApi(page, {
    "POST /v1/me/email-checks": sent,
    "PUT /v1/me/email": () =>
      ++n === 1
        ? refused("code", "wrong", { attempts_left: 4 })
        : { status: 200, body: meBody({ email: EMAIL, email_verified: true }) },
  });
  api.state.me = meBody({ email: "ancien@example.tn", email_verified: true });
  await page.goto("/fr/compte/email");
  // A verified address is not offered again.
  await expect(field(page)).toHaveValue("");
  await sendTo(page, EMAIL);
  await codeBox(page).fill("000000");
  await verify(page).click();
  await expect(main(page).getByText(/Code incorrect. Il reste 4 essais/)).toBeVisible();
  await codeBox(page).fill(CODE);
  await verify(page).click();
  await expect(main(page).getByText("Votre e-mail est confirmé")).toBeVisible();
});

test("ESP-01, R101: 'already used' is said only after the right code", async ({ page }) => {
  await fakeApi(page, {
    "POST /v1/me/email-checks": sent,
    "PUT /v1/me/email": () => refused("email", "emailTaken"),
  });
  await page.goto("/fr/compte/email");
  await sendTo(page, EMAIL);
  await expect(main(page).getByText(/déjà utilisée/)).toHaveCount(0);
  await codeBox(page).fill(CODE);
  await verify(page).click();
  await expect(main(page).getByText(/déjà utilisée par un autre compte/)).toBeVisible();
  await expect(codeBox(page)).toHaveCount(0);
  await main(page).getByRole("button", { name: "Changer d'adresse" }).click();
  await expect(field(page)).toBeVisible();
});

test("ESP-01: an unverified e-mail is flagged on the profile and prefilled", async ({ page }) => {
  const api = await fakeApi(page);
  api.state.me = meBody({ email: EMAIL, email_verified: false });
  await openProfile(page);
  await expect(main(page).getByText("Non vérifié", { exact: true })).toBeVisible();
  await expect(main(page).getByRole("link", { name: "Changer l'e-mail" })).toBeVisible();
  await main(page).getByRole("link", { name: "Vérifier cette adresse" }).click();
  await expect(field(page)).toHaveValue(EMAIL);
  expect(api.state.unexpected).toEqual([]);
});

test("ESP-01: a 401 on the send goes to sign-in and back", async ({ page }) => {
  await fakeApi(page, {
    "POST /v1/me/email-checks": () => ({ status: 401, body: err("AUTH_REQUIRED") }),
  });
  await page.goto("/fr/compte/email");
  await field(page).fill(EMAIL);
  await leavesOnce(
    page,
    () => main(page).getByRole("button", { name: "Recevoir un code" }).click(),
    /\/fr\/connexion\?next=%2Fcompte%2Femail$/,
  );
});

test("ESP-01 (ar): profile and code step, axe and no horizontal scroll at 360 px", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const api = await fakeApi(page, { "POST /v1/me/email-checks": sent });
  api.state.me = meBody({ email: EMAIL, email_verified: false, locale: "ar" });
  await page.goto("/ar/compte/profil");
  await expect(main(page).getByText("لم يتم التحقق")).toBeVisible();
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
  expect(await axe(page)).toEqual([]);
  await main(page).getByRole("link", { name: "تحقق من هذا العنوان" }).click();
  await expect(field(page)).toHaveValue(EMAIL);
  await main(page).locator('button[type="submit"]').click();
  await expect(codeBox(page)).toBeVisible();
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
  expect(await axe(page)).toEqual([]);
});

// 20-e: C08 and the saved pickers are on the API now: see address-book-api.spec.ts.

test("hidden: the space nav offers no invoices entry; the claims entry is there (ESP-06)", async ({
  page,
}) => {
  await fakeApi(page);
  await openProfile(page);
  await expect(page.locator('nav a[href="/fr/compte/factures"]')).toHaveCount(0);
  await expect(page.locator('nav a[href="/fr/compte/reclamations"]').first()).toBeVisible();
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

// R105, R605: the other two reasons the server gives at confirm time, in the three languages.
const REFUSALS = {
  fr: {
    close: CLOSE,
    confirm: CONFIRM,
    title: "Vous ne pouvez pas fermer votre compte pour le moment",
    openClaim: [
      "Une réclamation est encore en cours. Vous pourrez fermer votre compte quand elle sera résolue.",
      "Voir mes réclamations",
    ],
    amountDue: [
      "Un montant reste à régler sur votre compte. Réglez-le avant de fermer votre compte.",
      "Voir ce que je dois",
    ],
  },
  ar: {
    close: "إغلاق حسابي",
    confirm: "نعم، أغلق حسابي",
    title: "لا يمكنك إغلاق حسابك حاليًا",
    openClaim: ["لا تزال هناك شكوى قيد المعالجة. يمكنك إغلاق حسابك بعد حلها.", "عرض شكاواي"],
    amountDue: ["هناك مبلغ مستحق على حسابك. سدّده قبل إغلاق حسابك.", "عرض المبلغ المستحق"],
  },
  en: {
    close: "Close my account",
    confirm: "Yes, close my account",
    title: "You cannot close your account right now",
    openClaim: [
      "A claim is still open. You will be able to close your account once it is resolved.",
      "See my claims",
    ],
    amountDue: [
      "An amount is still due on your account. Pay it before closing your account.",
      "See what I owe",
    ],
  },
} as const;

const REFUSED_BY = [
  ["openClaim", { name: "claims", reason: "openClaim" }, "compte/reclamations", "claim"],
  // The invoices page is not open on the API, so the amount is read on the account home.
  ["amountDue", { name: "amount_due", reason: "amountDue" }, "compte", "owed"],
] as const;

for (const locale of ["fr", "ar", "en"] as const) {
  for (const [reason, field, path, shotName] of REFUSED_BY) {
    test(`R105 ${locale}: 409 ${reason} says why and links to where it is lifted`, async ({
      page,
    }) => {
      const api = await fakeApi(page, {
        "DELETE /v1/me": () => ({ status: 409, body: err("STATE_CONFLICT", [field]) }),
      });
      api.state.me = meBody({ locale });
      const words = REFUSALS[locale];
      await page.goto(`/${locale}/compte/profil`);
      await main(page).getByRole("button", { name: words.close }).click();
      await page.getByRole("button", { name: words.confirm }).click();
      const dialog = page.getByRole("dialog");
      const [text, label] = words[reason];
      await expect(dialog).toContainText(words.title);
      await expect(dialog).toContainText(text);
      await expect(dialog.getByRole("link", { name: label })).toHaveAttribute(
        "href",
        `/${locale}/${path}`,
      );
      await expect(dialog.getByRole("button", { name: words.confirm })).toHaveCount(0);
      expect(await stored(page, SESSION_KEY)).not.toBeNull();
      expect(api.calls("DELETE /v1/me")).toHaveLength(1);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe violations").toEqual([]);
      await shot(page, `api-close-${shotName}-${locale}`);
    });
  }
}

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
