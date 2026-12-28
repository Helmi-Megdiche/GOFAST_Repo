// @vitest-environment node
// Node's Request and FormData serialise multipart as a browser does.
import type { HttpOptions, HttpResponse } from "@capacitor/core";
import { describe, expect, it, vi } from "vitest";
import { createNativeFetch } from "./native-fetch";

const ORIGIN = "https://api.test";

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
    isPublicRoute: (method, path) => method === "POST" && path === "/v1/open",
  });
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
      readTimeout: 90_000,
    });
  });

  it("LIV-01 A1b no body: no data; no token: no Authorization", async () => {
    const s = setup({}, null);
    await s.send(new Request(`${ORIGIN}/v1/me`));
    expect(s.sent()).not.toHaveProperty("data");
    expect(s.sent()).not.toHaveProperty("dataType");
    expect(s.sent().headers).not.toHaveProperty("Authorization");
  });

  it("APP-01 never sends the token to a route the app calls public", async () => {
    const s = setup();
    await s.send(post("/v1/open", { a: 1 }));
    expect(JSON.stringify(s.sent())).not.toContain("tok-1");
  });

  it.each([
    "https://other.test/v1/me",
    "http://api.test/v1/me",
    "https://api.test:8443/v1/me",
    "https://api.test.evil.test/v1/me",
  ])("LIV-01 A1b rejects another origin (%s) and sends nothing", async (url) => {
    const s = setup();
    await expect(s.send(new Request(url))).rejects.toThrow();
    expect(s.request).not.toHaveBeenCalled();
  });

  it("LIV-01 A1b no configured origin: everything is rejected and nothing is sent", async () => {
    const request = vi.fn();
    const send = createNativeFetch({ origin: null, http: { request }, token: () => "tok-1" });
    await expect(send(new Request(`${ORIGIN}/v1/me`))).rejects.toThrow();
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

  it.each<[string, unknown, string]>([
    ["a parsed object", { a: 1 }, '{"a":1}'],
    ["a parsed array", [1], "[1]"],
    ["null", null, "null"],
    ["a string", "<html>", "<html>"],
  ])("LIV-01 A1b answers with %s", async (_name, data, text) => {
    const s = setup({ data, headers: { Date: "Wed, 16 Dec 2026 10:00:00 GMT", "bad name": "x" } });
    const response = await s.send(new Request(`${ORIGIN}/v1/me`));
    expect(await response.text()).toBe(text);
    expect(response.headers.get("date")).toBe("Wed, 16 Dec 2026 10:00:00 GMT");
  });

  it.each([204, 205, 304])("LIV-01 A1b %i has no body", async (status) => {
    const response = await setup({ status, data: "" }).send(new Request(`${ORIGIN}/v1/sessions`));
    expect(response.status).toBe(status);
    expect(response.body).toBeNull();
  });

  it("LIV-01 A1b a 401 is a normal answer", async () => {
    const response = await setup({ status: 401 }).send(new Request(`${ORIGIN}/v1/me`));
    expect(response.status).toBe(401);
  });
});

describe("APP-01 native fetch: the staging pass", () => {
  const PASS = "a".repeat(64);
  const HEADER = "X-Gofast-Staging-Pass";
  function setup(stagingPass?: string | null) {
    const request = vi.fn(async (_options: HttpOptions): Promise<HttpResponse> => ({
      status: 200,
      data: "",
      headers: {},
      url: "",
    }));
    const send = createNativeFetch({
      origin: ORIGIN,
      http: { request },
      token: () => "tok-1",
      isPublicRoute: (_method, path) => path === "/v1/open",
      stagingPass,
    });
    const sent = () => request.mock.calls[0]![0];
    return { send, request, sent };
  }

  it.each(["/v1/open", "/v1/me"])("APP-01 sends the pass to %s, public or not", async (path) => {
    const s = setup(PASS);
    await s.send(post(path));
    expect(s.sent().headers![HEADER]).toBe(PASS);
    expect(s.sent().disableRedirects).toBe(true);
  });

  it("APP-01 replaces a pass the caller set", async () => {
    const s = setup(PASS);
    const request = post("/v1/me");
    request.headers.set(HEADER, "other");
    await s.send(request);
    expect(s.sent().headers![HEADER]).toBe(PASS);
    expect(JSON.stringify(s.sent())).not.toContain("other");
  });

  it.each([undefined, null, ""])("APP-01 with %j as pass, sends no such header", async (value) => {
    const s = setup(value);
    await s.send(post("/v1/me"));
    expect(s.sent().headers).toEqual({ Authorization: "Bearer tok-1" });
  });

  it("APP-01 the pass never leaves the configured origin", async () => {
    const s = setup(PASS);
    await expect(s.send(new Request("https://other.test/v1/me"))).rejects.toThrow();
    expect(s.request).not.toHaveBeenCalled();
  });
});

describe("APP-04 native fetch: files", () => {
  const BYTES = [0x25, 0x50, 0x00, 0xff, 0x0d, 0x0a, 0x80];
  // Android's Base64.DEFAULT breaks the lines.
  const base64 = `${btoa(String.fromCharCode(...BYTES)).replace(/(.{4})/g, "$1\n")}`;
  const file = () =>
    new Request(`${ORIGIN}/v1/proofs/p1/image`, {
      headers: { accept: "application/octet-stream" },
    });
  const bytesOf = async (response: Response) => [...new Uint8Array(await response.arrayBuffer())];

  it("APP-04 asks for base64 and gives the exact bytes and the content type", async () => {
    const s = setup({ data: base64, headers: { "Content-Type": "image/jpeg" } });
    const response = await s.send(file());
    expect(s.sent().responseType).toBe("arraybuffer");
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(await bytesOf(response)).toEqual(BYTES);
  });

  it("APP-04 leaves an error answer in JSON as it is", async () => {
    const s = setup({
      status: 404,
      data: { error: { code: "NOT_FOUND" } },
      headers: { "Content-Type": "application/json" },
    });
    const response = await s.send(file());
    expect(await response.json()).toEqual({ error: { code: "NOT_FOUND" } });
  });

  it("APP-04 leaves a 404 with text as text", async () => {
    // "test" is valid base64: decoding it would change it.
    const s = setup({ status: 404, data: "test", headers: { "Content-Type": "text/plain" } });
    expect(await (await s.send(file())).text()).toBe("test");
  });

  it("APP-04 does not decode or ask for base64 for another request", async () => {
    const s = setup({ data: "test", headers: { "Content-Type": "text/plain" } });
    const response = await s.send(new Request(`${ORIGIN}/v1/x`));
    expect(s.sent().responseType).toBeUndefined();
    expect(await response.text()).toBe("test");
  });
});

describe("#572 native fetch: the caller gives up while the request is out", () => {
  /** A plugin that answers only when told, and a request its caller can abort. */
  function out() {
    let answer!: (response: HttpResponse) => void;
    let fail!: (error: Error) => void;
    const request = vi.fn(
      (_options: HttpOptions) =>
        new Promise<HttpResponse>((resolve, reject) => {
          answer = resolve;
          fail = reject;
        }),
    );
    const send = createNativeFetch({ origin: ORIGIN, http: { request }, token: () => null });
    const caller = new AbortController();
    const input = new Request(`${ORIGIN}/v1/me`, { signal: caller.signal });
    const added = vi.spyOn(input.signal, "addEventListener");
    const removed = vi.spyOn(input.signal, "removeEventListener");
    let failure: unknown = null;
    let response: Response | null = null;
    const sent = send(input).then(
      (r) => void (response = r),
      (e: unknown) => void (failure = e),
    );
    return {
      sent,
      caller,
      added,
      removed,
      failure: () => failure,
      response: () => response,
      answer: (r: HttpResponse) => answer(r),
      fail: (e: Error) => fail(e),
      waiting: () => vi.waitFor(() => expect(request).toHaveBeenCalled()),
    };
  }
  const ok: HttpResponse = { status: 200, data: "ok", headers: {}, url: "" };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  it.each(["answer", "rejection"])(
    "#572 rejects at once on abort; the plugin's late %s changes nothing",
    async (late) => {
      const s = out();
      await s.waiting();
      s.caller.abort();
      await tick();
      expect(s.failure()).toEqual(new TypeError("aborted"));
      if (late === "answer") s.answer(ok);
      else s.fail(new Error("SocketTimeoutException"));
      await tick();
      expect(s.response()).toBeNull();
      expect(s.failure()).toEqual(new TypeError("aborted"));
    },
  );

  it("#572 a normal answer is unchanged and leaves no listener", async () => {
    const s = out();
    await s.waiting();
    s.answer(ok);
    await s.sent;
    expect(await s.response()!.text()).toBe("ok");
    expect(s.added).toHaveBeenCalledTimes(1);
    expect(s.removed).toHaveBeenCalledWith("abort", s.added.mock.calls[0]![1]);
  });
});
