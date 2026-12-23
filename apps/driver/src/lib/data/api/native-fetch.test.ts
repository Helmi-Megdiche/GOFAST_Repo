// @vitest-environment node
// Node's Request and FormData serialise multipart as a browser does.
import type { HttpOptions, HttpResponse } from "@capacitor/core";
import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "./client";
import { NetworkError } from "./errors";
import { createApiMissions } from "./missions";
import { createNativeFetch } from "./native-fetch";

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
  const send = createNativeFetch({ origin: ORIGIN, http: { request }, token: () => token });
  const sent = () => request.mock.calls[0]![0];
  return { send, request, sent };
}
const post = (path: string, body?: unknown) =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });

describe("LIV-01 A1b native fetch", () => {
  it("LIV-01 A1b sends the bearer token, the headers, the raw JSON string, no redirect and timeouts", async () => {
    const s = setup();
    const request = post("/v1/positions", { a: 1 });
    request.headers.set("Accept-Language", "ar");
    await s.send(request);
    expect(s.sent()).toEqual({
      url: `${ORIGIN}/v1/positions`,
      method: "POST",
      headers: {
        Authorization: "Bearer tok-1",
        "Content-Type": "application/json",
        "Accept-Language": "ar",
      },
      data: '{"a":1}',
      disableRedirects: true,
      connectTimeout: 10_000,
      readTimeout: 60_000,
    });
  });

  it("LIV-01 A1b no body: no data; no token: no Authorization", async () => {
    const s = setup({}, null);
    await s.send(new Request(`${ORIGIN}/v1/driver/session`));
    expect(s.sent()).not.toHaveProperty("data");
    expect(s.sent()).not.toHaveProperty("dataType");
    expect(s.sent().headers).not.toHaveProperty("Authorization");
  });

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

  it.each([
    "https://other.test/v1/driver/session",
    "http://api.test/v1/driver/session",
    "https://api.test:8443/v1/driver/session",
    "https://api.test.evil.test/v1/driver/session",
  ])("LIV-01 A1b rejects another origin (%s) and sends nothing", async (url) => {
    const s = setup();
    await expect(s.send(new Request(url))).rejects.toThrow();
    expect(s.request).not.toHaveBeenCalled();
  });

  it("LIV-01 A1b no configured origin: everything is rejected, a NetworkError for the client", async () => {
    const request = vi.fn();
    const send = createNativeFetch({ origin: null, http: { request }, token: () => "tok-1" });
    const client = createApiClient({ baseUrl: ORIGIN, fetch: send, locale: () => "fr" });
    await expect(client.GET("/v1/driver/session")).rejects.toBeInstanceOf(NetworkError);
    expect(request).not.toHaveBeenCalled();
  });

  it("LIV-01 A1b keeps an Authorization the caller set (the end of an older session)", async () => {
    const s = setup();
    const request = new Request(`${ORIGIN}/v1/sessions`, {
      method: "DELETE",
      headers: { authorization: "Bearer old" },
    });
    await s.send(request);
    expect(s.sent().headers).toEqual({ Authorization: "Bearer old" });
  });

  it("LIV-01 A1b multipart: the exact bytes in base64 and the Content-Type with its boundary", async () => {
    const bytes = new Uint8Array(3 * 1024 * 1024 + 7).map((_, i) => (i * 31) % 256);
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "image/jpeg" }), "photo.jpg");
    const request = new Request(`${ORIGIN}/v1/missions/m/photos`, { method: "POST", body: form });
    const expected = Buffer.from(await request.clone().arrayBuffer());
    const s = setup();
    await s.send(request);
    const sent = s.sent();
    expect(sent.dataType).toBe("file");
    expect(sent.headers!["Content-Type"]).toBe(request.headers.get("content-type"));
    expect(sent.headers!["Content-Type"]).toMatch(/^multipart\/form-data; boundary=.+/);
    expect(sent.data).not.toMatch(/\s/);
    expect(Buffer.from(sent.data as string, "base64").equals(expected)).toBe(true);
    expect(expected.includes(Buffer.from(bytes))).toBe(true);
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

  it.each<[string, unknown, string]>([
    ["a parsed object", { a: 1 }, '{"a":1}'],
    ["a parsed array", [1], "[1]"],
    ["null", null, "null"],
    ["a string", "<html>", "<html>"],
  ])("LIV-01 A1b answers with %s", async (_name, data, text) => {
    const s = setup({ data, headers: { Date: "Wed, 16 Dec 2026 10:00:00 GMT", "bad name": "x" } });
    const response = await s.send(new Request(`${ORIGIN}/v1/driver/session`));
    expect(await response.text()).toBe(text);
    expect(response.headers.get("date")).toBe("Wed, 16 Dec 2026 10:00:00 GMT");
  });

  it.each([204, 205, 304])("LIV-01 A1b %i has no body", async (status) => {
    const response = await setup({ status, data: "" }).send(new Request(`${ORIGIN}/v1/sessions`));
    expect(response.status).toBe(status);
    expect(response.body).toBeNull();
  });

  it("LIV-01 A1b a 401 is a normal answer", async () => {
    const response = await setup({ status: 401 }).send(new Request(`${ORIGIN}/v1/driver/session`));
    expect(response.status).toBe(401);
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
