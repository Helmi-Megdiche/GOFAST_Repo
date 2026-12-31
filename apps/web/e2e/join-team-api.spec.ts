import type { Page, Route } from "@playwright/test";
import { expect, test } from "./contract";
import { NOTIFICATIONS, apiError, uuid } from "./contract-fixtures";
import { LOCALES, VIEWPORTS, axe, noOverflow, openForm } from "./helpers";

/** SEC2 (PRO-01, R101): the join page on the API adapter. Every /v1 call is answered here. Fake names and phones. */

type Reply = { status: number; body?: unknown };
type Call = { key: string; body: unknown };

const PHONE = "+216 20 000 013";
const PHONE_E164 = "+21620000013";
const PASSWORD = "long-enough-pass";
const CHECK_ID = "5b0f6a1e-3c5d-4f43-9a58-2a7b6a0c9d11";
const later = (ms: number) => new Date(Date.now() + ms).toISOString();

const invitation = (n: number, company: string, role = "user") => ({
  id: uuid(700 + n),
  company_name: company,
  role,
  expires_at: later(86_400_000),
});
const ME = {
  account_id: uuid(1),
  user_id: uuid(13),
  kind: "merchant",
  role: "user",
  contract: "pending",
  phone_verified: true,
  email_verified: false,
  password_set: true,
  name: "Amel Ben Ali",
  phone: PHONE_E164,
  email: null,
  google: false,
  locale: "fr",
  notifications: NOTIFICATIONS,
  suspended: false,
};

const OPEN = "POST /v1/team-invitations/open";
const ACCEPT = "POST /v1/team-invitations/accept";

async function fakeApi(page: Page, invitations = [invitation(1, "Boutique Test")]) {
  const calls: Call[] = [];
  const next = new Map<string, Reply>();
  let signedIn = false;
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const key = `${request.method()} ${new URL(request.url()).pathname}`;
    calls.push({ key, body: request.postData() ? JSON.parse(request.postData()!) : null });
    const reply = next.get(key) ?? answer(key);
    next.delete(key);
    return route.fulfill({
      status: reply.status,
      contentType: "application/json",
      body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
    });
  });
  function answer(key: string): Reply {
    if (key === "POST /v1/phone-checks") {
      return { status: 202, body: { expires_at: later(300_000), resend_at: later(60_000) } };
    }
    if (key === "POST /v1/phone-checks/verify") {
      return { status: 200, body: { phone_check_id: CHECK_ID, valid_until: later(600_000) } };
    }
    if (key === OPEN) return { status: 200, body: invitations };
    if (key === ACCEPT) {
      signedIn = true;
      return { status: 201, body: ME };
    }
    if (key === "GET /v1/me" && signedIn) return { status: 200, body: ME };
    // Nobody is signed in on this page; the space it leads to is not this spec's.
    return { status: 401, body: apiError(401) };
  }
  return {
    bodies: (key: string) => calls.filter((call) => call.key === key).map((call) => call.body),
    plan: (key: string, reply: Reply) => next.set(key, reply),
  };
}

const main = (page: Page) => page.locator("main");
const title = (page: Page) => main(page).getByRole("heading", { level: 1 });
const submit = (page: Page) => main(page).locator('button[type="submit"]').last();

async function toJoin(page: Page, locale = "fr") {
  await openForm(page, `/${locale}/rejoindre`);
  await main(page).locator('input[name="phone"]').fill(PHONE);
  await submit(page).click();
  await main(page).locator('input[autocomplete="one-time-code"]').fill("123456");
  await submit(page).click();
}
async function fill(page: Page) {
  await main(page).locator('input[name="password"]').fill(PASSWORD);
  await main(page).locator('input[name="terms"]').check();
  await submit(page).click();
}

test("SEC2 PRO-01 R101: the code has its own purpose, and the account is asked for only at the end", async ({
  page,
}) => {
  const api = await fakeApi(page, [invitation(1, "Boutique Test", "admin")]);
  await toJoin(page);
  await expect(main(page)).toContainText("Boutique Test vous invite dans son équipe.");
  await expect(main(page).getByText("Administrateur", { exact: true })).toBeVisible();
  expect(api.bodies("POST /v1/phone-checks")).toEqual([{ phone: PHONE_E164, purpose: "teamJoin" }]);
  expect(api.bodies(OPEN)).toEqual([{ phone: PHONE_E164, phone_check_id: CHECK_ID }]);
  expect(api.bodies(ACCEPT)).toEqual([]);
  await fill(page);
  await expect(page).not.toHaveURL(/\/rejoindre/);
  expect(api.bodies(ACCEPT)).toEqual([
    {
      invitation_id: uuid(701),
      phone: PHONE_E164,
      phone_check_id: CHECK_ID,
      password: PASSWORD,
      locale: "fr",
      terms_accepted: true,
    },
  ]);
});

test("SEC2 PRO-01: with two companies the person chooses one", async ({ page }) => {
  const api = await fakeApi(page, [
    invitation(1, "Boutique Test"),
    invitation(2, "Atelier Essai", "admin"),
  ]);
  await toJoin(page);
  await main(page)
    .getByRole("radio", { name: /Atelier Essai/ })
    .click();
  await fill(page);
  await expect.poll(() => api.bodies(ACCEPT)).toMatchObject([{ invitation_id: uuid(702) }]);
});

for (const [reason, reply, heading] of [
  [
    "phone with an account",
    { status: 422, body: apiError(422, [{ name: "phone", reason: "phoneTaken" }]) },
    "Ce numéro a déjà un compte",
  ],
  ["phone without an invitation", { status: 200, body: [] }, "Aucune invitation pour ce numéro"],
] as const) {
  test(`SEC2 R101: a ${reason} is told so after the code`, async ({ page }) => {
    const api = await fakeApi(page);
    api.plan(OPEN, reply);
    await toJoin(page);
    await expect(title(page)).toHaveText(heading);
    await main(page).getByRole("button", { name: "Utiliser un autre numéro" }).click();
    await expect(main(page).locator('input[name="phone"]')).toBeVisible();
  });
}

test("SEC2 PRO-01: a failure is retried with the same proof, and an expired proof starts again", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.plan(OPEN, { status: 500, body: apiError(500) });
  await toJoin(page);
  await main(page).getByRole("button", { name: "Réessayer" }).click();
  await expect(main(page).locator('input[name="password"]')).toBeVisible();
  api.plan(ACCEPT, { status: 500, body: apiError(500) });
  await fill(page);
  await expect(main(page).getByRole("alert")).toBeVisible();
  api.plan(ACCEPT, {
    status: 422,
    body: apiError(422, [{ name: "phone_check_id", reason: "invalid" }]),
  });
  await submit(page).click();
  await expect(main(page).getByRole("alert")).toContainText("a expiré");
  await expect(main(page).locator('input[name="phone"]')).toBeVisible();
});

test("SEC4 R101: an easy password is refused before any call, the phone too, and when only the API sees it", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await toJoin(page);
  await main(page).locator('input[name="terms"]').check();
  const said = main(page).getByText("Ce mot de passe est trop facile à deviner.");
  for (const easy of ["1234567890", PHONE_E164]) {
    await main(page).locator('input[name="password"]').fill(easy);
    await submit(page).click();
    await expect(said).toBeVisible();
  }
  expect(api.bodies(ACCEPT)).toEqual([]);
  api.plan(ACCEPT, {
    status: 422,
    body: apiError(422, [{ name: "password", reason: "passwordTooEasy" }]),
  });
  await fill(page);
  await expect.poll(() => api.bodies(ACCEPT).length).toBe(1);
  await expect(said).toBeVisible();
});

test("SEC2 PRO-01: an invitation ended meanwhile is said, and nothing is made", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.plan(ACCEPT, { status: 404, body: apiError(404) });
  await toJoin(page);
  await fill(page);
  await expect(title(page)).toHaveText("Aucune invitation pour ce numéro");
});

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`SEC2 PRO-01: choosing a company ${locale.code} ${viewport.width}px, axe, no overflow`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await fakeApi(page, [
        invitation(1, "Boutique Test"),
        invitation(2, "A".repeat(120), "admin"),
      ]);
      await toJoin(page, locale.code);
      await expect(main(page).getByRole("radio")).toHaveCount(2);
      expect(await noOverflow(page)).toBeLessThanOrEqual(0);
      expect(await axe(page), "axe").toEqual([]);
    });
  }
}
