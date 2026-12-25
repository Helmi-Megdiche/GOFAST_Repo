import { describe, expect, it, vi } from "vitest";
import { onAnswerLost } from "@fastgo/ui/answer-lost";
import { createApiClient, fetchMe, signOutStaff } from "./api";

// GH-25 25b S1: DELETE /v1/sessions. A sign-out that did not happen on the server must not look like one (the session cookie would still work,
// and the next GET /v1/me would sign the person back in). 401 means there was no session: already signed out.
const answering = (status: number) => {
  const seen: Array<{ method: string; url: string }> = [];
  const client = createApiClient({
    baseUrl: "http://localhost",
    fetch: async (request) => {
      seen.push({ method: request.method, url: new URL(request.url, "http://localhost").pathname });
      return new Response(status === 204 ? null : JSON.stringify({ error: { code: "X" } }), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, seen };
};

describe("signOutStaff: true only when the server session is gone", () => {
  it.each([
    [204, true],
    [200, true],
    [401, true], // no session any more: the same as signed out
    [403, false],
    [500, false],
    [503, false],
  ])("DELETE /v1/sessions answering %i gives %s", async (status, expected) => {
    const { client, seen } = answering(status);
    expect(await signOutStaff(client)).toBe(expected);
    expect(seen).toEqual([{ method: "DELETE", url: "/v1/sessions" }]);
  });

  it("a network error (the fetch rejects) is not a sign-out", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        throw new TypeError("network down");
      },
    });
    expect(await signOutStaff(client)).toBe(false);
  });

  it("a timeout is not a sign-out", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      timeoutMs: 20,
      fetch: (request) =>
        new Promise((_resolve, reject) =>
          request.signal.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    });
    expect(await signOutStaff(client)).toBe(false);
  });
});

// #509 did the same for the website: the time limit covers the whole answer, not only its headers.
describe("createApiClient: the body is inside the time limit", () => {
  const headers = { "content-type": "application/json" };

  it("a body that never ends is cut at timeoutMs", async () => {
    vi.useFakeTimers();
    try {
      // As the real fetch: the abort of the request errors the body stream.
      const client = createApiClient({
        baseUrl: "http://localhost",
        timeoutMs: 5_000,
        fetch: async (request) =>
          new Response(
            new ReadableStream({
              start(controller) {
                request.signal.addEventListener("abort", () =>
                  controller.error(new DOMException("aborted", "AbortError")),
                );
              },
            }),
            { status: 200, headers },
          ),
      });
      let answer: unknown = "waiting";
      void fetchMe(client).then((value) => (answer = value));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(answer).toBe("waiting");
      await vi.advanceTimersByTimeAsync(1);
      expect(answer).toEqual({ status: "error" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("status, status text, headers and a blob body survive", async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 255]);
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () =>
        new Response(bytes, {
          status: 200,
          statusText: "Fine",
          headers: { "content-type": "application/pdf", "x-trace": "tr-1" },
        }),
    });
    const { data, response } = await client.GET("/v1/parcel-labels", {
      params: { query: { order_id: ["o1"] } },
      parseAs: "blob",
    });
    expect(response.status).toBe(200);
    expect(response.statusText).toBe("Fine");
    expect(response.headers.get("x-trace")).toBe("tr-1");
    expect([...new Uint8Array(await (data as unknown as Blob).arrayBuffer())]).toEqual([...bytes]);
  });
});

// R202 GH-438: a lost answer of a keyed write (409, request/answerLost) is handed to every screen as request/busy, which keeps the key.
const lostBody = (reason: string) => ({
  error: {
    code: "STATE_CONFLICT",
    message: "Conflit",
    fields: [{ name: "request", reason }],
    trace_id: "t-1",
  },
});
const conflict = (body: unknown, status = 409) =>
  createApiClient({
    baseUrl: "http://localhost",
    fetch: async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
  });
const post = (client: ReturnType<typeof createApiClient>) =>
  client.POST("/v1/tickets", {
    params: { header: { "Idempotency-Key": "k" } },
    body: {} as never,
  });

describe("R202 GH-438: answerLost", () => {
  it("reads as busy, the rest of the answer unchanged, and the signal fires once", async () => {
    const heard = vi.fn();
    const stop = onAnswerLost(heard);
    const { error, response } = await post(conflict(lostBody("answerLost")));
    stop();
    expect(response.status).toBe(409);
    expect(error).toEqual(lostBody("busy"));
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["busy", 409],
    ["archived", 409],
    ["answerLost", 422],
  ])("leaves %s on a %i as it is, without a signal", async (reason, status) => {
    const heard = vi.fn();
    const stop = onAnswerLost(heard);
    const { error } = await post(conflict(lostBody(reason), status));
    stop();
    expect(error).toEqual(lostBody(reason));
    expect(heard).not.toHaveBeenCalled();
  });

  it("leaves a 409 that is not JSON readable", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => new Response("conflict", { status: 409 }),
    });
    const { error, response } = await post(client);
    expect(response.status).toBe(409);
    expect(error).toBe("conflict");
  });
});
