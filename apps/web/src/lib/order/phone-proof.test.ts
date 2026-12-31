import { CODE_VERIFIED_WINDOW_MS } from "@fastgo/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiAuth } from "../api/auth";
import { createApiClient } from "../api/client";
import {
  getSession,
  setSession,
  signOut,
  clearSessionCopy,
  expireSession,
  type Session,
} from "../data/session";
import { useMemoryStorage } from "../storage";
import { setClock } from "./clock";
import { DRAFT_KEY, loadDraft, saveDraft, type OrderDraft } from "./draft";
import { forgetPhoneProof, phoneProofFor, rememberPhoneProof } from "./phone-proof";
import { draftPhoneProven } from "./steps";
import { submitOrder } from "./submit";
import { apiReadyDraft, TEST_PHONE } from "./test-draft";

// GH-125 (D1, D2): the api phone check of an order. The id is held in memory; the only copy in
// storage is inside the pending request body, and it leaves with it.
const T0 = Date.parse("2026-11-04T08:30:00Z");
const ID = "pc-7f3a9c";
let clock = T0;
let store: Map<string, string>;
let bodies: string[] = [];
let answer: () => Response | Promise<Response>;

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const failure = (status: number, code: string, fields: unknown[] = []) =>
  json(status, { error: { code, message: "x", fields, trace_id: "t" } });
const cut = () => Promise.reject(new TypeError("network"));

const session = (userId: string): Session => ({
  accountId: userId,
  userId,
  role: null,
  kind: "customer",
  contract: null,
  phoneVerified: true,
  maskedPhone: "+216 ** *** 000",
});

const me = (userId: string) => ({
  account_id: userId,
  user_id: userId,
  kind: "customer",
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
  forgetPhoneProof();
  bodies = [];
  vi.stubEnv("NEXT_PUBLIC_API_DOMAINS", "auth,orders,pricing");
  vi.stubEnv("API_ORIGIN", "http://api.test");
  vi.stubGlobal("fetch", async (request: Request) => {
    // A signed-in person's session is checked before a proof is sent (R202): still there.
    if (request.method === "GET") {
      const userId = getSession()?.userId;
      return userId ? json(200, me(userId)) : failure(401, "AUTH_REQUIRED");
    }
    bodies.push(await request.text());
    return answer();
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Signed in, the draft's sender phone verified by an order code: what the code step leaves. */
function proven(userId = "acc-1"): OrderDraft {
  setSession(session(userId));
  rememberPhoneProof(TEST_PHONE, ID);
  return saveDraft({ ...apiReadyDraft(T0), verifiedPhone: "+21620000000" }, T0);
}

/** RV-18: every stored key, not only the ones we expect to hold the id. */
const keysHolding = (text: string) =>
  [...store.entries()].filter(([, value]) => value.includes(text)).map(([key]) => key);

describe("the proof", () => {
  it("is for that phone only, however it is typed", () => {
    rememberPhoneProof(TEST_PHONE, ID);
    expect(phoneProofFor("20000000")).toBe(ID);
    expect(phoneProofFor("20 111 111")).toBeNull();
    expect(phoneProofFor("abc")).toBeNull();
  });

  it("ends with the code window", () => {
    rememberPhoneProof(TEST_PHONE, ID);
    clock = T0 + CODE_VERIFIED_WINDOW_MS - 1;
    expect(phoneProofFor(TEST_PHONE)).toBe(ID);
    clock = T0 + CODE_VERIFIED_WINDOW_MS;
    expect(phoneProofFor(TEST_PHONE)).toBeNull();
  });

  it("is not handed to another account (a switch in another tab)", () => {
    proven("acc-1");
    setSession(session("acc-2"));
    expect(phoneProofFor(TEST_PHONE)).toBeNull();
  });

  it("is never written to storage by itself", () => {
    rememberPhoneProof(TEST_PHONE, ID);
    expect(keysHolding(ID)).toEqual([]);
  });

  it("draftPhoneProven on api needs the draft flag and the proof", () => {
    const draft = proven();
    expect(draftPhoneProven(draft)).toBe(true);
    expect(draftPhoneProven({ ...draft, verifiedPhone: null })).toBe(false);
    forgetPhoneProof(); // a reload between the code and the send
    expect(draftPhoneProven(draft)).toBe(false);
  });
});

describe("the proof in the order request", () => {
  it("goes out as phone_check_id, and a retry re-sends the same bytes", async () => {
    const draft = proven();
    answer = cut;
    expect(await submitOrder(draft)).toEqual({ status: "lost" });
    expect(JSON.parse(bodies[0]!).phone_check_id).toBe(ID);
    // A lost answer is the one case where the id stays stored: inside the bytes to re-send.
    expect(keysHolding(ID)).toEqual(["fg.order.draft.v1"]);

    forgetPhoneProof(); // a reload
    answer = () => json(201, { tracking_number: "FG-5A1C-0001" });
    expect((await submitOrder(draft)).status).toBe("created");
    expect(bodies[1]).toBe(bodies[0]);
  });

  it("without a proof no phone_check_id is sent", async () => {
    setSession(session("acc-1"));
    answer = cut;
    await submitOrder(saveDraft(apiReadyDraft(T0), T0));
    expect(bodies[0]).not.toContain("phone_check_id");
  });

  it("created: the id is in no key and the proof is gone", async () => {
    const draft = proven();
    answer = () => json(201, { tracking_number: "FG-5A1C-0001" });
    await submitOrder(draft);
    expect(keysHolding(ID)).toEqual([]);
    expect(phoneProofFor(TEST_PHONE)).toBeNull();
  });

  // RV-31: refused before the server spends the proof, so the same proof goes out again.
  it("refused for another reason: the id is in no key, the proof is kept", async () => {
    const draft = proven();
    answer = () => failure(410, "QUOTE_EXPIRED");
    await submitOrder(draft);
    expect(loadDraft()).not.toBeNull();
    expect(keysHolding(ID)).toEqual([]);
    expect(phoneProofFor(TEST_PHONE)).toBe(ID);
    expect(draftPhoneProven(loadDraft()!)).toBe(true);
  });

  it.each(["phoneRequired", "invalid"])(
    "refused for the proof (%s): the id is in no key and the proof is gone",
    async (reason) => {
      const draft = proven();
      answer = () => failure(422, "RULE_REFUSED", [{ name: "phone_check_id", reason }]);
      expect(await submitOrder(draft)).toEqual({ status: "refused", error: "phoneNotVerified" });
      expect(keysHolding(ID)).toEqual([]);
      expect(phoneProofFor(TEST_PHONE)).toBeNull();
    },
  );

  it("an id refused as invalid asks for a new code", async () => {
    const draft = proven();
    answer = () => failure(422, "RULE_REFUSED", [{ name: "phone_check_id", reason: "invalid" }]);
    expect(await submitOrder(draft)).toEqual({ status: "refused", error: "phoneNotVerified" });
    expect(loadDraft()?.verifiedPhone).toBeNull();
  });
});

describe("D2: sign-out and account change", () => {
  /** A draft holding the id in its stored body, as after a lost answer. */
  async function lost(userId = "acc-1") {
    const draft = proven(userId);
    answer = cut;
    await submitOrder(draft);
    expect(keysHolding(ID)).toHaveLength(1);
  }

  it.each([
    ["sign-out", signOut],
    ["a staff session (clearSessionCopy)", clearSessionCopy],
  ])("%s: the id is in no key and the proof is gone", async (_label, end) => {
    await lost();
    end();
    expect(keysHolding(ID)).toEqual([]);
    setSession(session("acc-1"));
    expect(phoneProofFor(TEST_PHONE)).toBeNull();
  });

  // GH-143: an ended session keeps the pending body for its owner; nothing else holds the id.
  it("a session that expired: the id stays only in the locked draft, the proof is gone", async () => {
    await lost();
    expireSession();
    expect(keysHolding(ID)).toEqual([DRAFT_KEY]);
    expect(loadDraft()).toBeNull();
    setSession(session("acc-1"));
    expect(phoneProofFor(TEST_PHONE)).toBeNull();
  });

  const auth = (userId: string) =>
    createApiAuth(
      createApiClient({
        fetch: async (request) =>
          request.method === "POST" ? json(201, me(userId)) : json(200, me(userId)),
        baseUrl: "http://api.test",
      }),
    );

  it.each([
    ["refreshSession", (userId: string) => auth(userId).refreshSession()],
    ["signIn", (userId: string) => auth(userId).signIn("+21620123456", "password-1")],
    [
      "signUp",
      (userId: string) =>
        auth(userId).signUp(
          {
            kind: "individual",
            name: "Amel Test",
            phone: "+21620123456",
            email: null,
            password: "password-1",
            locale: "fr",
          } as never,
          "check-1",
        ),
    ],
  ])("%s as another account removes the draft and the id", async (_label, change) => {
    await lost("acc-1");
    await change("acc-2");
    expect(keysHolding(ID)).toEqual([]);
    expect(loadDraft()).toBeNull();
    expect(phoneProofFor(TEST_PHONE)).toBeNull();
  });

  it("the same account again keeps the draft", async () => {
    await lost("acc-1");
    await auth("acc-1").refreshSession();
    expect(loadDraft()?.pendingSubmit).not.toBeNull();
  });

  it("a guest who signs in keeps the draft (the way back from /connexion)", async () => {
    saveDraft(apiReadyDraft(T0), T0);
    await auth("acc-1").signIn("+21620123456", "password-1");
    expect(loadDraft()).not.toBeNull();
  });
});
