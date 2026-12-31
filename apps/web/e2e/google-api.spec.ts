import type { Page, Route } from "@playwright/test";
import type { components } from "@fastgo/contract";
import { formHydrated } from "./helpers";
import { expect, test } from "./texts";

/**
 * T07 (ESP-09, R103, #222): Google sign-in on the API adapter. Built with
 * NEXT_PUBLIC_API_DOMAINS=auth,orders,pricing,account and a fake NEXT_PUBLIC_GOOGLE_CLIENT_ID
 * (playwright.api.config.ts). Google's script is replaced by a local stub (no network to Google):
 * its button calls the page callback with the ID token set in `window.__gisToken`. Every /v1 call is
 * answered here with page.route, with bodies typed by the contract. Fake names and phones only.
 */

type Request = components["schemas"]["GoogleSignInRequest"];
type Me = components["schemas"]["Me"];

const PHONE = "+216 55 123 456";
const PHONE_E164 = "+21655123456";
const CHECK_ID = "5b0f6a1e-3c5d-4f43-9a58-2a7b6a0c9d11";
const TOKEN = "fake.google.id-token.new-person";

const me = (over: Partial<Me> = {}): Me => ({
  account_id: "acc-google",
  user_id: "acc-google",
  kind: "customer",
  role: null,
  contract: null,
  phone_verified: true,
  email_verified: true,
  password_set: true,
  name: "Nour H.",
  phone: PHONE_E164,
  email: "nour.h@example.test",
  google: true,
  locale: "fr",
  notifications: { email: true, offers: false, sms: true },
  suspended: false,
  ...over,
});
const refused = (name: string, reason: string, details?: Record<string, number>) => ({
  error: {
    code: "RULE_REFUSED",
    message: "SERVER TEXT, never shown",
    fields: [{ name, reason, ...(details ? { details } : {}) }],
    trace_id: "tr-e2e",
  },
});
const failure = (code: string, reason?: string) => ({
  error: {
    code,
    message: "SERVER TEXT, never shown",
    ...(reason ? { fields: [{ name: "credential", reason }] } : {}),
    trace_id: "tr-e2e",
  },
});

type Reply = { status: number; body?: unknown };
type Call = { method: string; path: string; body: unknown };

/** The stub of https://accounts.google.com/gsi/client: the real one is never loaded. */
const GIS_STUB = `
window.google = { accounts: { id: {
  initialize(config) { window.__gis = config; },
  renderButton(parent, options) {
    window.__gisButton = options;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Continuer avec Google";
    button.onclick = () => window.__gis.callback({ credential: window.__gisToken });
    parent.appendChild(button);
  },
} } };`;

async function fakeGoogle(page: Page, token = TOKEN) {
  const state = { scriptLoads: 0 };
  await page.addInitScript((value) => {
    (window as unknown as { __gisToken: string }).__gisToken = value;
  }, token);
  await page.route("https://accounts.google.com/gsi/client", (route) => {
    state.scriptLoads += 1;
    return route.fulfill({ contentType: "text/javascript", body: GIS_STUB });
  });
  return state;
}

async function fakeApi(page: Page) {
  const state = {
    me: null as Me | null,
    calls: [] as Call[],
    unexpected: [] as string[],
    google: [] as Reply[],
  };
  await page.route("**/v1/**", async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const key = `${request.method()} ${path}`;
    state.calls.push({
      method: request.method(),
      path,
      body: request.postData() ? JSON.parse(request.postData()!) : null,
    });
    const json = (status: number, body?: unknown) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    if (key === "POST /v1/sessions/google") {
      const reply = state.google.shift();
      if (!reply) {
        state.unexpected.push(`${key} (no planned answer)`);
        return json(501);
      }
      if (reply.status === 201) state.me = reply.body as Me;
      return json(reply.status, reply.body);
    }
    if (key === "GET /v1/me") return state.me ? json(200, state.me) : json(401);
    if (key === "POST /v1/phone-checks")
      return json(202, {
        expires_at: new Date(Date.now() + 300_000).toISOString(),
        resend_at: new Date(Date.now() + 60_000).toISOString(),
      });
    if (key === "POST /v1/phone-checks/verify") return json(200, { phone_check_id: CHECK_ID });
    if (key === "GET /v1/orders") return json(200, { items: [], next_cursor: null });
    // CMD-11: the home also asks whether a recurring order waits.
    if (key === "GET /v1/recurring-orders") return json(200, { items: [] });
    if (key === "GET /v1/me/balance")
      return json(200, { return_balance_millimes: 0, amount_due_millimes: 0 });
    state.unexpected.push(key);
    return json(501);
  });
  return {
    state,
    calls: (key: string) =>
      state.calls.filter((call) => `${call.method} ${call.path}` === key).map((c) => c.body),
  };
}

async function clickGoogle(page: Page, path = "/fr/connexion") {
  await page.goto(path);
  await formHydrated(page);
  const button = page.getByRole("button", { name: "Continuer avec Google" });
  await expect(button).toBeVisible();
  await button.click();
}

async function typeCode(page: Page, code: string) {
  await page.waitForFunction(() => {
    const box = document.querySelector('main input[autocomplete="one-time-code"]');
    return !!box && Object.keys(box).some((key) => key.startsWith("__reactProps"));
  });
  await page.locator('main input[autocomplete="one-time-code"]').fill(code);
  await page.locator('main button[type="submit"]').last().click();
}

async function newPersonToCode(
  page: Page,
  api: Awaited<ReturnType<typeof fakeApi>>,
  locale = "fr",
) {
  api.state.google.push({ status: 422, body: refused("phone_check_id", "phoneRequired") });
  await clickGoogle(page, `/${locale}/connexion`);
  await expect(page).toHaveURL(new RegExp(`/${locale}/google-telephone$`));
  await formHydrated(page);
  await page.locator('main input[name="phone"]').fill(PHONE);
  await page.locator('main input[name="terms"]').check();
  await page.locator('main button[type="submit"]').last().click();
  await expect(page).toHaveURL(new RegExp(`/${locale}/code$`));
}

const noUnexpected = (api: Awaited<ReturnType<typeof fakeApi>>) =>
  expect(api.state.unexpected, "/v1 calls nobody planned").toEqual([]);

const storage = (page: Page) =>
  page.evaluate(() =>
    JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]),
  );

test.describe("T07 Google sign-in on the API (ESP-09, R103)", () => {
  test("the script loads only where the button shows, and the button follows the page language", async ({
    page,
  }) => {
    const google = await fakeGoogle(page);
    await fakeApi(page);
    await page.goto("/fr/services");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    expect(google.scriptLoads).toBe(0);
    await page.goto("/ar/connexion");
    await formHydrated(page);
    await expect(page.getByRole("button", { name: "Continuer avec Google" })).toBeVisible();
    expect(google.scriptLoads).toBe(1);
    const options = await page.evaluate(
      () => (window as unknown as { __gisButton: Record<string, unknown> }).__gisButton,
    );
    expect(options).toMatchObject({ locale: "ar", text: "continue_with", type: "standard" });
    const config = await page.evaluate(() => {
      const { client_id, ux_mode } = (window as unknown as { __gis: Record<string, string> }).__gis;
      return { client_id, ux_mode };
    });
    expect(config).toEqual({
      client_id: "fake-client-id.apps.googleusercontent.com",
      ux_mode: "popup",
    });
  });

  test("the CSP of the page names the four Google Identity Services sources and nothing else of Google", async ({
    page,
  }) => {
    await fakeGoogle(page);
    await fakeApi(page);
    const response = await page.goto("/fr/connexion");
    const csp = response!.headers()["content-security-policy"] ?? "";
    expect(csp).toContain(
      "script-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/client",
    );
    expect(csp).toContain("style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style");
    expect(csp).toContain("connect-src 'self' https://accounts.google.com/gsi/;");
    expect(csp).toContain("frame-src https://accounts.google.com/gsi/;");
    expect(csp.match(/accounts\.google\.com/g)).toHaveLength(4);
  });

  test("a new person: phone, SMS check (googlePhone), terms and locale go with the same token; the token is kept nowhere", async ({
    page,
  }) => {
    await fakeGoogle(page);
    const api = await fakeApi(page);
    await newPersonToCode(page, api);
    expect(api.calls("POST /v1/sessions/google")[0]).toEqual({
      credential: TOKEN,
      locale: "fr",
    } satisfies Request);
    expect(await storage(page)).not.toContain(TOKEN);
    expect(page.url()).not.toContain("fake.google");

    await expect.poll(() => api.calls("POST /v1/phone-checks").length).toBe(1);
    expect(api.calls("POST /v1/phone-checks")[0]).toEqual({
      phone: PHONE_E164,
      purpose: "googlePhone",
    });
    api.state.google.push({ status: 201, body: me() });
    await typeCode(page, "123456");
    await expect(page).toHaveURL(/\/fr\/compte$/);
    expect(api.calls("POST /v1/phone-checks/verify")[0]).toEqual({
      phone: PHONE_E164,
      purpose: "googlePhone",
      code: "123456",
    });
    expect(api.calls("POST /v1/sessions/google")[1]).toEqual({
      credential: TOKEN,
      phone: PHONE_E164,
      phone_check_id: CHECK_ID,
      terms_accepted: true,
      locale: "fr",
    } satisfies Request);
    expect(await storage(page)).not.toContain(TOKEN);
    noUnexpected(api);
  });

  test("a new person on the Arabic page sends locale ar", async ({ page }) => {
    await fakeGoogle(page);
    const api = await fakeApi(page);
    await newPersonToCode(page, api, "ar");
    api.state.google.push({ status: 201, body: me({ locale: "ar" }) });
    await typeCode(page, "123456");
    await expect(page).toHaveURL(/\/ar\/compte$/);
    expect((api.calls("POST /v1/sessions/google")[1] as Request).locale).toBe("ar");
    expect((api.calls("POST /v1/sessions/google")[0] as Request).locale).toBe("ar");
  });

  test("a known e-mail: the code goes to the account's phone, the same token is sent again with link_code", async ({
    page,
  }) => {
    await fakeGoogle(page, "fake.google.id-token.known");
    const api = await fakeApi(page);
    api.state.google.push({ status: 422, body: refused("credential", "linkCodeRequired") });
    await clickGoogle(page);
    await expect(page).toHaveURL(/\/fr\/code$/);
    await expect(
      page.getByText("Un code vient d'être envoyé par SMS au téléphone de ce compte."),
    ).toBeVisible();
    // The first call already sent the SMS: no phone check, no phone asked (R103).
    expect(api.calls("POST /v1/phone-checks")).toHaveLength(0);

    api.state.google.push({
      status: 422,
      body: refused("link_code", "wrong", { attempts_left: 2 }),
    });
    await typeCode(page, "000000");
    await expect(page.getByText("Code incorrect. Il reste 2 essais.")).toBeVisible();

    api.state.google.push({ status: 201, body: me() });
    await typeCode(page, "654321");
    await expect(page).toHaveURL(/\/fr\/compte$/);
    const calls = api.calls("POST /v1/sessions/google");
    expect(calls[1]).toEqual({
      credential: "fake.google.id-token.known",
      link_code: "000000",
      locale: "fr",
    } satisfies Request);
    expect(calls[2]).toEqual({
      credential: "fake.google.id-token.known",
      link_code: "654321",
      locale: "fr",
    } satisfies Request);
    expect(api.calls("POST /v1/phone-checks")).toHaveLength(0);
    noUnexpected(api);
  });

  test("link code: expired and no code ask for a new code, which is the same call without a code", async ({
    page,
  }) => {
    await fakeGoogle(page);
    const api = await fakeApi(page);
    api.state.google.push({ status: 422, body: refused("credential", "linkCodeRequired") });
    await clickGoogle(page);
    await expect(page).toHaveURL(/\/fr\/code$/);
    api.state.google.push({ status: 422, body: refused("link_code", "expired") });
    await typeCode(page, "111111");
    await expect(page.getByText("Ce code a expiré. Demandez-en un nouveau.")).toBeVisible();
    api.state.google.push({ status: 422, body: refused("link_code", "noCode") });
    await typeCode(page, "222222");
    await expect(page.getByText("Aucun code en cours. Demandez un code.")).toBeVisible();
  });

  const refusals: [string, Reply, string][] = [
    [
      "403 staff or driver",
      { status: 403, body: failure("ACCESS_DENIED") },
      "La connexion avec Google est réservée aux comptes client et commerçant.",
    ],
    [
      "401 bad token",
      { status: 401, body: failure("AUTH_REQUIRED", "invalidCredentials") },
      "Connexion requise ou identifiants incorrects.",
    ],
    [
      "503 Google keys",
      { status: 503, body: failure("PROVIDER_UNAVAILABLE") },
      "Un service externe est indisponible.",
    ],
    [
      "422 other Google account",
      { status: 422, body: refused("credential", "otherGoogleAccount") },
      "Ce compte Apex Delivery est déjà lié à un autre compte Google.",
    ],
  ];
  for (const [name, reply, text] of refusals) {
    test(`${name}: the catalog text is shown, never the server's, and no session`, async ({
      page,
    }) => {
      await fakeGoogle(page);
      const api = await fakeApi(page);
      api.state.google.push(reply);
      await clickGoogle(page);
      await expect(page.locator("main").getByText(text)).toBeVisible();
      await expect(page.getByText("SERVER TEXT")).toHaveCount(0);
      await expect(page).toHaveURL(/\/fr\/connexion$/);
      expect(await page.evaluate(() => localStorage.getItem("fg.mock.session"))).toBeNull();
      noUnexpected(api);
    });
  }

  test("a taken phone is said after the right code, and a refused proof sends back to the phone step", async ({
    page,
  }) => {
    await fakeGoogle(page);
    const api = await fakeApi(page);
    await newPersonToCode(page, api);
    api.state.google.push({ status: 422, body: refused("phone", "phoneTaken") });
    await typeCode(page, "123456");
    await expect(page.getByText("Ce numéro a déjà un compte.")).toBeVisible();

    await page.goto("/fr/connexion");
    await newPersonToCode(page, api);
    api.state.google.push({ status: 422, body: refused("phone_check_id", "invalid") });
    await typeCode(page, "123456");
    await expect(page).toHaveURL(/\/fr\/google-telephone$/);
    await expect(page.getByText(/n'est plus valable/)).toBeVisible();
  });

  test("a reload on the code step forgets the token and goes back to the start", async ({
    page,
  }) => {
    await fakeGoogle(page);
    const api = await fakeApi(page);
    await newPersonToCode(page, api);
    await page.reload();
    await expect(page).toHaveURL(/\/fr\/inscription$/);
    expect(api.calls("POST /v1/sessions/google")).toHaveLength(1);
  });

  test("the sign-up page has the button for an individual and none on the merchant tab", async ({
    page,
  }) => {
    await fakeGoogle(page);
    await fakeApi(page);
    await page.goto("/fr/inscription");
    await formHydrated(page);
    await expect(page.getByRole("button", { name: "Continuer avec Google" })).toBeVisible();
    await page.getByRole("radio", { name: /Commerçant/ }).check({ force: true });
    await expect(page.getByRole("button", { name: "Continuer avec Google" })).toHaveCount(0);
  });

  test.describe("review round 1", () => {
    const home = (page: Page) => page.locator('header a[href="/fr"]').first();
    const google = (api: Awaited<ReturnType<typeof fakeApi>>) =>
      api.calls("POST /v1/sessions/google");

    for (const [name, reply, text] of [
      [
        "403",
        { status: 403, body: failure("ACCESS_DENIED") },
        /réservée aux comptes client et commerçant/,
      ],
      [
        "otherGoogleAccount",
        { status: 422, body: refused("credential", "otherGoogleAccount") },
        /déjà lié à un autre compte Google/,
      ],
    ] as [string, Reply, RegExp][]) {
      test(`S1 ${name} on the code step: the token is dropped, coming back replays nothing`, async ({
        page,
      }) => {
        await fakeGoogle(page);
        const api = await fakeApi(page);
        await newPersonToCode(page, api);
        api.state.google.push(reply);
        await typeCode(page, "123456");
        await expect(page.locator("main").getByText(text)).toBeVisible();
        await home(page).click();
        await expect(page).toHaveURL(/\/fr$/);
        await page.goBack();
        await expect(page).toHaveURL(/\/fr\/inscription$/);
        expect(google(api)).toHaveLength(2);
      });
    }

    test("S1 leaving the flow (logo, then back) drops the token; the planned hop keeps it", async ({
      page,
    }) => {
      await fakeGoogle(page);
      const api = await fakeApi(page);
      await newPersonToCode(page, api);
      await home(page).click();
      await expect(page).toHaveURL(/\/fr$/);
      await page.goBack();
      await expect(page).toHaveURL(/\/fr\/inscription$/);
      expect(google(api)).toHaveLength(1);
    });

    test("S1 cancel: back to W22 keeps the token, back to the sign-in page drops it", async ({
      page,
    }) => {
      await fakeGoogle(page);
      const api = await fakeApi(page);
      await newPersonToCode(page, api);
      await page.goBack();
      await expect(page).toHaveURL(/\/fr\/google-telephone$/);
      await expect(page.locator('main input[name="phone"]')).toBeVisible();
      await page.goBack();
      await expect(page).toHaveURL(/\/fr\/connexion$/);
      await page.goForward();
      await expect(page).toHaveURL(/\/fr\/google-telephone$/);
      await expect(page.locator('main input[name="phone"]')).toHaveCount(0);
    });

    test("S1 success: the token is gone, back to the code step starts over", async ({ page }) => {
      await fakeGoogle(page);
      const api = await fakeApi(page);
      await newPersonToCode(page, api);
      api.state.google.push({ status: 201, body: me() });
      await typeCode(page, "123456");
      await expect(page).toHaveURL(/\/fr\/compte$/);
      await page.goBack();
      await expect(page).not.toHaveURL(/\/code$/);
      expect(google(api)).toHaveLength(2);
    });

    test("S2 an expired token on the phone step: back to the sign-in page, Google button, message, flow cleared", async ({
      page,
    }) => {
      await fakeGoogle(page);
      const api = await fakeApi(page);
      await newPersonToCode(page, api);
      api.state.google.push({ status: 401, body: failure("AUTH_REQUIRED", "invalidCredentials") });
      await typeCode(page, "123456");
      await expect(page).toHaveURL(/\/fr\/connexion$/);
      await expect(page.getByText(/connexion avec Google a expiré/)).toBeVisible();
      await expect(page.getByRole("button", { name: "Continuer avec Google" })).toBeVisible();
      // A new click starts from the token alone: nothing of the old flow is sent.
      api.state.google.push({ status: 422, body: refused("phone_check_id", "phoneRequired") });
      await page.getByRole("button", { name: "Continuer avec Google" }).click();
      await expect(page).toHaveURL(/\/fr\/google-telephone$/);
      expect(google(api)[2]).toEqual({ credential: TOKEN, locale: "fr" } satisfies Request);
    });

    test("S2 an expired token on the link-code step: same way back", async ({ page }) => {
      await fakeGoogle(page);
      const api = await fakeApi(page);
      api.state.google.push({ status: 422, body: refused("credential", "linkCodeRequired") });
      await clickGoogle(page);
      await expect(page).toHaveURL(/\/fr\/code$/);
      api.state.google.push({ status: 401, body: failure("AUTH_REQUIRED", "invalidCredentials") });
      await typeCode(page, "123456");
      await expect(page).toHaveURL(/\/fr\/connexion$/);
      await expect(page.getByText(/connexion avec Google a expiré/)).toBeVisible();
      await expect(page.getByRole("button", { name: "Continuer avec Google" })).toBeVisible();
    });

    test("S3 a 500 on the new-person call keeps the verified code and retries", async ({
      page,
    }) => {
      await fakeGoogle(page);
      const api = await fakeApi(page);
      await newPersonToCode(page, api);
      api.state.google.push({ status: 500, body: failure("INTERNAL_ERROR") });
      await typeCode(page, "123456");
      await expect(page.getByText(/Le service ne répond pas/)).toBeVisible();
      api.state.google.push({ status: 503, body: failure("PROVIDER_UNAVAILABLE") });
      await page.getByRole("button", { name: "Réessayer" }).click();
      await expect(page.getByText(/Le service ne répond pas/)).toBeVisible();
      api.state.google.push({ status: 201, body: me() });
      await page.getByRole("button", { name: "Réessayer" }).click();
      await expect(page).toHaveURL(/\/fr\/compte$/);
    });

    test("S3 a 500 and a 503 on the link code keep the form and the input", async ({ page }) => {
      await fakeGoogle(page);
      const api = await fakeApi(page);
      api.state.google.push({ status: 422, body: refused("credential", "linkCodeRequired") });
      await clickGoogle(page);
      await expect(page).toHaveURL(/\/fr\/code$/);
      for (const reply of [
        { status: 500, body: failure("INTERNAL_ERROR") },
        { status: 503, body: failure("PROVIDER_UNAVAILABLE") },
      ]) {
        api.state.google.push(reply);
        await typeCode(page, "123456");
        await expect(page.getByText(/Le service ne répond pas/)).toBeVisible();
        await expect(page.locator('main input[autocomplete="one-time-code"]')).toBeVisible();
      }
      api.state.google.push({ status: 201, body: me() });
      await typeCode(page, "123456");
      await expect(page).toHaveURL(/\/fr\/compte$/);
    });

    test("S3 a resend refused for good shows its own reason, not 'unavailable'", async ({
      page,
    }) => {
      await page.clock.install();
      await fakeGoogle(page);
      const api = await fakeApi(page);
      api.state.google.push({ status: 422, body: refused("credential", "linkCodeRequired") });
      await clickGoogle(page);
      await expect(page).toHaveURL(/\/fr\/code$/);
      await page.clock.fastForward(61_000);
      api.state.google.push({ status: 422, body: refused("credential", "otherGoogleAccount") });
      await page.getByRole("button", { name: "Renvoyer le code" }).click();
      await expect(page.getByText(/déjà lié à un autre compte Google/)).toBeVisible();
      await expect(page.getByText(/Le service ne répond pas/)).toHaveCount(0);
    });

    test("M5 an old error is cleared when a new attempt starts", async ({ page }) => {
      await fakeGoogle(page);
      const api = await fakeApi(page);
      api.state.google.push({ status: 403, body: failure("ACCESS_DENIED") });
      await clickGoogle(page);
      await expect(page.getByText(/réservée aux comptes client et commerçant/)).toBeVisible();
      api.state.google.push({ status: 201, body: me() });
      await page.getByRole("button", { name: "Continuer avec Google" }).click();
      await expect(page).toHaveURL(/\/fr\/compte$/);
    });
  });
});
