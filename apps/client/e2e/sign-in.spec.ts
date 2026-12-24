import { expect, test } from "@playwright/test";
import {
  askCode,
  codeField,
  fakeApi,
  fill,
  h1,
  me,
  phoneField,
  PHONE,
  refusal,
  signIn,
  tab,
  text,
  typeCode,
} from "./helpers";

const t = text("fr");
const submit = t.auth.googlePhone.submit;

test("APP-01 phone errors: empty, wrong, terms not ticked, with the focus, and nothing sent", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await page.goto("/fr/connexion");
  await page.getByRole("button", { name: submit }).click();
  await expect(page.getByRole("main")).toContainText(t.forms.errors.termsRequired);
  await expect(page.locator('[aria-invalid="true"]')).toHaveCount(2);
  await expect(phoneField(page)).toBeFocused();

  await phoneField(page).fill("123");
  await page.locator("#app-terms").check();
  await page.getByRole("button", { name: submit }).click();
  await expect(page.locator('[aria-invalid="true"]')).toHaveCount(1);
  await expect(phoneField(page)).toBeFocused();

  await phoneField(page).fill("50 000 000");
  await page.locator("#app-terms").uncheck();
  await page.getByRole("button", { name: submit }).click();
  await expect(page.locator("#app-terms")).toBeFocused();
  expect(api.calls).toHaveLength(0);
});

test("APP-01 code right: POST /v1/app/sessions, then the token on the next call and nowhere else", async ({
  page,
}) => {
  const api = await fakeApi(page);
  await signIn(page);
  await expect(page).toHaveURL(/\/fr$/);
  expect(api.sent("POST /v1/phone-checks")[0]!.body).toEqual({
    phone: PHONE,
    purpose: "appSignIn",
  });
  const [session] = api.sent("POST /v1/app/sessions");
  expect(session!.body).toEqual({
    phone: PHONE,
    phone_check_id: "check-1",
    locale: "fr",
    terms_accepted: true,
  });
  expect(session!.authorization).toBeUndefined();
  await expect.poll(() => api.sent("GET /v1/me").at(-1)?.authorization).toBe("Bearer tok-secret-1");
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("tok-secret");
  expect([page.url(), ...api.urls].join(" ")).not.toContain("tok-secret");
});

for (const [name, answer, message] of [
  [
    "wrong",
    refusal(422, "wrong", "code", "RULE_REFUSED", { attempts_left: 4 }),
    "Code incorrect. Il reste 4 essais.",
  ],
  ["expired", refusal(422, "expired", "code"), t.auth.code.results.expired],
  [
    "locked",
    refusal(429, "locked", "code", "TOO_MANY_ATTEMPTS"),
    t.auth.code.results.locked.split("{")[0]!,
  ],
] as const) {
  test(`APP-01 code ${name}: said on the code step, no session asked`, async ({ page }) => {
    const api = await fakeApi(page);
    api.answers["POST /v1/phone-checks/verify"] = () => answer;
    await page.goto("/fr/connexion");
    await askCode(page);
    await typeCode(page, "000000");
    await expect(page.getByRole("alert")).toContainText(message);
    await expect(codeField(page)).toHaveValue("");
    expect(api.sent("POST /v1/app/sessions")).toHaveLength(0);
  });
}

test("APP-01 code resend, and the back arrow and 'change number' return to the number", async ({
  page,
}) => {
  const api = await fakeApi(page);
  api.answers["POST /v1/phone-checks"] = () => ({
    status: 202,
    body: {
      expires_at: new Date(Date.now() + 600_000).toISOString(),
      resend_at: new Date(Date.now()).toISOString(),
    },
  });
  await page.goto("/fr/connexion");
  await askCode(page);
  await page.getByRole("button", { name: t.auth.code.resend }).click();
  await expect(page.getByRole("main")).toContainText(t.auth.code.results.sent);
  expect(api.sent("POST /v1/phone-checks")).toHaveLength(2);

  await page.getByRole("button", { name: t.driverApp.language.back }).click();
  await expect(h1(page)).toHaveText(t.clientApp.signIn.title);
  await expect(phoneField(page)).toHaveValue("50 000 000");
  await askCode(page);
  await page.getByRole("button", { name: t.auth.googlePhone.changePhone }).click();
  await expect(h1(page)).toHaveText(t.clientApp.signIn.title);
});

for (const [name, answer, message] of [
  ["a merchant's number", refusal(422, "notCustomer", "phone"), t.clientApp.signIn.notCustomer],
  ["a lost answer after the code", "lost", t.auth.notices.unavailable],
] as const) {
  test(`APP-01 ${name}: back to the number with the reason, signed out`, async ({ page }) => {
    const api = await fakeApi(page);
    api.answers["POST /v1/app/sessions"] = () => answer;
    await page.goto("/fr/connexion");
    await askCode(page);
    await typeCode(page, "123456");
    await expect(page.getByRole("alert")).toContainText(message);
    await expect(h1(page)).toHaveText(t.clientApp.signIn.title);
    expect(await page.evaluate(() => sessionStorage.getItem("fg-client-dev-token"))).toBeNull();
  });
}

for (const [name, answer] of [
  ["a lost answer", "lost"],
  ["a 500", { status: 500 }],
  ["a 429", { status: 429, headers: { "retry-after": "1" } }],
] as const) {
  test(`APP-01 after ${name} the proof is kept: the next tap needs no second SMS`, async ({
    page,
  }) => {
    const api = await fakeApi(page);
    const signsIn = api.answers["POST /v1/app/sessions"]!;
    api.answers["POST /v1/app/sessions"] = () => answer;
    await page.goto("/fr/connexion");
    await askCode(page);
    await typeCode(page, "123456");
    await expect(h1(page)).toHaveText(t.clientApp.signIn.title);
    api.answers["POST /v1/app/sessions"] = signsIn;
    await page.getByRole("button", { name: t.auth.notices.retry }).click();
    await expect(page).toHaveURL(/\/fr$/);
    expect(api.sent("POST /v1/phone-checks")).toHaveLength(1);
    expect(api.sent("POST /v1/app/sessions").map((call) => call.body)).toEqual([
      expect.objectContaining({ phone: PHONE, phone_check_id: "check-1" }),
      expect.objectContaining({ phone: PHONE, phone_check_id: "check-1" }),
    ]);
  });
}

test("APP-01 a kept proof the server no longer takes: said, and a new code", async ({ page }) => {
  const api = await fakeApi(page);
  api.answers["POST /v1/app/sessions"] = () => "lost";
  await page.goto("/fr/connexion");
  await askCode(page);
  await typeCode(page, "123456");
  await expect(h1(page)).toHaveText(t.clientApp.signIn.title);
  api.answers["POST /v1/app/sessions"] = () => refusal(422, "invalid", "phone_check_id");
  await page.getByRole("button", { name: t.auth.notices.retry }).click();
  await expect(h1(page)).toHaveText(t.auth.code.title);
  await expect(page.getByRole("main")).toContainText(t.clientApp.signIn.newCode);
  await expect.poll(() => api.sent("POST /v1/phone-checks")).toHaveLength(2);
});

test("APP-01 a proof refused right after the code opens a fresh code step", async ({ page }) => {
  const api = await fakeApi(page);
  api.answers["POST /v1/app/sessions"] = () => refusal(422, "invalid", "phone_check_id");
  await page.goto("/fr/connexion");
  await askCode(page);
  await typeCode(page, "123456");
  await expect(page.getByRole("main")).toContainText(t.clientApp.signIn.newCode);
  await expect.poll(() => api.sent("POST /v1/phone-checks")).toHaveLength(2);
  await expect(page.getByRole("textbox")).toHaveValue("");
});

test("APP-01 another number drops the kept proof", async ({ page }) => {
  const api = await fakeApi(page);
  api.answers["POST /v1/app/sessions"] = () => "lost";
  await page.goto("/fr/connexion");
  await askCode(page);
  await typeCode(page, "123456");
  await expect(h1(page)).toHaveText(t.clientApp.signIn.title);
  await phoneField(page).fill("51 000 000");
  await askCode(page, "fr", "51 000 000");
  await page.getByRole("button", { name: t.auth.googlePhone.changePhone }).click();
  // The first number again: its proof is gone too.
  await askCode(page);
  expect(api.sent("POST /v1/app/sessions")).toHaveLength(1);
});

for (const [next, path] of [
  ["/compte/langue", "/fr/compte/langue"],
  // Not the last person's search: another one may be signing in.
  ["/compte/commandes?statut=livrees&q=Sami", "/fr/compte/commandes?statut=livrees"],
  ["https://evil.test/", "/fr/compte"],
  ["//evil.test/", "/fr/compte"],
] as const) {
  test(`APP-01 ?next=${next} lands on ${path}, on this app`, async ({ page, baseURL }) => {
    await fakeApi(page);
    await page.goto(`/fr/connexion?next=${encodeURIComponent(next)}`);
    await askCode(page);
    await typeCode(page, "123456");
    await expect(page).toHaveURL(`${baseURL}${path}`);
  });
}

test("APP-01 R902 the language saved on the account is applied at sign-in", async ({ page }) => {
  const api = await fakeApi(page);
  api.setAccount(me("ar"));
  await page.goto("/fr/connexion");
  await askCode(page);
  await typeCode(page, "123456");
  await expect(page).toHaveURL(/\/ar$/);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(h1(page)).toHaveText(fill(text("ar").clientApp.home.greetingName, { name: "Amel" }));
  await page.goto("/");
  await expect(page).toHaveURL(/\/ar$/);
});

test("APP-01 R902 a language saved in the app is written on the account", async ({ page }) => {
  const api = await fakeApi(page);
  await signIn(page);
  await tab(page, "fr", "account").click();
  await page.getByRole("link", { name: t.profile.language.title }).click();
  await page.locator('input[value="en"]').check();
  await page.getByRole("button", { name: t.driverApp.language.save }).click();
  await expect(page).toHaveURL(/\/en\/compte$/);
  await expect.poll(() => api.sent("PATCH /v1/me")[0]?.body).toEqual({ locale: "en" });
  expect(api.sent("PATCH /v1/me")[0]!.authorization).toBe("Bearer tok-secret-1");
});
