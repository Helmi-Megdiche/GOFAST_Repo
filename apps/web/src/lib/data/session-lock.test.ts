import { DRAFT_LOCK_MS } from "@fastgo/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiAuth } from "../api/auth";
import { createApiClient } from "../api/client";
import { setClock } from "../order/clock";
import { DRAFT_KEY, isDraftLocked, loadDraft, saveDraft } from "../order/draft";
import { resolveLostSubmit, submitOrder } from "../order/submit";
import { apiReadyDraft } from "../order/test-draft";
import { useMemoryStorage } from "../storage";
import { getSession, setSession, type Session } from "./session";

// GH-143 (CMD-07): a 401 locks the order draft to its account instead of deleting it. Fake data.
const T0 = Date.parse("2026-11-04T08:30:00Z");
let clock = T0;
let store: Map<string, string>;
let sent: { key: string | null; body: string }[] = [];
let answer: () => Response;
let events: string[] = [];

const json = (status: number, data: unknown) =>
  new Response(status === 204 ? null : JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
const unauthorized = () =>
  json(401, { error: { code: "AUTH_REQUIRED", message: "x", fields: [], trace_id: "t" } });

const session = (userId: string): Session => ({
  accountId: userId,
  userId,
  role: null,
  kind: "customer",
  contract: null,
  phoneVerified: true,
  maskedPhone: "+216 ** *** 000",
});

const me = (userId: string, kind = "customer") => ({
  account_id: userId,
  user_id: userId,
  kind,
  role: null,
  contract: null,
  phone_verified: true,
  email_verified: false,
  password_set: true,
  name: "Amel Test",
  phone: "+21620123456",
  email: null,
  google: false,
  locale: "fr",
  notifications: {},
  suspended: false,
});

beforeEach(() => {
  store = useMemoryStorage();
  clock = T0;
  setClock(() => clock);
  sent = [];
  events = [];
  vi.stubEnv("NEXT_PUBLIC_API_DOMAINS", "auth,orders,pricing");
  vi.stubEnv("API_ORIGIN", "http://api.test");
  vi.stubGlobal("fetch", async (request: Request) => {
    // The session check before a retry (R202): still there.
    if (request.method === "GET") return json(200, me("acc-1"));
    sent.push({ key: request.headers.get("idempotency-key"), body: await request.text() });
    return answer();
  });
});

afterEach(() => {
  setClock();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** An auth adapter whose every call answers `reply`. */
const auth = (reply: (request: Request) => Response) =>
  createApiAuth(
    createApiClient({
      fetch: async (request) => reply(request),
      baseUrl: "http://api.test",
      clearSessionOn401: true,
    }),
  );

/** Signed in with a draft, then the session expires on GET /v1/me. */
async function expire(userId = "acc-1") {
  setSession(session(userId));
  const draft = saveDraft(apiReadyDraft(T0), T0);
  await auth(unauthorized).refreshSession();
  return draft;
}

const SIGN_INS = [
  ["password", (reply: unknown) => auth(() => json(201, reply)).signIn("+21620123456", "pw-1")],
  ["refreshSession", (reply: unknown) => auth(() => json(200, reply)).refreshSession()],
  [
    "sign-up",
    (reply: unknown) =>
      auth(() => json(201, reply)).signUp(
        { kind: "individual", name: "Amel Test", phone: "+21620123456", password: "pw-1" } as never,
        "check-1",
      ),
  ],
  [
    "sign-up with a lost answer",
    (reply: unknown) =>
      auth((request) => {
        if (request.method === "POST") throw new TypeError("network");
        return json(200, reply);
      }).signUp(
        { kind: "individual", name: "Amel Test", phone: "+21620123456", password: "pw-1" } as never,
        "check-1",
      ),
  ],
] as const;

describe("GH-143: a 401", () => {
  it("drops the copy, locks the draft and tells the page and the other tabs", async () => {
    // Only here: with a window, the default client calls a relative URL.
    vi.stubGlobal("window", { dispatchEvent: (event: Event) => events.push(event.type) });
    await expire();
    expect(getSession()).toBeNull();
    expect(loadDraft()).toBeNull();
    expect(isDraftLocked()).toBe(true);
    expect(store.get(DRAFT_KEY)).toContain('"userId":"acc-1"');
    expect(events).toContain("storage");
  });

  it("answered again later does not extend the 30 minutes", async () => {
    await expire();
    clock = T0 + DRAFT_LOCK_MS - 1000;
    await auth(unauthorized).refreshSession();
    clock = T0 + DRAFT_LOCK_MS + 1000;
    expect(isDraftLocked()).toBe(false);
    expect(store.has(DRAFT_KEY)).toBe(false);
  });

  it.each(SIGN_INS)("then %s as the same account: the draft is back", async (_label, enter) => {
    const draft = await expire();
    clock = T0 + 29 * 60_000;
    await enter(me("acc-1"));
    expect(loadDraft()).toEqual(draft);
  });

  it.each(SIGN_INS)("then %s as another account: the draft is gone", async (_label, enter) => {
    await expire();
    await enter(me("acc-2"));
    expect(store.has(DRAFT_KEY)).toBe(false);
  });

  it("with no usable userId deletes the draft: nobody could be given it back (M1)", async () => {
    setSession({ ...session(""), userId: "" });
    saveDraft(apiReadyDraft(T0), T0);
    await auth(unauthorized).refreshSession();
    expect(store.has(DRAFT_KEY)).toBe(false);
  });

  it("then a staff sign-in: the draft is gone", async () => {
    await expire();
    await auth((request) =>
      request.method === "DELETE" ? json(204, null) : json(201, me("acc-1", "staff")),
    ).signIn("+21620123456", "pw-1");
    expect(store.has(DRAFT_KEY)).toBe(false);
  });

  it("then refreshSession answers a staff account: the draft is gone", async () => {
    await expire();
    await auth(() => json(200, me("acc-1", "staff"))).refreshSession();
    expect(store.has(DRAFT_KEY)).toBe(false);
  });

  it("then a wrong password keeps the lock", async () => {
    await expire();
    await auth(unauthorized).signIn("+21620123456", "wrong");
    expect(isDraftLocked()).toBe(true);
  });

  it("on sign-out (DELETE answers 401) still deletes the draft", async () => {
    setSession(session("acc-1"));
    saveDraft(apiReadyDraft(T0), T0);
    await auth(unauthorized).signOut();
    expect(store.has(DRAFT_KEY)).toBe(false);
  });

  it("then sign-out deletes a locked draft", async () => {
    await expire();
    await auth(() => json(204, null)).signOut();
    expect(store.has(DRAFT_KEY)).toBe(false);
  });
});

describe("GH-143: a 401 on the order itself (R202)", () => {
  async function submitExpired() {
    setSession(session("acc-1"));
    const draft = saveDraft(apiReadyDraft(T0), T0);
    answer = unauthorized;
    expect(await submitOrder(draft)).toEqual({ status: "signIn" });
    return draft;
  }

  it("the same account gets the same body bytes and key back, and a retry sends them", async () => {
    const draft = await submitExpired();
    expect(loadDraft()).toBeNull();
    await auth(() => json(201, me("acc-1"))).signIn("+21620123456", "pw-1");

    const back = loadDraft()!;
    expect(back.idempotencyKey).toBe(draft.idempotencyKey);
    expect(back.pendingSubmit?.body).toBe(sent[0]!.body);
    answer = () => json(201, { tracking_number: "FG-5A1C-0007" });
    expect(await submitOrder(back)).toEqual({ status: "created", code: "FG-5A1C-0007" });
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[0]!.key).toBe(draft.idempotencyKey);
  });

  it("a tab that still holds the draft sends nothing and goes to sign-in", async () => {
    const draft = await submitExpired();
    const before = store.get(DRAFT_KEY);
    expect(await submitOrder(draft)).toEqual({ status: "signIn" });
    expect(sent).toHaveLength(1);
    expect(store.get(DRAFT_KEY)).toBe(before);
  });

  it("resolving a lost answer writes no new key over the locked draft", async () => {
    const draft = await submitExpired();
    const before = store.get(DRAFT_KEY);
    expect(await resolveLostSubmit(draft)).toEqual({ draft });
    expect(store.get(DRAFT_KEY)).toBe(before);
  });
});
