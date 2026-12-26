import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "./client";
import { serverClock } from "../../server-clock";
import { NetworkError } from "./errors";

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const sentRequest = (fn: { mock: { calls: unknown[][] } }) => fn.mock.calls[0]![0] as Request;

describe("driver api client (fake fetch, no network)", () => {
  it("calls the same origin /v1 path with the app language and the same-origin cookie mode", async () => {
    const fetchImpl = vi.fn(async (_: Request) => json(200, { status: "ok" }));
    const client = createApiClient({
      fetch: fetchImpl,
      locale: () => "ar",
      baseUrl: "http://d.test",
    });
    await client.GET("/v1/health");
    const request = sentRequest(fetchImpl);
    expect(new URL(request.url).pathname).toBe("/v1/health");
    expect(request.headers.get("accept-language")).toBe("ar");
    expect(request.credentials).toBe("same-origin");
  });

  it("reads the language again on every call", async () => {
    let locale = "fr";
    const fetchImpl = vi.fn(async (_: Request) => json(200, { status: "ok" }));
    const client = createApiClient({
      fetch: fetchImpl,
      locale: () => locale,
      baseUrl: "http://d.test",
    });
    await client.GET("/v1/health");
    locale = "en";
    await client.GET("/v1/health");
    const languages = fetchImpl.mock.calls.map(([r]) => r.headers.get("accept-language"));
    expect(languages).toEqual(["fr", "en"]);
  });

  it("a failed fetch becomes NetworkError", async () => {
    const fetchImpl = vi.fn(async (_: Request): Promise<Response> => {
      throw new TypeError("fetch failed");
    });
    const client = createApiClient({ fetch: fetchImpl, baseUrl: "http://d.test" });
    await expect(client.GET("/v1/health")).rejects.toBeInstanceOf(NetworkError);
  });

  it("a call longer than the timeout becomes NetworkError", async () => {
    const fetchImpl = vi.fn(
      (input: Request) =>
        new Promise<Response>((_, reject) => {
          input.signal.addEventListener("abort", () => reject(new DOMException("aborted")));
        }),
    );
    const client = createApiClient({ fetch: fetchImpl, baseUrl: "http://d.test", timeoutMs: 20 });
    await expect(client.GET("/v1/health")).rejects.toBeInstanceOf(NetworkError);
  });

  it("the default timeout is 10 s", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(
        (input: Request) =>
          new Promise<Response>((_, reject) => {
            input.signal.addEventListener("abort", () => reject(new DOMException("aborted")));
          }),
      );
      const client = createApiClient({ fetch: fetchImpl, baseUrl: "http://d.test" });
      const call = client.GET("/v1/health").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(9_999);
      let settled = false;
      void call.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await call).toBeInstanceOf(NetworkError);
    } finally {
      vi.useRealTimers();
    }
  });

  it("feeds the server clock with the Date header of every answer, failures included", async () => {
    const seen: string[] = [];
    const answers = [
      json(200, {}, { date: "Tue, 15 Dec 2026 10:00:00 GMT" }),
      json(500, {}, { date: "Tue, 15 Dec 2026 10:00:05 GMT" }),
      json(200, {}),
    ];
    const fetchImpl = vi.fn(async (_: Request) => answers.shift()!);
    const client = createApiClient({
      fetch: fetchImpl,
      baseUrl: "http://d.test",
      onServerTime: (value) => seen.push(value),
    });
    await client.GET("/v1/health");
    await client.GET("/v1/health");
    await client.GET("/v1/health");
    expect(seen).toEqual(["Tue, 15 Dec 2026 10:00:00 GMT", "Tue, 15 Dec 2026 10:00:05 GMT"]);
  });

  it("R402 #582 sets the shared clock by default, but not with an answer read after the phone slept", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"], now: Date.UTC(2026, 11, 15, 10) });
    try {
      let asleep = 0;
      const client = createApiClient({
        fetch: async () => {
          const date = new Date().toUTCString();
          // The clock goes on, the page's count does not.
          vi.setSystemTime(Date.now() + asleep);
          return json(200, {}, { date });
        },
        baseUrl: "http://d.test",
      });
      await client.GET("/v1/health");
      expect(serverClock.certain()).toBe("yes");
      asleep = 600_000;
      await client.GET("/v1/health");
      expect(serverClock.certain()).toBe("no");
      expect(serverClock.nowMs()).toBeGreaterThanOrEqual(Date.UTC(2026, 11, 15, 10, 10));
    } finally {
      vi.useRealTimers();
      localStorage.clear();
    }
  });

  it("any 401 calls onUnauthorized, except the sign-in attempt (a wrong PIN is not an ended session)", async () => {
    const onUnauthorized = vi.fn();
    const fetchImpl = vi.fn(async (_: Request) => json(401, {}));
    const client = createApiClient({ fetch: fetchImpl, baseUrl: "http://d.test", onUnauthorized });
    await client.POST("/v1/driver/sessions", {
      body: { device_id: "11111111-1111-4111-8111-111111111111", pin: "0000", transport: "cookie" },
    });
    expect(onUnauthorized).not.toHaveBeenCalled();
    await client.GET("/v1/driver/session");
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("S1: a body that never finishes is cut by the timeout and becomes NetworkError", async () => {
    const stalled = () =>
      new Response(new ReadableStream({ start() {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const client = createApiClient({
      fetch: async () => stalled(),
      baseUrl: "http://d.test",
      timeoutMs: 20,
    });
    await expect(client.GET("/v1/health")).rejects.toBeInstanceOf(NetworkError);
  });

  it("S1: a body that errors while it is read becomes NetworkError", async () => {
    const broken = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError("network error"));
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const client = createApiClient({ fetch: async () => broken(), baseUrl: "http://d.test" });
    await expect(client.GET("/v1/health")).rejects.toBeInstanceOf(NetworkError);
  });

  it("S1: status, headers and body come through, and a 204 stays empty", async () => {
    const answers = [
      json(200, { status: "ok" }, { "retry-after": "7" }),
      new Response(null, { status: 204 }),
    ];
    const client = createApiClient({
      fetch: async () => answers.shift()!,
      baseUrl: "http://d.test",
    });
    const ok = await client.GET("/v1/health");
    expect(ok.response.status).toBe(200);
    expect(ok.response.headers.get("retry-after")).toBe("7");
    expect(ok.data).toEqual({ status: "ok" });
    const none = await client.DELETE("/v1/sessions");
    expect(none.response.status).toBe(204);
  });
});
