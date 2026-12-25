import { describe, expect, it, vi } from "vitest";
import { onAnswerLost } from "@fastgo/ui/answer-lost";
import { createApiClient } from "./client";
import {
  GOOGLE_PENDING_KEY,
  SESSION_KEY,
  adoptSession,
  clearSessionCopy,
  expireSession,
  getSession,
  setSession,
  signOut,
  whoAsked,
  type Session,
} from "../data/session";
import { DRAFT_KEY, isDraftLocked, loadDraft, saveDraft } from "../order/draft";
import { readyDraft } from "../order/test-draft";
import { readJson, useMemoryStorage as freshStorage, writeJson } from "../storage";
import { NetworkError, PersonLeftError } from "./errors";

const json = (status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

describe("api client (fake fetch, no network)", () => {
  it("calls the same origin /v1 path, with the language and the cookie when given", async () => {
    const fetchImpl = vi.fn(async () => json(200, { status: "ok" }));
    const client = createApiClient({
      fetch: fetchImpl,
      locale: "ar",
      cookie: "sid=abc",
      baseUrl: "http://web.test",
    });
    await client.GET("/v1/health");
    const request = (fetchImpl.mock.calls as unknown as [Request][])[0]![0];
    expect(new URL(request.url).pathname).toBe("/v1/health");
    expect(request.headers.get("accept-language")).toBe("ar");
    expect(request.headers.get("cookie")).toBe("sid=abc");
  });

  it("a failed fetch becomes NetworkError", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const client = createApiClient({ fetch: fetchImpl, baseUrl: "http://web.test" });
    await expect(client.GET("/v1/health")).rejects.toBeInstanceOf(NetworkError);
  });

  it("a call that takes longer than the timeout becomes NetworkError", async () => {
    const fetchImpl = vi.fn(
      (input: Request) =>
        new Promise<Response>((_, reject) => {
          input.signal.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const client = createApiClient({ fetch: fetchImpl, baseUrl: "http://web.test", timeoutMs: 20 });
    await expect(client.GET("/v1/health")).rejects.toBeInstanceOf(NetworkError);
  });

  describe("a 401 clears the session copy (Change B)", () => {
    const session = {
      accountId: "acc-1",
      userId: "acc-1",
      role: null,
      kind: "customer" as const,
      contract: null,
      phoneVerified: true,
      maskedPhone: "+216 ** *** 123",
    };
    const call = async (status: number, clearSessionOn401: boolean) => {
      freshStorage();
      setSession(session);
      const client = createApiClient({
        fetch: vi.fn(async () =>
          json(status, {
            error: { code: "AUTH_REQUIRED", message: "x", fields: [], trace_id: "t" },
          }),
        ),
        baseUrl: "http://web.test",
        clearSessionOn401,
      });
      await client.GET("/v1/me");
    };

    it("any 401 from any /v1 call removes the copy when the auth domain is on the API", async () => {
      await call(401, true);
      expect(getSession()).toBeNull();
    });

    it("a 401 locks the order draft (GH-143) and drops a pending Google sign-in", async () => {
      freshStorage();
      setSession(session);
      saveDraft(readyDraft(Date.now()));
      writeJson(GOOGLE_PENDING_KEY, { id: "g-1" });
      const client = createApiClient({
        fetch: vi.fn(async () => json(401, { error: { code: "AUTH_REQUIRED" } })),
        baseUrl: "http://web.test",
        clearSessionOn401: true,
      });
      await client.GET("/v1/me");
      expect(getSession()).toBeNull();
      expect(loadDraft()).toBeNull();
      expect(isDraftLocked()).toBe(true);
      expect(readJson(GOOGLE_PENDING_KEY)).toBeNull();
    });

    // GH-125 (CMD-03): a guest has no session to end. The draft is theirs and sign-in leads back to it.
    it("a 401 with nobody signed in keeps the guest's order draft", async () => {
      freshStorage();
      writeJson(DRAFT_KEY, { step: "colis" });
      const client = createApiClient({
        fetch: vi.fn(async () => json(401, { error: { code: "AUTH_REQUIRED" } })),
        baseUrl: "http://web.test",
        clearSessionOn401: true,
      });
      await client.GET("/v1/me");
      expect(readJson(DRAFT_KEY)).toEqual({ step: "colis" });
    });

    it("a 401 from POST /v1/sessions (wrong password) keeps everything", async () => {
      freshStorage();
      setSession(session);
      writeJson(DRAFT_KEY, { step: "colis" });
      const client = createApiClient({
        fetch: vi.fn(async () => json(401, { error: { code: "AUTH_REQUIRED" } })),
        baseUrl: "http://web.test",
        clearSessionOn401: true,
      });
      await client.POST("/v1/sessions", { body: { identifier: "x", password: "y" } });
      expect(getSession()).toEqual(session);
      expect(readJson(DRAFT_KEY)).not.toBeNull();
    });

    it("another status keeps the copy", async () => {
      await call(500, true);
      expect(getSession()).toEqual(session);
    });

    it("on the mock (option off) a 401 keeps the copy", async () => {
      await call(401, false);
      expect(getSession()).toEqual(session);
      expect(SESSION_KEY).toBe("fg.mock.session");
    });
  });
});

describe("api client: the body is inside the guard (GH-503)", () => {
  const text = new TextEncoder();
  const headers = { "content-type": "application/json", "x-trace": "tr-1" };
  const cut = (status: number) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(text.encode('{"status":'));
        },
        pull(controller) {
          controller.error(new TypeError("terminated"));
        },
      }),
      { status, headers },
    );
  const client = (respond: (request: Request) => Response, timeoutMs?: number) =>
    createApiClient({
      fetch: async (request) => respond(request),
      baseUrl: "http://web.test",
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });

  it("a body cut after the headers becomes NetworkError", async () => {
    await expect(client(() => cut(200)).GET("/v1/health")).rejects.toBeInstanceOf(NetworkError);
  });

  it("a body that never ends is cut at timeoutMs", async () => {
    vi.useFakeTimers();
    try {
      // As the real fetch: the abort of the request errors the body stream.
      const stalled = (request: Request) =>
        new Response(
          new ReadableStream({
            start(controller) {
              request.signal.addEventListener("abort", () =>
                controller.error(new DOMException("aborted", "AbortError")),
              );
            },
          }),
          { status: 200, headers },
        );
      let failure: unknown = null;
      void client(stalled, 5_000)
        .GET("/v1/health")
        .catch((error: unknown) => {
          failure = error;
        });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(failure).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(failure).toBeInstanceOf(NetworkError);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a 204 still works", async () => {
    const { response, error } = await client(() => new Response(null, { status: 204 })).DELETE(
      "/v1/sessions",
    );
    expect(response.status).toBe(204);
    expect(error).toBeUndefined();
  });

  it("status, status text, headers and a blob body survive", async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 255]);
    const { data, response } = await client(
      () =>
        new Response(bytes, {
          status: 200,
          statusText: "Fine",
          headers: { "content-type": "application/pdf", "x-trace": "tr-1" },
        }),
    ).GET("/v1/parcel-labels", { params: { query: { order_id: ["o1"] } }, parseAs: "blob" });
    expect(response.status).toBe(200);
    expect(response.statusText).toBe("Fine");
    expect(response.headers.get("x-trace")).toBe("tr-1");
    expect([...new Uint8Array(await (data as unknown as Blob).arrayBuffer())]).toEqual([...bytes]);
  });

  it("a 401 with a cut body still ends the session", async () => {
    freshStorage();
    setSession({
      accountId: "acc-1",
      userId: "acc-1",
      role: null,
      kind: "customer",
      contract: null,
      phoneVerified: true,
      maskedPhone: "+216 ** *** 123",
    });
    const api = createApiClient({
      fetch: async () => cut(401),
      baseUrl: "http://web.test",
      clearSessionOn401: true,
    });
    await expect(api.GET("/v1/me")).rejects.toBeInstanceOf(NetworkError);
    expect(getSession()).toBeNull();
  });
});

describe("GH-143: an answer after the person who asked has left", () => {
  const person = (id: string) =>
    ({ accountId: id, userId: id, kind: "customer", role: null }) as Session;
  /** GET /v1/me, its answer held while `meanwhile` happens. */
  async function held(meanwhile: () => void, status = 200) {
    const client = createApiClient({
      baseUrl: "http://web.test",
      clearSessionOn401: true,
      fetch: async () => {
        meanwhile();
        return json(status, { phone: "+21650000000" });
      },
    });
    const { response } = await client.GET("/v1/me");
    return response.status;
  }

  it.each([
    ["signed out, nobody after", () => clearSessionCopy()],
    ["the account closed", () => signOut()],
    [
      "signed out, somebody else after",
      () => {
        clearSessionCopy();
        adoptSession(person("b"));
      },
    ],
    [
      "signed out, the same person again",
      () => {
        clearSessionCopy();
        adoptSession(person("a"));
      },
    ],
    ["replaced without a sign-out", () => adoptSession(person("b"))],
    [
      "expired, then somebody else",
      () => {
        expireSession();
        adoptSession(person("b"));
      },
    ],
    ["replaced in another tab", () => writeJson(SESSION_KEY, person("b"))],
  ])("%s: the caller gets no answer, a lost one", async (_, meanwhile) => {
    freshStorage();
    setSession(person("a"));
    const asked = held(meanwhile);
    await expect(asked).rejects.toBeInstanceOf(PersonLeftError);
    await expect(asked).rejects.toBeInstanceOf(NetworkError);
  });

  it.each([
    ["in this tab", () => adoptSession(person("b"))],
    ["in another tab", () => setSession(person("b"))],
  ])(
    "the late 401 of the person before does not end the next one's session, opened %s",
    async (_, signIn) => {
      freshStorage();
      setSession(person("a"));
      await expect(held(signIn, 401)).rejects.toThrow();
      expect(getSession()).toMatchObject({ userId: "b" });
    },
  );

  it("the sign-out leaves while the body is read", async () => {
    freshStorage();
    setSession(person("a"));
    const body = new ReadableStream(
      {
        pull(controller) {
          clearSessionCopy();
          controller.enqueue(new TextEncoder().encode("{}"));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    ); // No `pull` before the body is read.
    const client = createApiClient({
      baseUrl: "http://web.test",
      fetch: async () => new Response(body),
    });
    await expect(client.GET("/v1/me")).rejects.toBeInstanceOf(PersonLeftError);
  });

  it("nothing happened: the answer is theirs", async () => {
    freshStorage();
    setSession(person("a"));
    expect(await held(() => undefined)).toBe(200);
  });

  it("the session expired and came back to the same person: the answer is theirs", async () => {
    freshStorage();
    setSession(person("a"));
    const meanwhile = () => (expireSession(), adoptSession(person("a")));
    expect(await order(meanwhile, 201)).toBe(201);
  });

  it("A asked, expired, B signed in and expired too: A has left", () => {
    freshStorage();
    setSession(person("a"));
    const left = whoAsked();
    expireSession();
    adoptSession(person("b"));
    expireSession();
    expect(left()).toBe(true);
  });
});

/** POST /v1/orders, its answer held while `meanwhile` happens: it says nothing about the session. */
async function order(meanwhile: () => unknown, status: number) {
  const client = createApiClient({
    baseUrl: "http://web.test",
    clearSessionOn401: true,
    fetch: async () => {
      meanwhile();
      return json(status, { tracking_number: "FG-5A1C-0001" });
    },
  });
  const { response } = await client.POST("/v1/orders", {
    params: { header: { "Idempotency-Key": "k-1" } },
    body: {} as never,
  });
  return response.status;
}

describe("GH-575: an answer older than a sign-in", () => {
  const person = (id: string) =>
    ({ accountId: id, userId: id, kind: "customer", role: null }) as Session;
  /** A GET held while `meanwhile` happens. */
  async function get(
    meanwhile: () => unknown,
    status: number,
    path: "/v1/me" | "/v1/health" = "/v1/me",
    clearSessionOn401 = true,
  ) {
    const client = createApiClient({
      baseUrl: "http://web.test",
      clearSessionOn401,
      fetch: async () => {
        await meanwhile();
        return json(status, {});
      },
    });
    return (await client.GET(path)).response.status;
  }
  async function lost(asked: Promise<unknown>) {
    await expect(asked).rejects.toBeInstanceOf(NetworkError);
    await expect(asked).rejects.not.toBeInstanceOf(PersonLeftError);
  }

  it.each([
    ["in this tab", () => adoptSession(person("a"))],
    ["in another tab", () => writeJson(SESSION_KEY, person("a"))],
  ])("a guest's 401 after a sign-in %s keeps the new copy", async (_, signIn) => {
    freshStorage();
    await lost(get(signIn, 401));
    expect(getSession()).toMatchObject({ userId: "a" });
  });

  it.each(["/v1/me", "/v1/health"] as const)(
    "expired then the same person again: the late 401 of %s keeps the copy",
    async (path) => {
      freshStorage();
      setSession(person("a"));
      await lost(get(() => (expireSession(), adoptSession(person("a"))), 401, path));
      expect(getSession()).toMatchObject({ userId: "a" });
    },
  );

  it("the same person signs in again over their copy: the late 401 keeps it", async () => {
    freshStorage();
    setSession(person("a"));
    await lost(get(() => adoptSession(person("a")), 401, "/v1/health"));
    expect(getSession()).toMatchObject({ userId: "a" });
  });

  it.each([true, false])(
    "a late 200 of /v1/me is lost, whatever clearSessionOn401 says (%s)",
    async (clear) => {
      freshStorage();
      await lost(get(() => adoptSession(person("b")), 200, "/v1/me", clear));
    },
  );

  it("a sign-in while the body is read", async () => {
    freshStorage();
    const body = new ReadableStream(
      {
        pull(controller) {
          adoptSession(person("a"));
          controller.enqueue(new TextEncoder().encode("{}"));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    ); // No `pull` before the body is read.
    const client = createApiClient({
      baseUrl: "http://web.test",
      fetch: async () => new Response(body),
    });
    await lost(client.GET("/v1/me"));
  });

  it("a guest's order answer still reaches the guest who signed in", async () => {
    freshStorage();
    expect(await order(() => adoptSession(person("a")), 201)).toBe(201);
  });

  it("another answer still reaches the guest who signed in", async () => {
    freshStorage();
    expect(await get(() => adoptSession(person("a")), 200, "/v1/health")).toBe(200);
  });

  it.each([
    ["nothing happened", () => undefined],
    ["a plain re-read of the same person", () => adoptSession(person("a"), "read")],
  ])("%s: a 401 still ends the session", async (_, meanwhile) => {
    freshStorage();
    setSession(person("a"));
    expect(await get(meanwhile, 401)).toBe(401);
    expect(getSession()).toBeNull();
  });
});

// R202 GH-438: a lost answer of a keyed write (409, request/answerLost) reaches every screen as a cut connection, which keeps the key and says "perhaps saved".
const lostBody = (reason: string) => ({
  error: {
    code: "STATE_CONFLICT",
    message: "Conflit",
    fields: [{ name: "request", reason }],
    trace_id: "t-1",
  },
});
const postClaim = (fetchImpl: () => Promise<Response>) =>
  createApiClient({ baseUrl: "http://web.test", fetch: fetchImpl }).POST("/v1/tickets", {
    params: { header: { "Idempotency-Key": "k" } },
    body: {} as never,
  });

describe("R202 GH-438: answerLost", () => {
  it("is a cut connection for the caller, and the signal fires once", async () => {
    const heard = vi.fn();
    const stop = onAnswerLost(heard);
    await expect(postClaim(async () => json(409, lostBody("answerLost")))).rejects.toThrow(
      "network",
    );
    stop();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["busy", 409],
    ["archived", 409],
    ["answerLost", 422],
  ])("leaves %s on a %i as it is, without a signal", async (reason, status) => {
    const heard = vi.fn();
    const stop = onAnswerLost(heard);
    const { error } = await postClaim(async () => json(status, lostBody(reason)));
    stop();
    expect(error).toEqual(lostBody(reason));
    expect(heard).not.toHaveBeenCalled();
  });

  it("is not told to somebody else who signed in while the body was read", async () => {
    const person = (id: string) =>
      ({ accountId: id, userId: id, kind: "customer", role: null }) as Session;
    freshStorage();
    setSession(person("a"));
    const heard = vi.fn();
    const stop = onAnswerLost(heard);
    const body = new ReadableStream(
      {
        pull(controller) {
          adoptSession(person("b"));
          controller.enqueue(new TextEncoder().encode(JSON.stringify(lostBody("answerLost"))));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    ); // No `pull` before the body is read.
    const asked = postClaim(async () => new Response(body, { status: 409 }));
    await expect(asked).rejects.toBeInstanceOf(PersonLeftError);
    stop();
    expect(heard).not.toHaveBeenCalled();
  });

  it("leaves a 409 that is not JSON readable", async () => {
    const { error, response } = await postClaim(async () => new Response("x", { status: 409 }));
    expect(response.status).toBe(409);
    expect(error).toBe("x");
  });
});
