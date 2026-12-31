import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { components, ErrorBody, ErrorCode } from "@fastgo/contract";
import { setClock } from "../order/clock";
import { useMemoryStorage } from "../storage";
import { getSession, setSession, signOut, type Session } from "../data/session";
import { DRAFT_KEY, isDraftLocked, loadDraft, saveDraft } from "../order/draft";
import { apiReadyDraft } from "../order/test-draft";
import { codeOfKey, placedHere, rememberKey, rememberPlaced } from "../order/placed-here";
import { readJson } from "../storage";
import { AuthRequiredError, NetworkError, PersonLeftError, ServerError } from "./errors";
import { createApiClient } from "./client";
import { createApiProfile } from "./profile";

/**
 * GH-20 (20-d): the profile on the real API (GET and PATCH /v1/me). Fake fetch, no network. Every
 * status code the contract lists for the two routes has a case. R902 / RV-17: the language is
 * saved with a body that is exactly {locale}. Values are distinct on purpose so a swapped field fails.
 */

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
/** An error body typed on the contract: a code or a field that is not in it does not compile. */
const err = (code: ErrorCode, fields: components["schemas"]["FieldError"][] = []): ErrorBody => ({
  error: { code, message: "x", fields, trace_id: "tr-7" },
});

const SESSION = { accountId: "acc-1", userId: "usr-1" } as unknown as Session;

function me(over: Record<string, unknown> = {}) {
  return {
    account_id: "0b6f7f0e-1111-4222-8333-444455556666",
    user_id: "0b6f7f0e-1111-4222-8333-444455557777",
    kind: "customer",
    role: null,
    contract: null,
    phone_verified: true,
    email_verified: true,
    password_set: true,
    name: "Amel Test",
    phone: "+21698000001",
    email: "amel@example.test",
    google: false,
    locale: "ar",
    notifications: { sms: true, email: false, offers: true },
    suspended: false,
    ...over,
  };
}

type Call = { method: string; path: string; body: string };

function setup(respond: (call: Call) => Promise<Response> | Response, now?: () => number) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (request: Request) => {
    const call: Call = {
      method: request.method,
      path: new URL(request.url).pathname,
      body: await request.text(),
    };
    calls.push(call);
    return respond(call);
  });
  const profile = createApiProfile(
    createApiClient({ fetch: fetchImpl, baseUrl: "http://web.test" }),
    now,
  );
  return { calls, profile };
}

beforeEach(() => useMemoryStorage());

/** ESP-02: the closing carries the password of the account. */
const PROOF = { password: "fastgo-demo-2026" };

describe("api profile adapter, read (GET /v1/me)", () => {
  it("200 maps every field of the person, nothing defaulted", async () => {
    const { profile, calls } = setup(() => json(200, me()));
    expect(await profile.get(SESSION)).toEqual({
      name: "Amel Test",
      phone: "+21698000001",
      email: "amel@example.test",
      google: false,
      locale: "ar",
      notifications: { sms: true, email: false, offers: true },
      phoneVerified: true,
      emailVerified: true,
      passwordSet: true,
    });
    expect(calls).toEqual([{ method: "GET", path: "/v1/me", body: "" }]);
  });

  it("200 keeps null name, phone and e-mail as null and an unverified phone as false (RV-28)", async () => {
    const { profile } = setup(() =>
      json(200, me({ name: null, phone: null, email: null, phone_verified: false })),
    );
    const result = await profile.get(SESSION);
    expect(result.name).toBeNull();
    expect(result.phone).toBeNull();
    expect(result.email).toBeNull();
    expect(result.phoneVerified).toBe(false);
  });

  it("401 throws AuthRequiredError (the screen goes to sign-in)", async () => {
    const { profile } = setup(() => json(401, err("AUTH_REQUIRED")));
    await expect(profile.get(SESSION)).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it("500 throws ServerError with the trace id and no server text", async () => {
    const { profile } = setup(() => json(500, err("INTERNAL_ERROR")));
    const failure = await profile.get(SESSION).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ServerError);
    expect((failure as ServerError).traceId).toBe("tr-7");
    expect((failure as Error).message).not.toContain("x");
  });

  it("any other status (404, 502) throws ServerError", async () => {
    for (const status of [404, 502]) {
      const { profile } = setup(() => json(status, err("PROVIDER_UNAVAILABLE")));
      await expect(profile.get(SESSION)).rejects.toBeInstanceOf(ServerError);
    }
  });

  it("a lost answer throws NetworkError", async () => {
    const { profile } = setup(() => {
      throw new TypeError("cut");
    });
    await expect(profile.get(SESSION)).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("api profile adapter, write (PATCH /v1/me)", () => {
  it("name: sends only {name}, trimmed, and 200 is ok", async () => {
    const { profile, calls } = setup(() => json(200, me({ name: "Lina Test" })));
    expect(await profile.updateName(SESSION, "  Lina Test ")).toEqual({ status: "ok" });
    expect(calls).toEqual([{ method: "PATCH", path: "/v1/me", body: '{"name":"Lina Test"}' }]);
  });

  it("name: a blank name is invalidName without a request", async () => {
    const { profile, calls } = setup(() => json(200, me()));
    expect(await profile.updateName(SESSION, "   ")).toEqual({ status: "invalidName" });
    expect(calls).toEqual([]);
  });

  it("name: 400 on the name field is invalidName", async () => {
    const { profile } = setup(() =>
      json(400, err("VALIDATION_FAILED", [{ name: "name", reason: "minLength" }])),
    );
    expect(await profile.updateName(SESSION, "A")).toEqual({ status: "invalidName" });
  });

  it("name: 400 on another field is a ServerError (the form cannot send one)", async () => {
    const { profile } = setup(() =>
      json(400, err("VALIDATION_FAILED", [{ name: "locale", reason: "enum" }])),
    );
    await expect(profile.updateName(SESSION, "Lina")).rejects.toBeInstanceOf(ServerError);
  });

  it("name: 401 throws AuthRequiredError", async () => {
    const { profile } = setup(() => json(401, err("AUTH_REQUIRED")));
    await expect(profile.updateName(SESSION, "Lina")).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it("name: 403 is forbidden (a staff role, nothing to retry)", async () => {
    const { profile } = setup(() => json(403, err("ACCESS_DENIED")));
    expect(await profile.updateName(SESSION, "Lina")).toEqual({ status: "forbidden" });
  });

  it("name: 500 throws ServerError with the trace id", async () => {
    const { profile } = setup(() => json(500, err("INTERNAL_ERROR")));
    const failure = await profile.updateName(SESSION, "Lina").catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ServerError);
    expect((failure as ServerError).traceId).toBe("tr-7");
  });

  it("name: a lost answer throws NetworkError", async () => {
    const { profile } = setup(() => {
      throw new TypeError("cut");
    });
    await expect(profile.updateName(SESSION, "Lina")).rejects.toBeInstanceOf(NetworkError);
  });

  it("BO-18: notifications: sends only the flags given and gives back what the server holds", async () => {
    const held = { sms: false, email: true, offers: false };
    const { profile, calls } = setup(() => json(200, me({ notifications: held })));
    expect(await profile.setNotifications(SESSION, { sms: false })).toEqual({
      status: "ok",
      notifications: held,
    });
    expect(JSON.parse(calls[0]!.body)).toEqual({ notifications: { sms: false } });
  });

  it("notifications: 401, 403, 500 and a lost answer map like the name", async () => {
    const wanted = { sms: true, email: true, offers: true };
    const a = setup(() => json(401, err("AUTH_REQUIRED")));
    await expect(a.profile.setNotifications(SESSION, wanted)).rejects.toBeInstanceOf(
      AuthRequiredError,
    );
    const b = setup(() => json(403, err("ACCESS_DENIED")));
    expect(await b.profile.setNotifications(SESSION, wanted)).toEqual({ status: "forbidden" });
    const c = setup(() => json(500, err("INTERNAL_ERROR")));
    await expect(c.profile.setNotifications(SESSION, wanted)).rejects.toBeInstanceOf(ServerError);
    const d = setup(() => {
      throw new TypeError("cut");
    });
    await expect(d.profile.setNotifications(SESSION, wanted)).rejects.toBeInstanceOf(NetworkError);
  });

  it("notifications: a 400 is a ServerError (the toggles cannot send an invalid body)", async () => {
    const { profile } = setup(() =>
      json(400, err("VALIDATION_FAILED", [{ name: "notifications", reason: "x" }])),
    );
    await expect(
      profile.setNotifications(SESSION, { sms: true, email: true, offers: true }),
    ).rejects.toBeInstanceOf(ServerError);
  });

  it("R902 / RV-17: the language is saved with a body that is exactly {locale}", async () => {
    const { profile, calls } = setup(() => json(200, me({ locale: "en" })));
    expect(await profile.setLocale(SESSION, "en")).toEqual({ status: "ok" });
    expect(calls).toEqual([{ method: "PATCH", path: "/v1/me", body: '{"locale":"en"}' }]);
  });

  it("language: 401, 403, 500 and a lost answer map like the name", async () => {
    const a = setup(() => json(401, err("AUTH_REQUIRED")));
    await expect(a.profile.setLocale(SESSION, "fr")).rejects.toBeInstanceOf(AuthRequiredError);
    const b = setup(() => json(403, err("ACCESS_DENIED")));
    expect(await b.profile.setLocale(SESSION, "fr")).toEqual({ status: "forbidden" });
    const c = setup(() => json(500, err("INTERNAL_ERROR")));
    await expect(c.profile.setLocale(SESSION, "fr")).rejects.toBeInstanceOf(ServerError);
    const d = setup(() => {
      throw new TypeError("cut");
    });
    await expect(d.profile.setLocale(SESSION, "fr")).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("api profile adapter, header switcher (R902 / RV-17)", () => {
  it("signed out (no session copy): no request at all", async () => {
    const { profile, calls } = setup(() => json(200, me()));
    await profile.saveLocaleIfSignedIn("en");
    expect(calls).toEqual([]);
  });

  it("a failure is silent, as on the mock", async () => {
    const { profile, calls } = setup(() => json(500, err("INTERNAL_ERROR")));
    setSession({
      ...SESSION,
      role: null,
      kind: "customer",
      contract: null,
      phoneVerified: true,
      maskedPhone: "",
    });
    await expect(profile.saveLocaleIfSignedIn("en")).resolves.toBeUndefined();
    expect(calls).toEqual([
      { method: "PATCH", path: "/v1/me", body: JSON.stringify({ locale: "en" }) },
    ]);
  });

  it("capabilities: nothing the API has no route for is offered", () => {
    const { profile } = setup(() => json(200, me()));
    expect(profile.kind).toBe("api");
    expect(profile.emailAvailable).toBe(true);
    expect(profile.googleAvailable).toBe(false);
    expect(profile.closeAvailable).toBe(true);
  });
});

/**
 * GH-160 (C09): DELETE /v1/me, R105. Irreversible, so every status of the contract has a case and each
 * says what stays and what goes on this device. The route is `x-replay: state`: no Idempotency-Key, and
 * a second call answers 401, so nothing here ever sends the call twice by itself.
 */
describe("api profile adapter, close the account (DELETE /v1/me)", () => {
  const T0 = Date.parse("2026-11-04T08:30:00Z");
  const OWNER: Session = {
    accountId: "acc-1",
    userId: "acc-1",
    role: null,
    kind: "customer",
    contract: null,
    phoneVerified: true,
    maskedPhone: "+216 55 *** 456",
  };

  type Seen = Call & { key: string | null };

  // The draft's windows (24 h, the GH-143 lock) run on the app clock.
  beforeEach(() => setClock(() => T0));
  afterEach(() => setClock());

  /** Signed in with a saved draft (the draft holds names and phones), then the answer is `respond`. */
  function closing(respond: () => Response) {
    setSession(OWNER);
    saveDraft(apiReadyDraft(T0), T0);
    const seen: Seen[] = [];
    const profile = createApiProfile(
      createApiClient({
        baseUrl: "http://web.test",
        fetch: async (request) => {
          seen.push({
            method: request.method,
            path: new URL(request.url).pathname,
            body: await request.text(),
            key: request.headers.get("idempotency-key"),
          });
          return respond();
        },
      }),
    );
    return { profile, seen };
  }
  it("GH-143: signed out before the answer: nobody is asked for, the next guest's draft stays", async () => {
    let next: unknown = null;
    const { profile, seen } = closing(() => {
      signOut();
      next = saveDraft(apiReadyDraft(T0), T0);
      return json(409, err("STATE_CONFLICT", [{ name: "orders", reason: "activeOrder" }]));
    });
    await expect(profile.closeAccount(OWNER, PROOF)).rejects.toBeInstanceOf(PersonLeftError);
    expect(seen).toHaveLength(1);
    expect(loadDraft(T0)).toEqual(next);
  });

  const keptEverything = () => {
    expect(getSession()).toEqual(OWNER);
    expect(loadDraft(T0)).not.toBeNull();
  };

  it("204: DELETE /v1/me once, with the password alone, no Idempotency-Key; the session and the draft go", async () => {
    const { profile, seen } = closing(() => new Response(null, { status: 204 }));
    expect(await profile.closeAccount(OWNER, PROOF)).toEqual({ status: "closed" });
    expect(seen).toEqual([
      { method: "DELETE", path: "/v1/me", body: JSON.stringify(PROOF), key: null },
    ]);
    expect(getSession()).toBeNull();
    expect(readJson(DRAFT_KEY)).toBeNull();
  });

  const refusedProof = (name: string, reason: string, details?: Record<string, number>) =>
    json(422, err("RULE_REFUSED", [{ name, reason, ...(details ? { details } : {}) }]));

  it.each([
    ["a wrong password", PROOF, refusedProof("password", "wrong"), { status: "wrongPassword" }],
    [
      "a wrong code",
      { phoneCode: "123456" },
      refusedProof("phone_code", "wrong", { attempts_left: 3 }),
      { status: "wrongCode", attemptsLeft: 3 },
    ],
    [
      "an expired code",
      { phoneCode: "123456" },
      refusedProof("phone_code", "expired"),
      { status: "codeExpired" },
    ],
    [
      "no code sent",
      { phoneCode: "123456" },
      refusedProof("phone_code", "noCode"),
      { status: "noCode" },
    ],
    [
      "a password asked, a code given",
      { phoneCode: "123456" },
      refusedProof("password", "required"),
      { status: "otherProof" },
    ],
    [
      "a code asked, a password given",
      PROOF,
      refusedProof("phone_code", "required"),
      { status: "otherProof" },
    ],
  ])("SEC4 ESP-02 R105 %s closes nothing and says so", async (_n, proof, answer, result) => {
    const { profile, seen } = closing(() => answer);
    expect(await profile.closeAccount(OWNER, proof)).toEqual(result);
    expect(seen).toHaveLength(1);
    expect(JSON.parse(seen[0]!.body)).toEqual(
      "phoneCode" in proof ? { phone_code: "123456" } : proof,
    );
    keptEverything();
  });

  it("SEC4 ESP-02 R105 429: too many tries, with the wait of the server", async () => {
    const { profile } = closing(
      () => new Response(null, { status: 429, headers: { "retry-after": "900" } }),
    );
    const result = await profile.closeAccount(OWNER, PROOF);
    expect(result.status).toBe("wait");
    keptEverything();
  });

  it.each([
    [
      "202",
      () => json(202, { expires_at: "2026-11-04T10:05:00Z", resend_at: "2026-11-04T10:01:00Z" }),
      { status: "sent", expiresAt: "2026-11-04T10:05:00Z", resendAt: "2026-11-04T10:01:00Z" },
    ],
    [
      "422 (it has a password)",
      () => refusedProof("password", "required"),
      { status: "otherProof" },
    ],
    ["500", () => json(500, err("INTERNAL_ERROR")), { status: "unavailable" }],
  ])("SEC4 ESP-02 the closing code, %s", async (_n, answer, result) => {
    const { profile, seen } = closing(answer);
    expect(await profile.sendClosingCode(OWNER)).toEqual(result);
    expect(seen).toMatchObject([{ method: "POST", path: "/v1/me/closing-codes" }]);
  });

  it("204: a draft hidden by an earlier 401 (GH-143 lock) goes too", async () => {
    const { profile } = closing(() => new Response(null, { status: 204 }));
    const { lockDraft } = await import("../order/draft");
    lockDraft(OWNER.userId, T0);
    expect(isDraftLocked(undefined, T0)).toBe(true);
    await profile.closeAccount(OWNER, PROOF);
    expect(readJson(DRAFT_KEY)).toBeNull();
  });

  it.each([
    ["204", () => new Response(null, { status: 204 }), false],
    ["401", () => json(401, err("AUTH_REQUIRED")), false],
    ["403", () => json(403, err("ACCESS_DENIED")), true],
  ])("R105 %s: the order numbers this device placed (kept: %s)", async (_n, respond, kept) => {
    const tab = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => tab.get(key) ?? null,
      setItem: (key: string, value: string) => void tab.set(key, value),
      removeItem: (key: string) => void tab.delete(key),
    });
    const { profile } = closing(respond);
    rememberKey("key-1", "FG-7K4M-2QXP");
    rememberPlaced("FG-7K4M-2QXP");
    await profile.closeAccount(OWNER, PROOF);
    expect(codeOfKey("key-1")).toBe(kept ? "FG-7K4M-2QXP" : null);
    expect(placedHere("FG-7K4M-2QXP")).toBe(kept);
    vi.unstubAllGlobals();
  });

  it("409 activeOrder: refused, the session and the draft stay", async () => {
    const { profile, seen } = closing(() =>
      json(409, err("STATE_CONFLICT", [{ name: "orders", reason: "activeOrder" }])),
    );
    expect(await profile.closeAccount(OWNER, PROOF)).toEqual({
      status: "refused",
      reason: "activeOrder",
    });
    expect(seen).toHaveLength(1);
    keptEverything();
  });

  it("S2 (GH-182): 409 amountDue is the amountDue refusal (not a server error), the session and the draft stay", async () => {
    const { profile, seen } = closing(() =>
      json(409, err("STATE_CONFLICT", [{ name: "amount_due", reason: "amountDue" }])),
    );
    expect(await profile.closeAccount(OWNER, PROOF)).toEqual({
      status: "refused",
      reason: "amountDue",
    });
    expect(seen).toHaveLength(1);
    keptEverything();
  });

  it("R105: 409 openClaim is the openClaim refusal (not a server error), the session and the draft stay", async () => {
    const { profile, seen } = closing(() =>
      json(409, err("STATE_CONFLICT", [{ name: "claims", reason: "openClaim" }])),
    );
    expect(await profile.closeAccount(OWNER, PROOF)).toEqual({
      status: "refused",
      reason: "openClaim",
    });
    expect(seen).toHaveLength(1);
    keptEverything();
  });

  it("EX12 (MER6): 409 lastAdmin is the lastAdmin refusal (not a server error), the session and the draft stay", async () => {
    const { profile, seen } = closing(() =>
      json(409, err("STATE_CONFLICT", [{ name: "role", reason: "lastAdmin" }])),
    );
    expect(await profile.closeAccount(OWNER, PROOF)).toEqual({
      status: "refused",
      reason: "lastAdmin",
    });
    expect(seen).toHaveLength(1);
    keptEverything();
  });

  it.each([
    ["no field", []],
    ["another field", [{ name: "orders", reason: "other" }]],
    ["another name", [{ name: "invoices", reason: "activeOrder" }]],
  ])(
    "409 with %s is not an activeOrder refusal: a server error, nothing cleared",
    async (_n, f) => {
      const { profile } = twoCalls(
        () => json(409, err("STATE_CONFLICT", f)),
        () => json(200, me()),
      );
      await expect(profile.closeAccount(OWNER, PROOF)).rejects.toBeInstanceOf(ServerError);
      keptEverything();
    },
  );

  /** Per-method answers, so the check after a lost DELETE can answer differently (GET /v1/me). */
  function twoCalls(del: () => Response | "cut", get: () => Response | "cut") {
    setSession(OWNER);
    saveDraft(apiReadyDraft(T0), T0);
    const seen: Seen[] = [];
    const profile = createApiProfile(
      createApiClient({
        baseUrl: "http://web.test",
        fetch: async (request) => {
          seen.push({
            method: request.method,
            path: new URL(request.url).pathname,
            body: await request.text(),
            key: request.headers.get("idempotency-key"),
          });
          const reply = request.method === "DELETE" ? del() : get();
          if (reply === "cut") throw new TypeError("network");
          return reply;
        },
      }),
    );
    return { profile, seen };
  }
  const gone = () => {
    expect(getSession()).toBeNull();
    // B1: removed, not locked: the person has just confirmed erasing their account.
    expect(readJson(DRAFT_KEY)).toBeNull();
  };
  const methods = (seen: Seen[]) => seen.map((c) => `${c.method} ${c.path}`);

  it("401: signed out, never closed; the copy and the draft are removed, not locked (B1)", async () => {
    const { profile } = closing(() => json(401, err("AUTH_REQUIRED")));
    expect(await profile.closeAccount(OWNER, PROOF)).toEqual({ status: "signedOut" });
    gone();
    expect(isDraftLocked(undefined, T0)).toBe(false);
  });

  it("401 with auth on the api (the client already locked the draft): still removed", async () => {
    setSession(OWNER);
    saveDraft(apiReadyDraft(T0), T0);
    const profile = createApiProfile(
      createApiClient({
        baseUrl: "http://web.test",
        clearSessionOn401: true,
        fetch: async () => json(401, err("AUTH_REQUIRED")),
      }),
    );
    expect(await profile.closeAccount(OWNER, PROOF)).toEqual({ status: "signedOut" });
    gone();
  });

  it("403: forbidden, the session and the draft stay", async () => {
    const { profile, seen } = closing(() => json(403, err("ACCESS_DENIED")));
    expect(await profile.closeAccount(OWNER, PROOF)).toEqual({ status: "forbidden" });
    expect(seen).toHaveLength(1);
    keptEverything();
  });

  describe("S1: the DELETE was sent but its answer is not known (500, 502, cut, timeout)", () => {
    const lost: [string, () => Response | "cut"][] = [
      ["500", () => json(500, err("INTERNAL_ERROR"))],
      ["502 without a body", () => new Response(null, { status: 502 })],
      ["a cut", () => "cut"],
    ];

    it.each(lost)(
      "%s then GET 200: the account exists, original error, nothing cleared",
      async (_n, del) => {
        const { profile, seen } = twoCalls(del, () => json(200, me()));
        await expect(profile.closeAccount(OWNER, PROOF)).rejects.toSatisfy(
          (e) => e instanceof ServerError || e instanceof NetworkError,
        );
        expect(methods(seen)).toEqual(["DELETE /v1/me", "GET /v1/me"]);
        keptEverything();
      },
    );

    it.each(lost)(
      "%s then GET 401: the account is gone, signed out, draft removed, never closed",
      async (_n, del) => {
        const { profile, seen } = twoCalls(del, () => json(401, err("AUTH_REQUIRED")));
        expect(await profile.closeAccount(OWNER, PROOF)).toEqual({ status: "signedOut" });
        expect(methods(seen)).toEqual(["DELETE /v1/me", "GET /v1/me"]);
        gone();
      },
    );

    it.each(lost)("%s then the check fails too: unknown, nothing cleared", async (_n, del) => {
      for (const get of [() => "cut" as const, () => json(500, err("INTERNAL_ERROR"))]) {
        const { profile, seen } = twoCalls(del, get);
        expect(await profile.closeAccount(OWNER, PROOF)).toEqual({ status: "unknown" });
        expect(methods(seen)).toEqual(["DELETE /v1/me", "GET /v1/me"]);
        keptEverything();
      }
    });

    it("500 carries the trace id, and the DELETE is never repeated by the adapter", async () => {
      const { profile, seen } = twoCalls(
        () => json(500, err("INTERNAL_ERROR")),
        () => json(200, me()),
      );
      await expect(profile.closeAccount(OWNER, PROOF)).rejects.toMatchObject({ traceId: "tr-7" });
      expect(seen.filter((c) => c.method === "DELETE")).toHaveLength(1);
    });

    it("409 with no activeOrder field is also an unknown answer: checked, then kept", async () => {
      const { profile, seen } = twoCalls(
        () => json(409, err("STATE_CONFLICT")),
        () => json(200, me()),
      );
      await expect(profile.closeAccount(OWNER, PROOF)).rejects.toBeInstanceOf(ServerError);
      expect(methods(seen)).toEqual(["DELETE /v1/me", "GET /v1/me"]);
      keptEverything();
    });
  });

  it("S2: a merchant, a team member or another user sends no request at all", async () => {
    const others: Session[] = [
      { ...OWNER, kind: "merchant", role: "admin", contract: "validated" },
      { ...OWNER, kind: "merchant", role: "user", userId: "usr-9" },
      { ...OWNER, role: "admin" },
      { ...OWNER, userId: "usr-9" },
    ];
    for (const session of others) {
      const { profile, seen } = closing(() => new Response(null, { status: 204 }));
      expect(await profile.closeAccount(session, PROOF)).toEqual({ status: "forbidden" });
      expect(profile.closeBlocker(session)).toBe("notAllowed");
      expect(seen).toEqual([]);
      keptEverything();
    }
  });

  it("the api decides: no local blocker, whatever the stored copy says", () => {
    const { profile } = closing(() => new Response(null, { status: 204 }));
    expect(profile.closeBlocker(OWNER)).toBeNull();
  });
});

describe("api profile adapter, e-mail (POST /v1/me/email-checks, PUT /v1/me/email)", () => {
  const T0 = Date.parse("2026-11-04T08:30:00Z");
  const EMAIL = "amel@example.test";
  const sent = { expires_at: "2026-11-04T08:40:00Z", resend_at: "2026-11-04T08:31:00Z" };
  const limited = () =>
    new Response(JSON.stringify(err("TOO_MANY_ATTEMPTS")), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "120" },
    });
  const refused = (name: string, reason: string, details?: Record<string, number>) =>
    json(422, err("RULE_REFUSED", [{ name, reason, ...(details ? { details } : {}) }]));

  beforeEach(() => setClock(() => T0));
  afterEach(() => setClock());

  it("send: 202 is sent, with the body {email}", async () => {
    const { profile, calls } = setup(() => json(202, sent));
    expect(await profile.sendEmailCode(SESSION, EMAIL)).toEqual({
      status: "sent",
      expiresAt: sent.expires_at,
      resendAt: sent.resend_at,
    });
    expect(calls).toEqual([
      { method: "POST", path: "/v1/me/email-checks", body: JSON.stringify({ email: EMAIL }) },
    ]);
  });

  it("send: 429 is a wait from Retry-After, 400 an invalid target, 500 and a cut unavailable", async () => {
    expect(await setup(limited, () => T0).profile.sendEmailCode(SESSION, EMAIL)).toEqual({
      status: "wait",
      retryAt: new Date(T0 + 120_000).toISOString(),
    });
    const bad = setup(() => json(400, err("VALIDATION_FAILED")));
    expect(await bad.profile.sendEmailCode(SESSION, EMAIL)).toEqual({ status: "invalidTarget" });
    const broken = setup(() => json(500, err("INTERNAL_ERROR")));
    expect(await broken.profile.sendEmailCode(SESSION, EMAIL)).toEqual({ status: "unavailable" });
    const cut = setup(() => Promise.reject(new TypeError("cut")));
    expect(await cut.profile.sendEmailCode(SESSION, EMAIL)).toEqual({ status: "unavailable" });
  });

  it("401 on either call throws AuthRequiredError", async () => {
    const { profile } = setup(() => json(401, err("AUTH_REQUIRED")));
    await expect(profile.sendEmailCode(SESSION, EMAIL)).rejects.toThrow(AuthRequiredError);
    await expect(profile.confirmEmail(SESSION, EMAIL, "123456")).rejects.toThrow(AuthRequiredError);
  });

  it("confirm: 200 is ok, with the body {email, code}", async () => {
    const { profile, calls } = setup(() => json(200, me()));
    expect(await profile.confirmEmail(SESSION, EMAIL, "123456")).toEqual({ status: "ok" });
    expect(calls).toEqual([
      {
        method: "PUT",
        path: "/v1/me/email",
        body: JSON.stringify({ email: EMAIL, code: "123456" }),
      },
    ]);
  });

  it.each([
    [() => refused("code", "wrong", { attempts_left: 3 }), { status: "wrong", attemptsLeft: 3 }],
    [() => refused("code", "expired"), { status: "expired" }],
    [() => refused("code", "noCode"), { status: "noCode" }],
    [() => refused("email", "emailTaken"), { status: "emailTaken" }],
    [limited, { status: "locked", retryAt: new Date(T0 + 120_000).toISOString() }],
    [() => json(500, err("INTERNAL_ERROR")), { status: "unavailable" }],
  ])("confirm: refusal %#", async (respond, expected) => {
    expect(await setup(respond, () => T0).profile.confirmEmail(SESSION, EMAIL, "000000")).toEqual(
      expected,
    );
  });

  /** The PUT answer is cut; GET /v1/me then says `body`. */
  const lost = (body: Record<string, unknown> | null) =>
    setup((call) =>
      call.method === "GET" && body ? json(200, me(body)) : Promise.reject(new TypeError("cut")),
    );

  it("lost answer: GET /v1/me shows the address verified, so it is ok", async () => {
    const { profile, calls } = lost({ email: "Amel@Example.test", email_verified: true });
    expect(await profile.confirmEmail(SESSION, EMAIL, "123456")).toEqual({ status: "ok" });
    expect(calls.map((c) => c.method)).toEqual(["PUT", "GET"]);
  });

  it.each([
    { email: EMAIL, email_verified: false },
    { email: "other@example.test", email_verified: true },
    null,
  ])("lost answer and no proof (%o): unavailable", async (body) => {
    expect(await lost(body).profile.confirmEmail(SESSION, EMAIL, "123456")).toEqual({
      status: "unavailable",
    });
  });
});
