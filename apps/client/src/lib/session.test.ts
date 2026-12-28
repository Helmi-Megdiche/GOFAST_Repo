import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionToken } from "@fastgo/native/session-token";
import { memoryVault } from "@fastgo/native/testing";
import { createApiAuth } from "@/lib/api/auth";
import { createApiClient, setApiTransport } from "@/lib/api/client";
import { getSession } from "@/lib/data/session";
import { createClientSession } from "./session";
import { createAppFetch } from "./app-fetch";

const ORIGIN = "https://api.test";
const me = {
  account_id: "a1",
  user_id: "a1",
  kind: "customer",
  role: "individual",
  contract: null,
  name: null,
  phone: "+21650000000",
  phone_verified: true,
  locale: "ar",
};
const json = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const signedIn = (token: string) => json(201, { session_token: token, me });

type Answer = (request: Request) => Response | Promise<Response>;

function setup(stored: unknown = null) {
  const { vault, state } = memoryVault(stored);
  const tokens = createSessionToken({ vault });
  const sent: { method: string; path: string; url: string; bearer: string | null; body: string }[] =
    [];
  const answers: Answer[] = [];
  const send = vi.fn(async (request: Request) => {
    sent.push({
      method: request.method,
      path: new URL(request.url).pathname,
      url: request.url,
      bearer: request.headers.get("authorization"),
      body: await request.clone().text(),
    });
    const answer = answers.shift();
    if (!answer) throw new TypeError("offline");
    return answer(request);
  });
  setApiTransport({ baseUrl: ORIGIN, fetch: createAppFetch({ tokens, send }) });
  const session = createClientSession({ tokens, auth: createApiAuth(createApiClient()) });
  const next = (...list: (Answer | Response)[]) =>
    answers.push(...list.map((a) => (typeof a === "function" ? a : () => a)));
  return { session, tokens, state, sent, next };
}

beforeEach(() => localStorage.clear());
afterEach(() => setApiTransport(null));

const stored = () => JSON.stringify(localStorage);

describe("APP-01 sign-in", () => {
  it("APP-01 keeps the token in the vault only, and sends it from then on", async () => {
    const s = setup();
    s.next(signedIn("tok-new"), json(200, me));
    const result = await s.session.signIn("+216 50 000 000", "check-1", "fr");
    expect(result).toMatchObject({ status: "ok", locale: "ar" });
    expect(s.sent[0]).toMatchObject({ method: "POST", path: "/v1/app/sessions", bearer: null });
    expect(JSON.parse(s.sent[0]!.body)).toEqual({
      phone: "+21650000000",
      phone_check_id: "check-1",
      locale: "fr",
      terms_accepted: true,
    });
    expect(s.state.stored).toEqual({ token: "tok-new" });
    expect(getSession()?.userId).toBe("a1");
    expect(stored()).not.toContain("tok-new");
    await createApiClient().GET("/v1/me");
    expect(s.sent[1]!.bearer).toBe("Bearer tok-new");
    expect(s.sent[1]!.url).not.toContain("tok-new");
  });

  it("APP-01 a new sign-in ends the older session with the older token", async () => {
    const s = setup({ token: "tok-old" });
    await s.tokens.load();
    s.next(signedIn("tok-new"), json(401));
    await s.session.signIn("+21650000000", "check-1", "fr");
    await vi.waitFor(() => expect(s.sent).toHaveLength(2));
    expect(s.sent[1]).toMatchObject({ method: "DELETE", bearer: "Bearer tok-old" });
    // Its 401 is about the older token: the new session stays.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(s.tokens.current()).toBe("tok-new");
    expect(getSession()).not.toBeNull();
  });

  it.each<[string, Response, string]>([
    [
      "a merchant, driver or staff phone",
      json(422, {
        error: { code: "RULE_REFUSED", fields: [{ name: "phone", reason: "notCustomer" }] },
      }),
      "notCustomer",
    ],
    [
      "a used proof",
      json(422, {
        error: { code: "RULE_REFUSED", fields: [{ name: "phone_check_id", reason: "invalid" }] },
      }),
      "proofInvalid",
    ],
    [
      "another refusal",
      json(422, {
        error: { code: "RULE_REFUSED", fields: [{ name: "locale", reason: "invalid" }] },
      }),
      "unavailable",
    ],
    ["a server error", json(500), "unavailable"],
  ])("APP-01 %s signs nobody in", async (_name, answer, status) => {
    const s = setup();
    s.next(answer);
    expect(await s.session.signIn("+21650000000", "check-1", "fr")).toMatchObject({ status });
    expect(s.state.stored).toBeNull();
    expect(getSession()).toBeNull();
  });

  it("APP-01 a lost answer is unavailable", async () => {
    const s = setup();
    expect(await s.session.signIn("+21650000000", "check-1", "fr")).toEqual({
      status: "unavailable",
    });
    expect(s.state.stored).toBeNull();
  });
});

async function signedInBefore() {
  const s = setup();
  s.next(signedIn("tok-1"));
  await s.session.signIn("+21650000000", "check-1", "fr");
  return s;
}

describe("APP-01 start, 401 and sign-out", () => {
  it("APP-01 a copy with no token is signed out, and nothing is asked", async () => {
    await signedInBefore();
    const s = setup();
    await s.session.restore();
    expect(getSession()).toBeNull();
    expect(s.sent).toHaveLength(0);
  });

  it.each<[string, Response | null, string | null, boolean]>([
    ["200 keeps both", json(200, me), "tok-1", true],
    ["401 wipes both", json(401), null, false],
    ["a lost answer keeps both", null, "tok-1", true],
  ])("APP-01 at start, %s", async (_name, answer, token, copy) => {
    await signedInBefore();
    const s = setup({ token: "tok-1" });
    if (answer) s.next(answer);
    const shown = vi.fn();
    await s.session.restore(shown);
    expect(shown).toHaveBeenCalled();
    expect(s.sent[0]).toMatchObject({ path: "/v1/me", bearer: "Bearer tok-1" });
    expect(s.tokens.current()).toBe(token);
    expect(getSession() !== null).toBe(copy);
  });

  it("APP-01 a 401 on any call wipes the token it answered", async () => {
    const s = await signedInBefore();
    s.next(json(401));
    await createApiClient().GET("/v1/me/notifications" as "/v1/me");
    expect(s.tokens.current()).toBeNull();
    expect(getSession()).toBeNull();
  });

  it("APP-01 a late 401 for an older token changes nothing", async () => {
    const s = await signedInBefore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    s.next(
      async () => {
        await gate;
        return json(401);
      },
      signedIn("tok-2"),
      json(204),
    );
    const late = createApiClient().GET("/v1/me");
    await vi.waitFor(() => expect(s.sent).toHaveLength(2));
    await s.session.signIn("+21650000000", "check-2", "fr");
    release();
    await expect(late).rejects.toThrow();
    expect(s.tokens.current()).toBe("tok-2");
    expect(getSession()).not.toBeNull();
  });

  it.each<[string, Response | null]>([
    ["204", json(204)],
    ["401", json(401)],
    ["a lost answer", null],
    ["a 500", json(500)],
    ["a 503", json(503)],
  ])("APP-01 sign-out wipes the phone after %s", async (_name, answer) => {
    const s = await signedInBefore();
    if (answer) s.next(answer);
    await s.session.signOut();
    expect(s.sent[1]).toMatchObject({ method: "DELETE", path: "/v1/sessions" });
    expect(s.sent[1]!.bearer).toBe("Bearer tok-1");
    expect(s.tokens.current()).toBeNull();
    expect(s.state.stored).toBeNull();
    expect(getSession()).toBeNull();
  });

  it("APP-01 the public routes never get the token", async () => {
    const s = await signedInBefore();
    s.next(json(202, {}), json(200, {}));
    const client = createApiClient();
    await client.POST("/v1/phone-checks", { body: { phone: "+21650000000", purpose: "reset" } });
    await client.POST("/v1/phone-checks/verify", {
      body: { phone: "+21650000000", purpose: "reset", code: "123456" },
    });
    expect(s.sent.slice(1).map((call) => call.bearer)).toEqual([null, null]);
  });
});
