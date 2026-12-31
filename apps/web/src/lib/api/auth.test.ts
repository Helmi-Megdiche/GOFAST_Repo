import { beforeEach, describe, expect, it, vi } from "vitest";
import { CODE_RESEND_DELAY_MS } from "@fastgo/domain";
import {
  GOOGLE_PENDING_KEY,
  SESSION_KEY,
  adoptSession,
  clearSessionCopy,
  expireSession,
  getSession,
  setSession,
  type Session,
} from "../data/session";
import { DRAFT_KEY, emptyDraft, isDraftLocked, saveDraft } from "../order/draft";
import { readJson, useMemoryStorage, writeJson } from "../storage";
import type { components } from "@fastgo/contract";
import { createApiAuth } from "./auth";
import { createApiClient } from "./client";

const NOW = Date.parse("2026-11-16T09:00:00Z");
const CHECK_ID = "5b0f6a1e-3c5d-4f43-9a58-2a7b6a0c9d11";
const PHONE = "+21620123456";

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const noBody = (status: number, headers: Record<string, string> = {}) =>
  new Response(null, { status, headers });
const err = (
  code: string,
  fields: { name: string; reason: string; details?: Record<string, number> }[] = [],
) => ({ error: { code, message: "SERVER TEXT", fields, trace_id: "tr-9" } });
const refused = (name: string, reason: string, details?: Record<string, number>) =>
  err("RULE_REFUSED", [{ name, reason, ...(details ? { details } : {}) }]);

const me = (over: Record<string, unknown> = {}) => ({
  account_id: "acc-1",
  user_id: "acc-1",
  kind: "customer",
  role: null,
  contract: null,
  phone_verified: true,
  email_verified: false,
  password_set: true,
  name: "Amel Test",
  phone: PHONE,
  email: null,
  google: false,
  locale: "ar",
  notifications: {},
  suspended: false,
  ...over,
});

function setup(respond: (request: Request) => Promise<Response> | Response) {
  const fetchImpl = vi.fn(async (request: Request) => respond(request));
  const client = createApiClient({
    fetch: fetchImpl,
    baseUrl: "http://web.test",
    clearSessionOn401: true,
  });
  const auth = createApiAuth(client, { now: () => NOW });
  const sent = () =>
    (fetchImpl.mock.calls as unknown as [Request][]).map(([request]) => ({
      method: request.method,
      path: new URL(request.url).pathname,
      request,
    }));
  return { fetchImpl, auth, sent };
}

const iso = (ms: number) => new Date(ms).toISOString();
const signUpInput = {
  kind: "customer" as const,
  name: "Amel Test",
  phone: "20 123 456",
  password: "motdepasse-ok",
  locale: "fr" as const,
};

let store: Map<string, string>;
beforeEach(() => {
  store = useMemoryStorage();
});

describe("api auth adapter: sign-in (W18)", () => {
  it("201 maps Me to the session copy, with the masked phone and the account language", async () => {
    const { auth, sent } = setup(() => json(201, me()));
    const result = await auth.signIn("20 123 456", "secret-1");
    expect(result).toEqual({
      status: "ok",
      locale: "ar",
      session: {
        accountId: "acc-1",
        userId: "acc-1",
        role: null,
        kind: "customer",
        contract: null,
        phoneVerified: true,
        maskedPhone: "+216 20 ••• 456",
      },
    });
    expect(getSession()).toEqual((result as { session: Session }).session);
    const [call] = sent();
    expect(call?.path).toBe("/v1/sessions");
    expect(call?.method).toBe("POST");
    expect(call?.request.headers.get("content-type")).toContain("application/json");
    expect(call?.request.headers.get("authorization")).toBeNull();
    expect(await call?.request.clone().json()).toEqual({
      identifier: "20 123 456",
      password: "secret-1",
    });
  });

  it("keeps the merchant role and contract, never the full phone", async () => {
    const { auth } = setup(() =>
      json(201, me({ kind: "merchant", role: "user", contract: "validated" })),
    );
    const result = await auth.signIn("a@example.tn", "x");
    expect(result).toMatchObject({
      status: "ok",
      session: { kind: "merchant", role: "user", contract: "validated" },
    });
    expect(store.size).toBeGreaterThan(0); // the check below must be able to fail
    for (const value of store.values()) expect(value).not.toContain("20123456");
  });

  it("a wrong password and an unknown account give the same result", async () => {
    const wrong = setup(() =>
      json(401, err("AUTH_REQUIRED", [{ name: "x", reason: "invalidCredentials" }])),
    );
    const unknown = setup(() =>
      json(401, err("AUTH_REQUIRED", [{ name: "x", reason: "invalidCredentials" }])),
    );
    const a = await wrong.auth.signIn("20 123 456", "bad");
    const b = await unknown.auth.signIn("99 999 999", "bad");
    expect(a).toEqual({ status: "invalidCredentials" });
    expect(b).toEqual(a);
    expect(getSession()).toBeNull();
  });

  it("a 401 for a wrong password does not drop the copy of an existing session (finding 6)", async () => {
    const copy: Session = {
      accountId: "acc-keep",
      userId: "acc-keep",
      role: null,
      kind: "customer",
      contract: null,
      phoneVerified: true,
      maskedPhone: "+216 ** *** 456",
    };
    setSession(copy);
    const { auth } = setup(() =>
      json(401, err("AUTH_REQUIRED", [{ name: "x", reason: "invalidCredentials" }])),
    );
    expect(await auth.signIn("20 123 456", "bad")).toEqual({ status: "invalidCredentials" });
    expect(getSession()).toEqual(copy);
  });

  it("a staff account is refused as a customer session and its cookie is dropped", async () => {
    const { auth, sent } = setup((request) =>
      request.method === "DELETE" ? noBody(204) : json(201, me({ kind: "staff", role: "ops" })),
    );
    expect(await auth.signIn("staff@example.tn", "x")).toEqual({ status: "invalidCredentials" });
    expect(getSession()).toBeNull();
    expect(sent().map((call) => call.method)).toEqual(["POST", "DELETE"]);
  });
});

describe("api auth adapter: 429, 5xx and cuts for every write", () => {
  const calls: [string, (a: ReturnType<typeof setup>["auth"]) => Promise<{ status: string }>][] = [
    ["signIn", (a) => a.signIn("20 123 456", "x")],
    ["sendCode", (a) => a.sendCode("20 123 456", "signUp")],
    ["signUp", (a) => a.signUp(signUpInput, CHECK_ID)],
    ["resetPassword", (a) => a.resetPassword("20 123 456", CHECK_ID, "motdepasse-ok")],
  ];

  it.each(calls)("%s: 429 with Retry-After 30 gives one wait with retryAt", async (_name, run) => {
    const { auth } = setup(() => json(429, err("TOO_MANY_ATTEMPTS"), { "retry-after": "30" }));
    expect(await run(auth)).toEqual({ status: "wait", retryAt: iso(NOW + 30_000) });
  });

  it.each(calls)("%s: 429 without Retry-After uses the resend delay", async (_name, run) => {
    const { auth } = setup(() => json(429, err("TOO_MANY_ATTEMPTS")));
    expect(await run(auth)).toEqual({ status: "wait", retryAt: iso(NOW + CODE_RESEND_DELAY_MS) });
  });

  it.each(calls)("%s: 500 and 503 give unavailable, never ok", async (_name, run) => {
    for (const status of [500, 503]) {
      const { auth } = setup(() => json(status, err("INTERNAL_ERROR")));
      expect(await run(auth)).toEqual({ status: "unavailable" });
    }
  });

  it.each(calls.filter(([name]) => name !== "signUp"))(
    "%s: a cut connection gives unavailable",
    async (_name, run) => {
      const { auth } = setup(() => {
        throw new TypeError("offline");
      });
      expect(await run(auth)).toEqual({ status: "unavailable" });
    },
  );
});

describe("api auth adapter: phone code (W20)", () => {
  it("send: 202 gives sent, with the normalized phone and the purpose in the body", async () => {
    const { auth, sent } = setup(() =>
      json(202, { expires_at: "2026-11-16T09:10:00Z", resend_at: "2026-11-16T09:01:00Z" }),
    );
    expect(await auth.sendCode("20 123 456", "reset")).toEqual({
      status: "sent",
      expiresAt: "2026-11-16T09:10:00Z",
      resendAt: "2026-11-16T09:01:00Z",
    });
    const [call] = sent();
    expect(call?.path).toBe("/v1/phone-checks");
    expect(await call?.request.clone().json()).toEqual({ phone: PHONE, purpose: "reset" });
  });

  it("send: 400 gives invalidTarget", async () => {
    const { auth } = setup(() => json(400, err("VALIDATION_FAILED")));
    expect(await auth.sendCode("20 123 456", "signUp")).toEqual({ status: "invalidTarget" });
  });

  it("verify: 200 gives ok with the proof, which is kept out of storage", async () => {
    const map = store;
    const { auth, sent } = setup(() =>
      json(200, { phone_check_id: CHECK_ID, valid_until: "2026-11-16T09:15:00Z" }),
    );
    expect(await auth.verifyCode("20 123 456", "signUp", "123456")).toEqual({
      status: "ok",
      checkId: CHECK_ID,
    });
    expect([...map.values()].join("")).not.toContain(CHECK_ID);
    const [call] = sent();
    expect(call?.path).toBe("/v1/phone-checks/verify");
    expect(await call?.request.clone().json()).toEqual({
      phone: PHONE,
      purpose: "signUp",
      code: "123456",
    });
  });

  it.each([
    ["wrong", { attempts_left: 3 }, { status: "wrong", attemptsLeft: 3 }],
    ["wrong", undefined, { status: "wrong", attemptsLeft: 0 }],
    ["expired", { attempts_left: 4 }, { status: "expired" }],
    ["noCode", undefined, { status: "noCode" }],
  ])("verify: 422 %s %j maps to %j", async (reason, details, expected) => {
    const { auth } = setup(() => json(422, refused("code", reason, details)));
    expect(await auth.verifyCode("20 123 456", "signUp", "000000")).toEqual(expected);
  });

  it("verify: an unknown reason is generic (unavailable), the server text is never returned", async () => {
    const { auth } = setup(() => json(422, refused("code", "somethingNew")));
    const result = await auth.verifyCode("20 123 456", "signUp", "000000");
    expect(result).toEqual({ status: "unavailable" });
    expect(JSON.stringify(result)).not.toContain("SERVER TEXT");
  });

  it("verify: 429 is locked until Retry-After", async () => {
    const { auth } = setup(() => json(429, err("TOO_MANY_ATTEMPTS"), { "retry-after": "900" }));
    expect(await auth.verifyCode("20 123 456", "signUp", "000000")).toEqual({
      status: "locked",
      retryAt: iso(NOW + 900_000),
    });
  });

  it("a known and an unknown phone get the same results for send, verify and reset", async () => {
    const outcomes = async (phone: string) => {
      const answers = [
        json(202, { expires_at: "2026-11-16T09:10:00Z", resend_at: "2026-11-16T09:01:00Z" }),
        json(422, refused("code", "wrong", { attempts_left: 4 })),
        noBody(204),
      ];
      const { auth } = setup(() => answers.shift() as Response);
      return [
        await auth.sendCode(phone, "reset"),
        await auth.verifyCode(phone, "reset", "000000"),
        await auth.resetPassword(phone, CHECK_ID, "motdepasse-ok"),
      ];
    };
    expect(await outcomes("20 123 456")).toEqual(await outcomes("99 999 999"));
  });
});

describe("api auth adapter: sign-up (W19)", () => {
  it("201 creates the session copy; the body has email null, the proof, the terms and the language", async () => {
    const { auth, sent } = setup(() => json(201, me({ locale: "fr" })));
    const result = await auth.signUp(signUpInput, CHECK_ID);
    expect(result).toMatchObject({ status: "created", session: { accountId: "acc-1" } });
    expect(getSession()?.accountId).toBe("acc-1");
    const [call] = sent();
    expect(call?.path).toBe("/v1/accounts");
    expect(await call?.request.clone().json()).toEqual({
      kind: "customer",
      name: "Amel Test",
      phone: PHONE,
      phone_check_id: CHECK_ID,
      email: null,
      password: "motdepasse-ok",
      locale: "fr",
      terms_accepted: true,
    });
  });

  it.each([
    ["phoneTaken", refused("phone", "phoneTaken"), "phoneTaken"],
    ["passwordTooShort", refused("password", "passwordTooShort"), "tooShort"],
    ["passwordTooEasy", refused("password", "passwordTooEasy"), "tooEasy"],
    ["a lost or used proof", refused("phone_check_id", "notVerified"), "notVerified"],
  ])("422 %s maps to %s", async (_label, body, status) => {
    const { auth } = setup(() => json(422, body));
    expect(await auth.signUp(signUpInput, CHECK_ID)).toEqual({ status });
  });

  it("without a proof it asks for the code again and sends nothing", async () => {
    const { auth, fetchImpl } = setup(() => json(201, me()));
    expect(await auth.signUp(signUpInput, undefined)).toEqual({ status: "notVerified" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("Change A: a lost answer is settled by GET /v1/me; a 200 means the account was created", async () => {
    const { auth, sent } = setup((request) => {
      if (request.method === "POST") throw new TypeError("offline");
      return json(200, me({ locale: "fr" }));
    });
    const result = await auth.signUp(signUpInput, CHECK_ID);
    expect(result).toMatchObject({ status: "created", session: { accountId: "acc-1" } });
    expect(sent().map((call) => `${call.method} ${call.path}`)).toEqual([
      "POST /v1/accounts",
      "GET /v1/me",
    ]);
    expect(getSession()?.accountId).toBe("acc-1");
  });

  it("Change A: a lost answer and a 401 on /v1/me gives unavailable", async () => {
    const { auth } = setup((request) => {
      if (request.method === "POST") throw new TypeError("offline");
      return json(401, err("AUTH_REQUIRED"));
    });
    expect(await auth.signUp(signUpInput, CHECK_ID)).toEqual({ status: "unavailable" });
    expect(getSession()).toBeNull();
  });

  it("Change A: a lost answer and a second cut gives unavailable", async () => {
    const { auth } = setup(() => {
      throw new TypeError("offline");
    });
    expect(await auth.signUp(signUpInput, CHECK_ID)).toEqual({ status: "unavailable" });
  });

  const stale: Session = {
    accountId: "acc-old",
    userId: "acc-old",
    role: null,
    kind: "customer",
    contract: null,
    phoneVerified: true,
    maskedPhone: "+216 ** *** 456",
  };

  it("Change A: a stale local copy never makes 'created' when both calls are cut (RV-12)", async () => {
    setSession(stale);
    const { auth } = setup(() => {
      throw new TypeError("offline");
    });
    expect(await auth.signUp(signUpInput, CHECK_ID)).toEqual({ status: "unavailable" });
  });

  it("Change A: a stale local copy and a 503 on /v1/me gives unavailable", async () => {
    setSession(stale);
    const { auth } = setup((request) => {
      if (request.method === "POST") throw new TypeError("offline");
      return json(503, err("INTERNAL_ERROR"));
    });
    expect(await auth.signUp(signUpInput, CHECK_ID)).toEqual({ status: "unavailable" });
  });

  it("Change A: another account's cookie (a different phone) gives unavailable, not created", async () => {
    const { auth } = setup((request) => {
      if (request.method === "POST") throw new TypeError("offline");
      return json(200, me({ account_id: "acc-other", phone: "+21699999999" }));
    });
    expect(await auth.signUp(signUpInput, CHECK_ID)).toEqual({ status: "unavailable" });
    expect(getSession()?.accountId).not.toBe("acc-other");
  });

  it("a 400 or a 403 goes back to the form (notVerified), so a retry cannot loop", async () => {
    for (const status of [400, 403]) {
      const { auth } = setup(() => json(status, err("VALIDATION_FAILED")));
      expect(await auth.signUp(signUpInput, CHECK_ID)).toEqual({ status: "notVerified" });
    }
  });
});

describe("api auth adapter: password reset (W21)", () => {
  it("204 gives ok, body has phone, proof and new password", async () => {
    const { auth, sent } = setup(() => noBody(204));
    expect(await auth.resetPassword("20 123 456", CHECK_ID, "nouveau-mdp-1")).toEqual({
      status: "ok",
    });
    const [call] = sent();
    expect(call?.path).toBe("/v1/password-resets");
    expect(await call?.request.clone().json()).toEqual({
      phone: PHONE,
      phone_check_id: CHECK_ID,
      new_password: "nouveau-mdp-1",
    });
  });

  it("422 passwordTooShort gives tooShort, passwordTooEasy tooEasy (SEC4 R101); another 422 gives notVerified", async () => {
    const short = setup(() => json(422, refused("new_password", "passwordTooShort")));
    expect(await short.auth.resetPassword("20 123 456", CHECK_ID, "x")).toEqual({
      status: "tooShort",
    });
    const easy = setup(() => json(422, refused("new_password", "passwordTooEasy")));
    expect(await easy.auth.resetPassword("20 123 456", CHECK_ID, "1234567890")).toEqual({
      status: "tooEasy",
    });
    const gone = setup(() => json(422, refused("phone_check_id", "notVerified")));
    expect(await gone.auth.resetPassword("20 123 456", CHECK_ID, "motdepasse-ok")).toEqual({
      status: "notVerified",
    });
  });

  it("Change A: a retry with the same proof that gets 422 after an unavailable says maybeChanged", async () => {
    const answers: (() => Response)[] = [
      () => {
        throw new TypeError("offline");
      },
      () => json(422, refused("phone_check_id", "notVerified")),
    ];
    const { auth } = setup(() => answers.shift()!());
    expect(await auth.resetPassword("20 123 456", CHECK_ID, "motdepasse-ok")).toEqual({
      status: "unavailable",
    });
    expect(await auth.resetPassword("20 123 456", CHECK_ID, "motdepasse-ok")).toEqual({
      status: "maybeChanged",
    });
  });

  it("a 422 for a different proof after an unavailable stays notVerified", async () => {
    const answers: (() => Response)[] = [
      () => json(503, err("INTERNAL_ERROR")),
      () => json(422, refused("phone_check_id", "notVerified")),
    ];
    const { auth } = setup(() => answers.shift()!());
    await auth.resetPassword("20 123 456", CHECK_ID, "motdepasse-ok");
    expect(
      await auth.resetPassword(
        "20 123 456",
        "11111111-1111-4111-8111-111111111111",
        "motdepasse-ok",
      ),
    ).toEqual({ status: "notVerified" });
  });

  it("without a proof it asks for the code again and sends nothing", async () => {
    const { auth, fetchImpl } = setup(() => noBody(204));
    expect(await auth.resetPassword("20 123 456", undefined, "x")).toEqual({
      status: "notVerified",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("api auth adapter: session copy", () => {
  const stored: Session = {
    accountId: "acc-1",
    userId: "acc-1",
    role: null,
    kind: "customer",
    contract: null,
    phoneVerified: true,
    maskedPhone: "+216 20 ••• 456",
  };

  it("refreshSession: 200 updates the copy from Me", async () => {
    const { auth } = setup(() =>
      json(200, me({ kind: "merchant", role: "admin", contract: "pending" })),
    );
    const session = await auth.refreshSession();
    expect(session).toMatchObject({ kind: "merchant", role: "admin", contract: "pending" });
    expect(getSession()).toEqual(session);
  });

  it("refreshSession: 401 clears the copy and returns null", async () => {
    setSession(stored);
    const { auth } = setup(() => json(401, err("AUTH_REQUIRED")));
    expect(await auth.refreshSession()).toBeNull();
    expect(getSession()).toBeNull();
  });

  it("GH-143 refreshSession: an answer after the sign-out never comes back, over nobody or the next person", async () => {
    for (const next of [null, { ...stored, accountId: "acc-next", userId: "usr-next" }]) {
      setSession(stored);
      const { auth } = setup(() => {
        clearSessionCopy();
        if (next) adoptSession(next);
        return json(200, me({}));
      });
      expect(await auth.refreshSession()).toEqual(next);
      expect(getSession()).toEqual(next);
    }
  });

  it("GH-143 refreshSession: an answer older than an expiry leaves the session ended and the draft locked", async () => {
    setSession(stored);
    const draft = saveDraft(emptyDraft());
    const { auth } = setup(() => {
      expireSession();
      return json(200, me({}));
    });
    expect(await auth.refreshSession()).toBeNull();
    expect(getSession()).toBeNull();
    expect(isDraftLocked(draft.idempotencyKey)).toBe(true);
  });

  it("GH-575 refreshSession: a late 200 for A after B signed in does not replace B", async () => {
    const next = { ...stored, accountId: "acc-next", userId: "usr-next" };
    const { auth } = setup(() => {
      adoptSession(next);
      return json(200, me({}));
    });
    expect(await auth.refreshSession()).toEqual(next);
    expect(getSession()).toEqual(next);
  });

  it("GH-575 refreshSession is a re-read: an older request's 401 still ends the session", async () => {
    setSession({ ...stored, accountId: "acc-1", userId: "acc-1" });
    const { auth } = setup(() => json(200, me({})));
    const client = createApiClient({
      baseUrl: "http://web.test",
      clearSessionOn401: true,
      fetch: async () => {
        await auth.refreshSession();
        return json(401, err("AUTH_REQUIRED"));
      },
    });
    await client.GET("/v1/health");
    expect(getSession()).toBeNull();
  });

  it("refreshSession: a cut keeps the copy (nothing is known)", async () => {
    setSession(stored);
    const { auth } = setup(() => {
      throw new TypeError("offline");
    });
    expect(await auth.refreshSession()).toEqual(stored);
  });

  it.each([204, 401])(
    "R101 signOut: a %i ends the session, the copy and the draft",
    async (code) => {
      setSession(stored);
      saveDraft(emptyDraft(), NOW);
      writeJson(GOOGLE_PENDING_KEY, {});
      const { auth, sent } = setup(() =>
        code === 204 ? noBody(204) : json(401, err("AUTH_REQUIRED")),
      );
      expect(await auth.signOut()).toEqual({ ok: true });
      expect(sent().map((call) => `${call.method} ${call.path}`)).toEqual(["DELETE /v1/sessions"]);
      expect(getSession()).toBeNull();
      expect(readJson(DRAFT_KEY)).toBeNull();
      expect(readJson(GOOGLE_PENDING_KEY)).toBeNull();
    },
  );

  it.each([
    [
      "a cut",
      () => {
        throw new TypeError("offline");
      },
    ],
    ["a 500", () => json(500, err("INTERNAL_ERROR"))],
    ["a 503", () => json(503, err("INTERNAL_ERROR"))],
    ["a 429", () => json(429, err("TOO_MANY_ATTEMPTS"))],
  ])("R101 signOut: %s is not ok, the person stays signed in", async (_label, respond) => {
    setSession(stored);
    saveDraft(emptyDraft(), NOW);
    writeJson(GOOGLE_PENDING_KEY, {});
    const { auth } = setup(respond as () => Response);
    expect(await auth.signOut()).toEqual({ ok: false });
    expect(getSession()).toEqual(stored);
    expect(readJson(DRAFT_KEY)).not.toBeNull();
    expect(readJson(GOOGLE_PENDING_KEY)).not.toBeNull();
  });

  it("R101 signOut: an answer after another sign-in leaves the next person's copy", async () => {
    setSession(stored);
    const next = { ...stored, accountId: "acc-2", userId: "acc-2" };
    const { auth } = setup(() => {
      adoptSession(next);
      return noBody(204);
    });
    expect(await auth.signOut()).toEqual({ ok: false });
    expect(getSession()).toEqual(next);
  });

  it("the copy key is the one the pages read", () => {
    expect(SESSION_KEY).toBe("fg.mock.session");
  });
});

describe("api auth adapter: Google sign-in (ESP-09, T07, R103)", () => {
  type Body = components["schemas"]["GoogleSignInRequest"];
  const TOKEN = "fake.google.id-token";
  const sendBody = async (request: Request) => (await request.clone().json()) as Body;
  const google = (respond: (request: Request) => Response) =>
    setup((request) =>
      new URL(request.url).pathname === "/v1/sessions/google" ? respond(request) : noBody(501),
    );

  it("googleAvailable follows the client id, which is never an empty string", () => {
    const client = createApiClient({ fetch: async () => noBody(501), baseUrl: "http://web.test" });
    expect(createApiAuth(client).googleAvailable).toBe(false);
    expect(createApiAuth(client, { googleClientId: "" }).googleAvailable).toBe(false);
    expect(createApiAuth(client, { googleClientId: "  " }).googleClientId).toBeNull();
    const on = createApiAuth(client, { googleClientId: "fake.apps.googleusercontent.com" });
    expect([on.googleAvailable, on.googleClientId]).toEqual([
      true,
      "fake.apps.googleusercontent.com",
    ]);
  });

  it("a known identity: 201 sends the credential and the locale only, and keeps the display copy", async () => {
    const { auth, sent, fetchImpl } = google(() => json(201, me({ locale: "ar" })));
    const result = await auth.googleSession({ credential: TOKEN, locale: "ar" });
    expect(result).toMatchObject({ status: "ok", locale: "ar", session: { accountId: "acc-1" } });
    expect(sent().map((c) => `${c.method} ${c.path}`)).toEqual(["POST /v1/sessions/google"]);
    const body = await sendBody((fetchImpl.mock.calls[0] as unknown as [Request])[0]);
    expect(body).toEqual({ credential: TOKEN, locale: "ar" } satisfies Body);
    expect(getSession()?.accountId).toBe("acc-1");
    // The ID token is held by the caller only: not in storage.
    expect(JSON.stringify([...store.entries()])).not.toContain(TOKEN);
  });

  it("a new person: 422 phone_check_id phoneRequired, then the phone, the proof, the terms and the locale", async () => {
    let n = 0;
    const { auth, fetchImpl } = google(() =>
      ++n === 1 ? json(422, refused("phone_check_id", "phoneRequired")) : json(201, me()),
    );
    expect(await auth.googleSession({ credential: TOKEN, locale: "fr" })).toEqual({
      status: "phoneRequired",
    });
    const result = await auth.googleSession({
      credential: TOKEN,
      locale: "fr",
      phone: "55 123 456",
      phoneCheckId: CHECK_ID,
      termsAccepted: true,
    });
    expect(result.status).toBe("ok");
    const body = await sendBody((fetchImpl.mock.calls[1] as unknown as [Request])[0]);
    expect(body).toEqual({
      credential: TOKEN,
      phone: "+21655123456",
      phone_check_id: CHECK_ID,
      terms_accepted: true,
      locale: "fr",
    } satisfies Body);
  });

  it("a phone that cannot be normalized is never sent: phoneInvalid, no call", async () => {
    const { auth, sent } = google(() => json(201, me()));
    const result = await auth.googleSession({
      credential: TOKEN,
      locale: "fr",
      phone: "12 34",
      phoneCheckId: CHECK_ID,
      termsAccepted: true,
    });
    expect(result).toEqual({ status: "phoneInvalid" });
    expect(sent()).toEqual([]);
  });

  it("a known e-mail: 422 credential linkCodeRequired, then the same credential with link_code", async () => {
    let n = 0;
    const { auth, fetchImpl } = google(() =>
      ++n === 1 ? json(422, refused("credential", "linkCodeRequired")) : json(201, me()),
    );
    expect(await auth.googleSession({ credential: TOKEN, locale: "en" })).toEqual({
      status: "linkCodeRequired",
    });
    expect(
      (await auth.googleSession({ credential: TOKEN, locale: "en", linkCode: "123456" })).status,
    ).toBe("ok");
    const body = await sendBody((fetchImpl.mock.calls[1] as unknown as [Request])[0]);
    expect(body).toEqual({ credential: TOKEN, link_code: "123456", locale: "en" } satisfies Body);
  });

  it.each([
    [refused("link_code", "wrong", { attempts_left: 2 }), { status: "linkWrong", attemptsLeft: 2 }],
    [refused("link_code", "expired"), { status: "linkExpired" }],
    [refused("link_code", "noCode"), { status: "linkNoCode" }],
    [refused("credential", "otherGoogleAccount"), { status: "otherGoogleAccount" }],
    [refused("terms_accepted", "termsRequired"), { status: "termsRequired" }],
    [refused("phone", "phoneTaken"), { status: "phoneTaken" }],
    [refused("phone_check_id", "invalid"), { status: "phoneCheckInvalid" }],
    [refused("phone_check_id", "phoneRequired"), { status: "phoneRequired" }],
  ])("422 %j", async (payload, expected) => {
    const { auth } = google(() => json(422, payload));
    expect(await auth.googleSession({ credential: TOKEN, locale: "fr" })).toEqual(expected);
  });

  it("403 staff or driver, 401 bad token, 503 Google keys: each its own result, no session copy", async () => {
    const cases = [
      [json(403, err("ACCESS_DENIED")), "forbidden"],
      [
        json(401, err("AUTH_REQUIRED", [{ name: "credential", reason: "invalidCredentials" }])),
        "invalidCredential",
      ],
      [json(503, err("PROVIDER_UNAVAILABLE")), "providerUnavailable"],
      [json(500, err("INTERNAL_ERROR")), "unavailable"],
    ] as const;
    for (const [response, status] of cases) {
      const { auth } = google(() => response.clone());
      expect((await auth.googleSession({ credential: TOKEN, locale: "fr" })).status).toBe(status);
    }
    expect(getSession()).toBeNull();
  });

  it("429 gives one wait from Retry-After; a cut is unavailable; a staff Me is refused", async () => {
    const wait = google(() => json(429, err("TOO_MANY_ATTEMPTS"), { "retry-after": "30" }));
    expect(await wait.auth.googleSession({ credential: TOKEN, locale: "fr" })).toEqual({
      status: "wait",
      retryAt: iso(NOW + 30_000),
    });
    const cut = setup(() => {
      throw new TypeError("fetch failed");
    });
    expect((await cut.auth.googleSession({ credential: TOKEN, locale: "fr" })).status).toBe(
      "unavailable",
    );
    const staff = google(() => json(201, me({ kind: "agent" })));
    expect((await staff.auth.googleSession({ credential: TOKEN, locale: "fr" })).status).toBe(
      "forbidden",
    );
    expect(getSession()).toBeNull();
  });
});

describe("api auth adapter: the merchant's invoice fields (PRO-01, FIN-01)", () => {
  const merchant = { ...signUpInput, kind: "merchant" as const };
  const body = async (input: Parameters<ReturnType<typeof setup>["auth"]["signUp"]>[0]) => {
    const { auth, sent } = setup(() => json(201, me({ kind: "merchant", role: "admin" })));
    await auth.signUp(input, CHECK_ID);
    return (await sent()[0]!.request.clone().json()) as Record<string, unknown>;
  };

  it("PRO-01: sends the fields given, and none when empty", async () => {
    expect(
      await body({ ...merchant, taxNumber: "1234567A", billingAddress: "5 rue Exemple" }),
    ).toMatchObject({ tax_number: "1234567A", billing_address: "5 rue Exemple" });
    const bare = await body(merchant);
    expect(bare).not.toHaveProperty("tax_number");
    expect(bare).not.toHaveProperty("billing_address");
  });

  it("PRO-01: a 400 on one of them is said as such, not as an unverified phone", async () => {
    for (const name of ["tax_number", "billing_address"]) {
      const { auth } = setup(() =>
        json(400, err("VALIDATION_FAILED", [{ name, reason: "invalid" }])),
      );
      expect(await auth.signUp(merchant, CHECK_ID)).toEqual({ status: "companyRefused" });
    }
    const { auth } = setup(() =>
      json(400, err("VALIDATION_FAILED", [{ name: "name", reason: "maxLength" }])),
    );
    expect(await auth.signUp(merchant, CHECK_ID)).toEqual({ status: "notVerified" });
  });
});

describe("SEC2 PRO-01 R101: joining a company", () => {
  const INVITATION = {
    id: "0b6f7f0e-1111-4222-8333-444455550001",
    company_name: "Boutique Test",
    role: "admin",
    expires_at: "2026-11-20T09:00:00Z",
  };
  const input = {
    invitationId: INVITATION.id,
    phone: "20 123 456",
    password: "long-enough-pass",
    locale: "ar" as const,
  };

  it("SEC2: opens the invitations of the phone with the proof", async () => {
    const { auth, sent } = setup(() => json(200, [INVITATION]));
    expect(await auth.openTeamInvitations("20 123 456", CHECK_ID)).toEqual({
      status: "ok",
      invitations: [
        {
          id: INVITATION.id,
          companyName: "Boutique Test",
          role: "admin",
          expiresAt: INVITATION.expires_at,
        },
      ],
    });
    expect(sent()[0]).toMatchObject({ method: "POST", path: "/v1/team-invitations/open" });
    expect(await sent()[0]!.request.json()).toEqual({ phone: PHONE, phone_check_id: CHECK_ID });
  });

  it("SEC2: accepts with the body of the contract and signs the person in", async () => {
    const body = me({ kind: "merchant", role: "admin", contract: "pending", user_id: "usr-9" });
    const { auth, sent } = setup(() => json(201, body));
    const result = await auth.acceptTeamInvitation(input, CHECK_ID);
    expect(result).toMatchObject({ status: "created", session: { userId: "usr-9" } });
    expect(getSession()?.role).toBe("admin");
    expect(await sent()[0]!.request.json()).toEqual({
      invitation_id: INVITATION.id,
      phone: PHONE,
      phone_check_id: CHECK_ID,
      password: "long-enough-pass",
      locale: "ar",
      terms_accepted: true,
    });
  });

  it.each([
    ["phoneTaken", 422, refused("phone", "phoneTaken")],
    ["notVerified", 422, refused("phone_check_id", "invalid")],
    ["unavailable", 500, err("INTERNAL")],
  ])("SEC2: both calls say %s", async (status, code, body) => {
    const { auth } = setup(() => json(code, body));
    expect(await auth.openTeamInvitations(PHONE, CHECK_ID)).toEqual({ status });
    expect(await auth.acceptTeamInvitation(input, CHECK_ID)).toEqual({ status });
    expect(getSession()).toBeNull();
  });

  it("SEC2: a short password, an ended invitation and a wait have their own answers", async () => {
    const short = setup(() => json(422, refused("password", "passwordTooShort")));
    expect(await short.auth.acceptTeamInvitation(input, CHECK_ID)).toEqual({ status: "tooShort" });
    const easy = setup(() => json(422, refused("password", "passwordTooEasy")));
    expect(await easy.auth.acceptTeamInvitation(input, CHECK_ID)).toEqual({ status: "tooEasy" });
    const ended = setup(() => json(404, err("NOT_FOUND")));
    expect(await ended.auth.acceptTeamInvitation(input, CHECK_ID)).toEqual({ status: "gone" });
    const wait = setup(() => json(429, err("TOO_MANY_ATTEMPTS"), { "retry-after": "60" }));
    expect(await wait.auth.acceptTeamInvitation(input, CHECK_ID)).toEqual({
      status: "wait",
      retryAt: iso(NOW + 60_000),
    });
  });

  it("SEC2: without a proof nothing is sent", async () => {
    const { auth, fetchImpl } = setup(() => json(200, []));
    expect(await auth.openTeamInvitations(PHONE, undefined)).toEqual({ status: "notVerified" });
    expect(await auth.acceptTeamInvitation(input, undefined)).toEqual({ status: "notVerified" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("SEC2: a lost answer is created only when the server says who is signed in", async () => {
    for (const [phone, status] of [
      [PHONE, "created"],
      ["+21620999999", "unavailable"],
    ]) {
      const { auth } = setup((request) => {
        if (request.method === "POST") throw new TypeError("cut");
        return json(200, me({ kind: "merchant", role: "user", contract: "pending", phone }));
      });
      expect((await auth.acceptTeamInvitation(input, CHECK_ID)).status).toBe(status);
    }
  });
});
