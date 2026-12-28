import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Logger } from "@nestjs/common";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MailHeldError, NotSentError, ProviderRefusal } from "../mail/not-sent.ts";
import { TextbeeSmsSender } from "./textbee.ts";

// R904: the textbee sender against a local HTTP server that plays the provider. Fake key and phone.

const KEY = "tb-fake-key-0123456789";
const PHONE = "+21620000000";
const TEXT = "Code : 123456";
type Seen = { url: string; headers: IncomingHttpHeaders; body: unknown };

let answer: (res: ServerResponse) => void;
let seen: Seen[];
let base: string;
const server = createServer((req, res) => {
  let text = "";
  req.on("data", (chunk) => (text += chunk));
  req.on("end", () => {
    seen.push({ url: req.url!, headers: req.headers, body: JSON.parse(text) });
    answer(res);
  });
});
const reply =
  (status: number, body: unknown = {}) =>
  (res: ServerResponse) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});
const log: string[] = [];
beforeEach(() => {
  seen = [];
  log.length = 0;
  clock = Date.parse("2027-01-05T10:00:00Z");
  answer = reply(200, { data: { success: true } });
  vi.spyOn(Logger.prototype, "warn").mockImplementation((line) => void log.push(String(line)));
});
afterEach(() => vi.restoreAllMocks());

const asked: string[] = [];
const local: typeof fetch = (url, init) => {
  asked.push(String(url));
  return fetch(`${base}${new URL(String(url)).pathname}`, init);
};
let clock = 0;
const sender = (transport = local, timeoutMs = 2000) =>
  new TextbeeSmsSender(KEY, transport, timeoutMs, () => new Date(clock));
const send = (s = sender(), ref = "row-1") => s.send(PHONE, TEXT, ref);
const failure = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: Error) => e,
  );
const keys = () => seen.map((s) => s.headers["idempotency-key"]);

describe("R904: the textbee request", () => {
  it("R904: posts the phone and the text to textbee, with the key and the ref in the headers", async () => {
    await send();
    expect(asked.at(-1)).toBe("https://api.textbee.dev/api/v1/gateway/send-sms");
    expect(seen[0]!.url).toBe("/api/v1/gateway/send-sms");
    expect(seen[0]!.headers).toMatchObject({
      "x-api-key": KEY,
      "content-type": "application/json",
      "user-agent": "GOFAST-API/1",
      "idempotency-key": "row-1",
    });
    expect(seen[0]!.body).toEqual({ recipients: [PHONE], message: TEXT });
  });

  it("R904: asks fetch to follow no redirect and to give up", async () => {
    let init: RequestInit | undefined;
    await send(
      sender((_url, i) => {
        init = i;
        return Promise.resolve(new Response("{}", { status: 200 }));
      }),
    );
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("R904: what a textbee answer means", () => {
  it.each([
    [200, { data: { success: true } }],
    [200, { data: {} }],
    [201, { data: { success: true } }],
    [202, {}],
  ])("R904: %s %j is sent", async (status, body) => {
    answer = reply(status, body);
    await expect(send()).resolves.toBeUndefined();
    expect(log).toEqual([]);
  });

  it("R904: 422 (the key was used with another text) is taken already: resolves", async () => {
    answer = reply(422, { error: "x" });
    await expect(send()).resolves.toBeUndefined();
    expect(log).toEqual(['{"event":"sms_provider_error","status":422}']);
  });

  it.each([
    [400, { message: "No enabled device found" }, "refused"],
    [400, { error: "Please verify your email" }, "refused"],
    [401, {}, "refused"],
    [403, {}, "refused"],
    [404, "<html></html>", "refused"],
    [429, {}, "quota"],
    [503, { error: "unavailable" }, "busy"],
    [503, { message: "unavailable" }, "busy"],
  ])("R904: %s %j: the provider takes nothing (%s)", async (status, body, reason) => {
    answer = reply(status, body);
    const error = await failure(send());
    expect(error).toBeInstanceOf(ProviderRefusal);
    expect(error).toMatchObject({ reason });
  });

  it.each([
    [400, { message: "Invalid recipient" }],
    [400, { error: "a recipient is not reachable by this device" }],
    [400, { message: "message is too long" }],
    [400, "not json"],
    [413, {}],
  ])("R904: %s %j: this message is refused", async (status, body) => {
    answer = reply(status, body);
    const error = await failure(send());
    expect(error).toBeInstanceOf(NotSentError);
    expect(error).not.toBeInstanceOf(MailHeldError);
  });

  it.each([
    [200, { data: { success: false } }],
    [200, "not json"],
    [200, "null"],
    [201, { data: { success: false } }],
    [201, "not json"],
    [200, "[]"],
    [409, {}],
    [500, { error: "x" }],
    [502, "<html></html>"],
    [503, "<html></html>"],
    [503, {}],
  ])("R904: %s %j: it may have left", async (status, body) => {
    answer = reply(status, body);
    const error = await failure(send());
    expect(error!.message).toBe("sms outcome unknown");
    expect(error).not.toBeInstanceOf(NotSentError);
  });

  it("R904: a timeout and a reset may have left", async () => {
    answer = () => undefined;
    expect(await failure(send(sender(local, 100)))).not.toBeInstanceOf(NotSentError);
    answer = (res) => res.socket!.destroy();
    expect(await failure(send())).not.toBeInstanceOf(NotSentError);
    server.closeAllConnections();
  });

  it("R904: an address that answers nothing: the request never left (busy)", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise((resolve) => closed.close(resolve));
    const error = await failure(
      send(sender((_url, init) => fetch(`http://127.0.0.1:${port}/`, init))),
    );
    expect(error).toMatchObject({ reason: "busy" });
    expect(log).toEqual(['{"event":"sms_provider_error","code":"ECONNREFUSED"}']);
  });
});

describe("R904: textbee, the pause and the key", () => {
  it.each([
    ["quota", 429, 5 * 60_000],
    ["refused", 401, 30_000],
    ["busy", 503, 30_000],
  ])(
    "R904: after %s (%s) no call for %s ms: held, the same refusal at once",
    async (reason, status, ms) => {
      const s = sender();
      expect(s.held()).toBe(false);
      answer = reply(status, { error: "x" });
      await failure(send(s));
      answer = reply(200);
      clock += ms - 1;
      expect(s.held()).toBe(true);
      expect(await failure(send(s, "row-2"))).toMatchObject({ reason });
      expect(seen).toHaveLength(1);
      expect(log).toHaveLength(1);
      clock += 1;
      expect(s.held()).toBe(false);
      await expect(send(s, "row-2")).resolves.toBeUndefined();
      expect(seen).toHaveLength(2);
    },
  );

  it("R904: a refused message or an unknown outcome opens no pause", async () => {
    const s = sender();
    for (const status of [400, 500]) {
      answer = reply(status);
      await failure(send(s));
      expect(s.held()).toBe(false);
    }
    expect(seen).toHaveLength(2);
  });

  it("R904: a retry has the same key, in the same process and after a restart", async () => {
    const s = sender();
    answer = reply(500);
    await failure(send(s));
    await failure(send(s));
    await failure(send(sender()));
    await failure(send(s, "row-2"));
    expect(keys()).toEqual(["row-1", "row-1", "row-1", "row-2"]);
  });
});

describe("R904: the textbee log", () => {
  it("R904: one line with the status; never the phone, the text, the key or textbee's words", async () => {
    const words = `${PHONE} ${TEXT} ${KEY} secret-words`;
    const errors: Error[] = [];
    for (const status of [400, 401, 500]) {
      answer = reply(status, { error: words, message: words });
      errors.push((await failure(send()))!);
    }
    const down: typeof fetch = () =>
      Promise.reject(new TypeError(words, { cause: { code: words } }));
    errors.push((await failure(send(sender(down))))!);
    expect(log).toEqual([
      '{"event":"sms_provider_error","status":400}',
      '{"event":"sms_provider_error","status":401}',
      '{"event":"sms_provider_error","status":500}',
      '{"event":"sms_provider_error"}',
    ]);
    expect(errors.map((e) => `${e.message} ${e.stack}`).join()).not.toMatch(
      /20000000|123456|tb-fake|secret-words/,
    );
  });
});
