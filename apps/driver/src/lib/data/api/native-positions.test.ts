import { describe, expect, it, vi } from "vitest";
import type { HttpOptions, HttpResponse } from "@capacitor/core";
import { createApiPositions } from "./positions";
import { createNativePositions } from "./native-positions";

const DRIVER = "22222222-2222-4222-8222-222222222222";
const item = (id: string) => ({
  eventId: id,
  occurredAt: "2026-12-16T10:00:00.000Z",
  lat: 36.8,
  lng: 10.18,
  accuracyM: 10,
});
const errorBody = (fields: { name: string; reason: string }[] = []) => ({
  error: { code: "X", message: "x", fields, trace_id: "t" },
});
const auth = (signedIn = true) => ({
  currentSession: () =>
    signedIn ? { driverId: DRIVER, firstName: "Sami", deviceId: "d", managerPhone: null } : null,
});

function setup(
  status: number,
  data: unknown,
  headers: Record<string, string> = {},
  signedIn = true,
) {
  const request = vi.fn(async (_options: HttpOptions): Promise<HttpResponse> => ({
    status,
    data,
    headers,
    url: "",
  }));
  const onUnauthorized = vi.fn();
  const onServerTime = vi.fn();
  const port = createNativePositions(auth(signedIn), {
    http: { request },
    baseUrl: "http://d.test",
    locale: () => "ar",
    headers: () => ({ Authorization: "Bearer t" }),
    onUnauthorized,
    onServerTime,
  });
  return { port, request, onUnauthorized, onServerTime };
}

describe("T13 LIV-02 native positions adapter (CapacitorHttp)", () => {
  it("T13 LIV-02 sends the contract body with an absolute URL, headers and timeouts, without fetch or timers", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const timer = vi.spyOn(globalThis, "setTimeout");
    const { port, request, onServerTime } = setup(
      200,
      { recorded: 1, ignored: 0 },
      { date: "Wed, 16 Dec 2026 10:00:00 GMT" },
    );
    expect(await port.send(DRIVER, [item("a")])).toEqual({ kind: "ok", recorded: 1, ignored: 0 });
    expect(request.mock.calls[0]![0]).toEqual({
      url: "http://d.test/v1/positions",
      method: "POST",
      headers: {
        Authorization: "Bearer t",
        "Content-Type": "application/json",
        "Accept-Language": "ar",
      },
      data: {
        items: [
          {
            event_id: "a",
            occurred_at: "2026-12-16T10:00:00.000Z",
            lat: 36.8,
            lng: 10.18,
            accuracy_m: 10,
          },
        ],
      },
      connectTimeout: 10_000,
      readTimeout: 10_000,
    });
    expect(onServerTime).toHaveBeenCalledWith("Wed, 16 Dec 2026 10:00:00 GMT");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(timer).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("T13 the URL is on the page origin without a base URL", async () => {
    const request = vi.fn(async (_o: HttpOptions) => ({
      status: 200,
      data: { recorded: 0, ignored: 0 },
      headers: {},
      url: "",
    }));
    await createNativePositions(auth(), { http: { request } }).send(DRIVER, [item("a")]);
    expect(request.mock.calls[0]![0].url).toBe(`${location.origin}/v1/positions`);
  });

  it("T13 401 tells onUnauthorized", async () => {
    const s = setup(401, errorBody());
    expect(await s.port.send(DRIVER, [item("a")])).toEqual({ kind: "ended" });
    expect(s.onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("T13 not the signed-in driver: nothing is sent", async () => {
    const s = setup(200, {}, {}, false);
    expect(await s.port.send(DRIVER, [item("a")])).toEqual({ kind: "ended" });
    expect(s.request).not.toHaveBeenCalled();
  });

  it.each<[number | "lost", unknown]>([
    [200, { recorded: 1, ignored: 1 }],
    [200, { nope: 1 }],
    [200, "<html>"],
    [400, errorBody([{ name: "items[1].occurred_at", reason: "future" }])],
    [400, errorBody()],
    [400, "bad"],
    [401, errorBody()],
    [403, errorBody()],
    [409, errorBody()],
    [500, errorBody()],
    [503, ""],
    ["lost", null],
  ])("T13 same result as the browser adapter for %s %j", async (status, data) => {
    const items = [item("a"), item("b")];
    const web = createApiPositions(auth(), {
      baseUrl: "http://d.test",
      onServerTime: () => {},
      fetch: async () => {
        if (status === "lost") throw new TypeError("cut");
        return new Response(typeof data === "string" ? data : JSON.stringify(data), {
          status,
          headers: {
            "content-type": typeof data === "string" ? "text/html" : "application/json",
          },
        });
      },
    });
    const native = createNativePositions(auth(), {
      baseUrl: "http://d.test",
      onServerTime: () => {},
      http: {
        request: async () => {
          if (status === "lost") throw new Error("cut");
          return { status, data, headers: {}, url: "" };
        },
      },
    });
    expect(await native.send(DRIVER, items)).toEqual(await web.send(DRIVER, items));
  });
});
