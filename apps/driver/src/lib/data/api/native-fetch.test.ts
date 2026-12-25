// @vitest-environment node
// Node's Request and FormData serialise multipart as a browser does.
import type { HttpOptions, HttpResponse } from "@capacitor/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "./client";
import { NetworkError } from "./errors";
import { createApiMissions } from "./missions";
import { createNativeFetch } from "@fastgo/native/native-fetch";
import { isPublicRoute } from "./public-routes";

const ORIGIN = "https://api.test";
const DEVICE = "11111111-1111-4111-8111-111111111111";

function setup(answer: Partial<HttpResponse> = {}, token: string | null = "tok-1") {
  const request = vi.fn(async (_options: HttpOptions): Promise<HttpResponse> => ({
    status: 200,
    data: { ok: true },
    headers: {},
    url: "",
    ...answer,
  }));
  const send = createNativeFetch({
    origin: ORIGIN,
    http: { request },
    token: () => token,
    isPublicRoute,
  });
  const sent = () => request.mock.calls[0]![0];
  return { send, request, sent };
}
describe("LIV-01 A1b native fetch in the driver app", () => {
  it.each([
    ["POST", "/v1/driver/sessions"],
    ["POST", "/v1/driver/registrations"],
    ["POST", "/v1/driver/registrations/code"],
    ["GET", `/v1/driver/devices/${DEVICE}`],
  ])("LIV-01 A1b never sends the token to the public route %s %s", async (method, path) => {
    const s = setup();
    await s.send(new Request(`${ORIGIN}${path}`, { method }));
    expect(JSON.stringify(s.sent())).not.toContain("tok-1");
  });

  it("LIV-01 A1b no configured origin: everything is rejected, a NetworkError for the client", async () => {
    const request = vi.fn();
    const send = createNativeFetch({ origin: null, http: { request }, token: () => "tok-1" });
    const client = createApiClient({ baseUrl: ORIGIN, fetch: send, locale: () => "fr" });
    await expect(client.GET("/v1/driver/session")).rejects.toBeInstanceOf(NetworkError);
    expect(request).not.toHaveBeenCalled();
  });

  it("LIV-01 A1b the photo upload of the missions adapter goes through it", async () => {
    const s = setup({
      status: 201,
      data: { photo_id: "p1" },
      headers: { "Content-Type": "application/json" },
    });
    const port = createApiMissions(
      { currentSession: () => null },
      { get: vi.fn() },
      { baseUrl: ORIGIN, fetch: s.send, locale: () => "fr" },
    );
    const file = new Blob([new Uint8Array([255, 216, 0, 1])], { type: "image/jpeg" });
    expect(await port.uploadPhoto("m1", file, "k1")).toEqual({ ok: true, photoId: "p1" });
    expect(s.sent().headers!["Idempotency-Key"]).toBe("k1");
    const body = Buffer.from(s.sent().data as string, "base64");
    expect(body.includes(Buffer.from([255, 216, 0, 1]))).toBe(true);
  });

  it("LIV-01 A1b a rejection of the plugin is a lost answer", async () => {
    const send = createNativeFetch({
      origin: ORIGIN,
      http: {
        request: async () => {
          throw new Error("SocketTimeoutException");
        },
      },
      token: () => null,
    });
    const client = createApiClient({ baseUrl: ORIGIN, fetch: send, locale: () => "fr" });
    await expect(client.GET("/v1/driver/session")).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("#575 R502 a photo upload on the native fetch", () => {
  const photo = new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" });
  const created: HttpResponse = {
    status: 201,
    data: { photo_id: "p1" },
    headers: { "Content-Type": "application/json" },
    url: "",
  };
  /** The missions adapter over a plugin that answers after `ms`, or never. */
  function upload(ms: number | null) {
    const request = vi.fn(
      (_options: HttpOptions) =>
        new Promise<HttpResponse>((resolve) => {
          if (ms !== null) setTimeout(() => resolve(created), ms);
        }),
    );
    const port = createApiMissions(
      { currentSession: () => null },
      { get: async () => ({ onDuty: true, since: null }) },
      {
        fetch: createNativeFetch({ origin: ORIGIN, http: { request }, token: () => "tok-1" }),
        baseUrl: ORIGIN,
        locale: () => "fr",
        onServerTime: () => {},
        serverNow: () => "2026-12-15T10:00:00.000Z",
      },
    );
    const got: { out: unknown } = { out: null };
    void port.uploadPhoto("m1", photo, "k1").then((out) => (got.out = out));
    return { got, sent: () => vi.waitFor(() => expect(request).toHaveBeenCalled()) };
  }

  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it("#575 answered after 70 s: stored", async () => {
    const s = upload(70_000);
    await s.sent();
    await vi.advanceTimersByTimeAsync(70_000);
    await vi.waitFor(() => expect(s.got.out).toEqual({ ok: true, photoId: "p1" }));
  });

  it("#575 never answered: a lost answer at 90 s, not before", async () => {
    const s = upload(null);
    await s.sent();
    await vi.advanceTimersByTimeAsync(89_000);
    expect(s.got.out).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() =>
      expect(s.got.out).toEqual({ ok: false, reason: "unavailable", offline: true }),
    );
  });
});
