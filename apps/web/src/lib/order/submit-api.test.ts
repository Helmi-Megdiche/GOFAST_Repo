import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  adoptSession,
  clearSessionCopy,
  expireSession,
  hasSessionCopy,
  setSession,
  type Session,
} from "../data/session";
import { useMemoryStorage } from "../storage";
import { setClock } from "./clock";
import { clearDraft, editDraft, emptyDraft, loadDraft, saveDraft, type OrderDraft } from "./draft";
import { forgetPhoneProof, rememberPhoneProof } from "./phone-proof";
import { placedHere } from "./placed-here";
import { isQuoteValid, withNewQuote } from "./steps";
import { resolveLostSubmit, submitOrder } from "./submit";
import { apiReadyDraft } from "./test-draft";

// R202 over the api adapter (#20): the retry re-sends the stored bytes, and a key the server has
// purged (24 h) never creates a second order.
const T0 = Date.parse("2026-11-04T08:30:00Z");
const DAY = 24 * 60 * 60 * 1000;
let clock = T0;
let calls: { key: string | null; body: string }[] = [];
let answer: () => Response | Promise<Response>;

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

/** GET /v1/me: who the cookie says is signed in. */
let account: () => Response | Promise<Response>;

beforeEach(() => {
  useMemoryStorage();
  const tab = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => tab.get(key) ?? null,
    setItem: (key: string, value: string) => void tab.set(key, value),
  });
  clock = T0;
  setClock(() => clock);
  calls = [];
  vi.stubEnv("NEXT_PUBLIC_API_DOMAINS", "auth,orders,pricing");
  vi.stubEnv("API_ORIGIN", "http://api.test");
  account = () => json(401, { error: { code: "AUTH_REQUIRED" } });
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method === "GET") return account();
    calls.push({ key: request.headers.get("Idempotency-Key"), body: await request.text() });
    return answer();
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const saved = (): OrderDraft => saveDraft(apiReadyDraft(T0), T0);
// The draft itself lives 24 h (DRAFT_RETENTION_MS); extended here so the key rule is what is tested.
function keepDraftAlive() {
  const stored = loadDraft();
  if (!stored) throw new Error("draft");
  saveDraft({ ...stored, expiresAt: T0 + 10 * DAY }, clock);
}
const cut = () => Promise.reject(new TypeError("network"));

describe("submitOrder on the api adapter (R202, #20)", () => {
  it("stores the exact body with the key, and a retry re-sends the same bytes and key", async () => {
    const draft = saved();
    answer = cut;
    expect(await submitOrder(draft)).toEqual({ status: "lost" });
    const stored = loadDraft()?.pendingSubmit?.body;
    expect(stored).toBeTruthy();
    expect(calls[0]).toEqual({ key: draft.idempotencyKey, body: stored });

    // Even if the tab's copy changes meanwhile, the stored bytes are what goes out again.
    answer = () => json(201, { tracking_number: "FG-5A1C-0001" });
    expect(await submitOrder(draft)).toEqual({ status: "created", code: "FG-5A1C-0001" });
    expect(calls[1]).toEqual(calls[0]);
    expect(loadDraft()).toBeNull();
  });

  it("after 24 h the key is purged: nothing is sent and the lost message stays (no second order)", async () => {
    const draft = saved();
    answer = cut;
    await submitOrder(draft);
    calls = [];
    keepDraftAlive();
    clock = T0 + DAY + 1;
    answer = () => json(201, { tracking_number: "FG-NEW-0002" });
    expect(await submitOrder(draft)).toEqual({ status: "lost" });
    expect(calls).toHaveLength(0);
    expect(loadDraft()?.idempotencyKey).toBe(draft.idempotencyKey);
    expect(loadDraft()?.pendingSubmit).not.toBeNull();
  });

  it("just inside 24 h the replay is still sent", async () => {
    const draft = saved();
    answer = cut;
    await submitOrder(draft);
    keepDraftAlive();
    clock = T0 + DAY;
    answer = () => json(201, { tracking_number: "FG-5A1C-0001" });
    expect((await submitOrder(draft)).status).toBe("created");
  });

  it("401 asks for sign-in and keeps the draft", async () => {
    const draft = saved();
    answer = () =>
      json(401, { error: { code: "AUTH_REQUIRED", message: "x", fields: [], trace_id: "t" } });
    expect(await submitOrder(draft)).toEqual({ status: "signIn" });
    expect(loadDraft()?.idempotencyKey).toBe(draft.idempotencyKey);
  });

  const failure = (status: number, code: string, reason?: string) => () =>
    json(status, {
      error: {
        code,
        message: "x",
        fields: reason ? [{ name: "quote_id", reason }] : [],
        trace_id: "t",
      },
    });

  it.each([
    [429, "TOO_MANY_ATTEMPTS", "limited"],
    [500, "INTERNAL_ERROR", "server"],
    [409, "STATE_CONFLICT", "server"],
  ])(
    "a %i %s may hide a created order: same key and bytes, and it is not a network cut",
    async (status, code, cause) => {
      const draft = saved();
      answer = failure(status, code);
      expect(await submitOrder(draft)).toEqual({ status: "lost", cause });
      expect(loadDraft()?.pendingSubmit?.cause).toBe(cause);
      answer = () => json(201, { tracking_number: "FG-5A1C-0001" });
      expect((await submitOrder(draft)).status).toBe("created");
      expect(calls[1]).toEqual(calls[0]);
    },
  );

  it("a server error that arrives after another tab finished the order writes nothing back", async () => {
    const draft = saved();
    answer = () => {
      clearDraft();
      return failure(500, "INTERNAL_ERROR")();
    };
    expect(await submitOrder(draft)).toEqual({ status: "lost", cause: "server" });
    expect(loadDraft()).toBeNull();
  });

  it("a cut after a server error says network again, with the same bytes", async () => {
    const draft = saved();
    answer = failure(500, "INTERNAL_ERROR");
    await submitOrder(draft);
    answer = cut;
    expect(await submitOrder(draft)).toEqual({ status: "lost" });
    expect(loadDraft()?.pendingSubmit?.cause).toBeUndefined();
    expect(calls[1]).toEqual(calls[0]);
  });

  it.each([
    [404, "NOT_FOUND", undefined],
    [410, "QUOTE_EXPIRED", undefined],
    [422, "RULE_REFUSED", "quoteChanged"],
    [422, "RULE_REFUSED", "addressMismatch"],
    [422, "RULE_REFUSED", "priceUnavailable"],
  ])(
    "%i %s %s: the draft is not locked, the quote is dead, and the new price goes out with a new key",
    async (status, code, reason) => {
      const draft = saved();
      answer = failure(status, code, reason);
      expect(await submitOrder(draft)).toEqual({ status: "refused", error: "quoteExpired" });
      const refused = loadDraft();
      if (!refused?.quote) throw new Error("draft");
      expect(refused.pendingSubmit).toBeNull();
      expect(isQuoteValid(refused.quote, clock)).toBe(false);

      const next = editDraft(refused.idempotencyKey, (latest) =>
        withNewQuote(latest, {
          ...refused.quote!,
          id: "44444444-4444-4444-8444-444444444444",
          expiresAt: new Date(clock + 60_000).toISOString(),
        }),
      );
      if (!next) throw new Error("next");
      expect(next.idempotencyKey).not.toBe(draft.idempotencyKey);
      answer = () => json(201, { tracking_number: "FG-5A1C-0001" });
      const accepted = saveDraft({ ...next, acceptedQuoteId: next.quote!.id }, clock);
      expect((await submitOrder(accepted)).status).toBe("created");
      expect(calls[1]?.key).toBe(next.idempotencyKey);
      expect(calls[1]?.body).toContain("44444444-4444-4444-8444-444444444444");
    },
  );

  it.each([
    ["refused", () => json(422, { error: { code: "RULE_REFUSED" } })],
    ["created", () => json(201, { tracking_number: "FG-5A1C-0158" })],
  ])(
    "GH-143: an answer (%s) after the person signed out leaves nothing of theirs, and the next one's draft alone",
    async (_, late) => {
      const draft = saved();
      let next: OrderDraft | null = null;
      answer = () => {
        // Sent, then signed out: the draft goes with the session.
        clearDraft();
        return late();
      };
      await submitOrder(draft).catch(() => undefined);
      expect(loadDraft()).toBeNull();

      const again = saved();
      answer = () => {
        clearDraft();
        next = saveDraft({ ...emptyDraft(T0), promoCode: "NEXT" }, T0);
        return late();
      };
      await submitOrder(again).catch(() => undefined);
      expect(loadDraft()).toEqual(next);
    },
  );

  it("a refusal that is not about the price keeps the quote", async () => {
    const draft = saved();
    answer = failure(422, "RULE_REFUSED", "slotInvalid");
    expect(await submitOrder(draft)).toEqual({ status: "refused", error: "slotPast" });
    expect(isQuoteValid(loadDraft()!.quote, clock)).toBe(true);
  });

  it("a refused order resets the pending state; resolveLostSubmit then mints a new key", async () => {
    const draft = saved();
    answer = () =>
      json(410, { error: { code: "QUOTE_EXPIRED", message: "x", fields: [], trace_id: "t" } });
    expect(await submitOrder(draft)).toEqual({ status: "refused", error: "quoteExpired" });
    expect(loadDraft()?.pendingSubmit).toBeNull();
    const resolved = await resolveLostSubmit(draft);
    expect("draft" in resolved && resolved.draft.idempotencyKey).not.toBe(draft.idempotencyKey);
  });
});

// RV-39 (#158 round 1): there is no lookup route, so only a refusal the server gives after it has
// looked the key up (404, 410, 422) proves that no order holds it.
describe("a new key only with proof that no order exists (api)", () => {
  const refusal = (status: number, code: string) => () =>
    json(status, { error: { code, message: "x", fields: [], trace_id: "t" } });
  async function stillThatAttempt(draft: OrderDraft) {
    expect(loadDraft()?.idempotencyKey).toBe(draft.idempotencyKey);
    expect(loadDraft()?.pendingSubmit?.body).toBe(calls[0]?.body);
    const resolved = await resolveLostSubmit(draft);
    expect("draft" in resolved && resolved.draft.idempotencyKey).toBe(draft.idempotencyKey);
  }
  const renamed = (draft: OrderDraft) => ({
    ...draft,
    recipient: { ...draft.recipient, name: "Autre Nom" },
  });

  it("409 KEY_REUSED keeps the key and the bytes, and says the answer is unknown", async () => {
    const draft = saved();
    answer = refusal(409, "KEY_REUSED");
    expect(await submitOrder(draft)).toEqual({ status: "lost", cause: "server" });
    await stillThatAttempt(draft);
    expect((await submitOrder(draft)).status).toBe("lost");
    expect(calls[1]).toEqual(calls[0]);
  });

  it("a tab whose order differs from the one sent re-sends the stored bytes with the old key", async () => {
    const draft = saved();
    answer = cut;
    await submitOrder(draft);
    answer = () => json(201, { tracking_number: "FG-5A1C-0001" });
    expect(await submitOrder(renamed(draft))).toEqual({ status: "created", code: "FG-5A1C-0001" });
    expect(calls[1]).toEqual(calls[0]);
  });

  it("a differing order with no stored bytes sends nothing and keeps the key", async () => {
    const draft = saved();
    saveDraft({ ...draft, submitAttemptedAt: T0, pendingSubmit: { fingerprint: "other" } }, T0);
    expect((await submitOrder(draft)).status).toBe("lost");
    expect(calls).toHaveLength(0);
    expect(loadDraft()?.idempotencyKey).toBe(draft.idempotencyKey);
    expect(loadDraft()?.pendingSubmit).not.toBeNull();
  });

  it.each([
    [400, "VALIDATION_FAILED"],
    [403, "ACCESS_DENIED"],
  ])("a replay answered %i %s is checked before the key: it keeps it", async (status, code) => {
    const draft = saved();
    answer = cut;
    await submitOrder(draft);
    answer = refusal(status, code);
    expect(await submitOrder(draft)).toEqual({ status: "lost", cause: "server" });
    await stillThatAttempt(draft);
  });

  it.each([
    [400, "VALIDATION_FAILED", "orderInvalid"],
    [403, "ACCESS_DENIED", "accountNotAllowed"],
  ])("a first send answered %i %s is a plain refusal", async (status, code, error) => {
    const draft = saved();
    answer = refusal(status, code);
    expect(await submitOrder(draft)).toEqual({ status: "refused", error });
    expect(loadDraft()?.pendingSubmit).toBeNull();
  });

  it.each([
    [410, "QUOTE_EXPIRED"],
    [422, "RULE_REFUSED"],
  ])("a replay answered %i %s proves no order: a new key is allowed", async (status, code) => {
    const draft = saved();
    answer = cut;
    await submitOrder(draft);
    answer = refusal(status, code);
    expect((await submitOrder(draft)).status).toBe("refused");
    const resolved = await resolveLostSubmit(draft);
    expect("draft" in resolved && resolved.draft.idempotencyKey).not.toBe(draft.idempotencyKey);
  });
});

describe("submitOrder of a guest (CMD-03)", () => {
  const PHONE_ME = {
    account_id: "0b6f7f0e-1111-4222-8333-444455556666",
    user_id: "0b6f7f0e-1111-4222-8333-444455556666",
    kind: "customer",
    role: null,
    contract: null,
    name: "Nour Test",
    phone: "+21620000000",
    phone_verified: true,
  };
  const CODE = "FG-5A1C-0001";

  /** POST /v1/orders answers 201, then GET /v1/me answers `read`. */
  const guest = (read: () => Response | Promise<Response>) => {
    answer = () => {
      account = read; // what the cookie of the 201 gives
      return json(201, { tracking_number: CODE });
    };
    return submitOrder(saved());
  };

  it("reads the session the 201 opened: nothing to remember", async () => {
    expect(await guest(() => json(200, PHONE_ME))).toEqual({ status: "created", code: CODE });
    expect(hasSessionCopy()).toBe(true);
    expect(placedHere(CODE)).toBe(false);
  });

  it("R202: a replay sets no session, so this tab remembers the number", async () => {
    const result = await guest(() => json(401, { error: { code: "AUTH_REQUIRED" } }));
    expect(result).toEqual({ status: "created", code: CODE });
    expect(hasSessionCopy()).toBe(false);
    expect(placedHere(CODE)).toBe(true);
    expect(placedHere("FG-5A1C-0002")).toBe(false);
  });

  it.each([
    ["a cut", cut],
    ["a 500", () => json(500, {})],
    ["an unreadable answer", () => new Response("<html>", { status: 200 })],
  ])("%s on the session read still says created", async (_label, read) => {
    expect(await guest(read)).toEqual({ status: "created", code: CODE });
    expect(loadDraft()).toBeNull();
    expect(placedHere(CODE)).toBe(true);
  });
});

describe("a retry goes out as the sender of the first attempt (R202)", () => {
  const session = (userId: string): Session => ({
    accountId: userId,
    userId,
    role: null,
    kind: "customer",
    contract: null,
    phoneVerified: true,
    maskedPhone: "+216 ** *** 000",
  });
  const me = (userId: string) => () =>
    json(200, { account_id: userId, user_id: userId, kind: "customer", phone_verified: true });
  const CODE = "FG-5A1C-0001";
  let posts: { credentials: string; key: string | null; body: string }[];

  beforeEach(() => {
    posts = [];
    forgetPhoneProof();
    vi.stubGlobal("fetch", async (request: Request) => {
      if (request.method === "GET") return account();
      posts.push({
        credentials: request.credentials,
        key: request.headers.get("Idempotency-Key"),
        body: await request.text(),
      });
      return answer();
    });
  });

  /** The first attempt, its answer lost, with nothing or a session copy on this device. */
  async function lose(copy: string | null, live: string | null) {
    if (copy) setSession(session(copy));
    if (live) account = me(live);
    const draft = saved();
    answer = cut;
    expect(await submitOrder(draft)).toEqual({ status: "lost" });
    expect(loadDraft()?.pendingSubmit?.owner).toBe(live);
    answer = () => json(201, { tracking_number: CODE });
    return draft;
  }

  it.each([
    ["with a copy", true],
    ["whose sign-in answer was lost (no copy)", false],
  ])("a guest who signed in since, %s: same key and bytes, no cookie", async (_label, copy) => {
    const draft = await lose(null, null);
    account = me("acc-1");
    if (copy) setSession(session("acc-1"));
    expect(await submitOrder(draft)).toEqual({ status: "created", code: CODE });
    expect(posts[1]).toEqual({ ...posts[0], credentials: "omit" });
    expect(posts[0]!.credentials).not.toBe("omit");
    expect(placedHere(CODE)).toBe(true);
  });

  it("a guest still signed out: the retry may take the cookie of the answer", async () => {
    const draft = await lose(null, null);
    await submitOrder(draft);
    expect(posts[1]).toEqual(posts[0]);
  });

  it.each([
    ["created", () => json(201, { tracking_number: "FG-5A1C-0158" })],
    ["refused", () => json(422, { error: { code: "RULE_REFUSED" } })],
    ["a 500", () => json(500, { error: { code: "INTERNAL_ERROR" } })],
    ["lost", cut],
  ])(
    "GH-143: signed in, then out during the send (%s): the screen is told to do nothing",
    async (_, late) => {
      const draft = saved();
      setSession(session("acc-1"));
      account = me("acc-1");
      answer = () => {
        clearSessionCopy();
        return late();
      };
      expect(await submitOrder(draft)).toEqual({ status: "left" });
      expect(posts).toHaveLength(1);
      expect(loadDraft()).toBeNull();
      expect(placedHere("FG-5A1C-0158")).toBe(false);
    },
  );

  it("GH-143: the session expired and another order was started here during the send: told to do nothing", async () => {
    const draft = saved();
    setSession(session("acc-1"));
    account = me("acc-1");
    let next: OrderDraft | null = null;
    answer = () => {
      expireSession();
      clearDraft();
      next = saveDraft(emptyDraft(T0), T0);
      return json(201, { tracking_number: CODE });
    };
    expect(await submitOrder(draft)).toEqual({ status: "left" });
    expect(loadDraft()).toEqual(next);
  });

  it.each([
    ["answered 201", () => json(201, { tracking_number: CODE }), { status: "created", code: CODE }],
    ["lost", cut, { status: "lost" }],
  ])(
    "GH-575: another tab cleared the draft, then the session expired during the send (%s)",
    async (_, late, result) => {
      const draft = saved();
      setSession(session("acc-1"));
      account = me("acc-1");
      answer = () => {
        clearDraft();
        expireSession();
        account = () => json(401, { error: { code: "AUTH_REQUIRED" } });
        return late();
      };
      expect(await submitOrder(draft)).toEqual(result);
    },
  );

  it("GH-575: A's session expired, B signed in and expired too: A's answer is told to nobody", async () => {
    const draft = saved();
    setSession(session("acc-1"));
    account = me("acc-1");
    answer = () => {
      expireSession();
      adoptSession(session("acc-2"));
      expireSession();
      return json(201, { tracking_number: CODE });
    };
    expect(await submitOrder(draft)).toEqual({ status: "left" });
  });

  it("a live cookie with no copy is that account: the retry sends the cookie", async () => {
    const draft = await lose(null, "acc-1");
    setSession(session("acc-1"));
    expect(await submitOrder(draft)).toEqual({ status: "created", code: CODE });
    expect(posts[1]).toEqual(posts[0]);
  });

  it.each([
    ["ended", null, null],
    ["ended, copy kept", "acc-1", null],
    ["is another account's", null, "acc-2"],
  ])("the session %s: sign-in, nothing sent, same key kept", async (_label, copy, live) => {
    const draft = await lose(copy, "acc-1");
    account = live ? me(live) : () => json(401, { error: { code: "AUTH_REQUIRED" } });
    expect(await submitOrder(draft)).toEqual({ status: "signIn" });
    expect(posts).toHaveLength(1);
  });

  it("the account cannot be read: the retry waits, the first send says so", async () => {
    const draft = saved();
    account = cut;
    expect(await submitOrder(draft)).toEqual({ status: "unavailable" });
    expect(loadDraft()?.pendingSubmit).toBeNull();
    clearDraft();
    account = me("acc-1");
    const again = await lose(null, "acc-1");
    account = cut;
    expect(await submitOrder(again)).toEqual({ status: "lost" });
    expect(posts).toHaveLength(1);
  });

  it("an ended session with a proof orders nothing as a guest", async () => {
    setSession(session("acc-1"));
    const draft = saved();
    rememberPhoneProof(draft.sender.phone, "pc-1");
    expect(await submitOrder(draft)).toEqual({ status: "signIn" });
    expect(posts).toHaveLength(0);
  });

  it("a draft changed or cleared in another tab during the session read is not sent", async () => {
    const draft = saved();
    account = () => {
      saveDraft({ ...draft, recipient: { ...draft.recipient, name: "Autre Nom" } });
      return me("acc-1")();
    };
    expect(await submitOrder(draft)).toEqual({ status: "changed" });
    account = () => {
      clearDraft();
      return me("acc-1")();
    };
    expect(await submitOrder(draft)).toEqual({ status: "incomplete" });
    expect(loadDraft()).toBeNull();
    expect(posts).toHaveLength(0);
  });

  it("another tab placed the order: this tab finds it by its key, and never makes a new one", async () => {
    const draft = await lose(null, null);
    expect(await submitOrder(draft)).toEqual({ status: "created", code: CODE });
    expect(await submitOrder(draft)).toEqual({ status: "created", code: CODE });
    expect(posts).toHaveLength(2);
  });

  it("a draft cleared elsewhere with no known order is not saved again under a new key", async () => {
    const draft = await lose(null, null);
    clearDraft();
    expect(await submitOrder(draft)).toEqual({ status: "incomplete" });
    expect(await resolveLostSubmit(draft)).toEqual({ draft });
    expect(loadDraft()).toBeNull();
    expect(posts).toHaveLength(1);
  });

  it("R205: a price that was not accepted is never sent, and the key stays", async () => {
    const draft = saved();
    const priced = saveDraft({ ...draft, acceptedQuoteId: "another-quote" });
    expect(await submitOrder(priced)).toEqual({ status: "refused", error: "quoteNotAccepted" });
    expect(posts).toHaveLength(0);
    expect(loadDraft()?.idempotencyKey).toBe(draft.idempotencyKey);
  });
});
