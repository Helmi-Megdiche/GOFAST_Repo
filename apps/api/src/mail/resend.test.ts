import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Logger } from "@nestjs/common";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MailHeldError, NotSentError, ProviderRefusal } from "./not-sent.ts";
import { ResendEmailSender } from "./resend.ts";
import type { Email } from "./sender.ts";

// CLX4 (R904): the Resend sender against a local HTTP server that plays the provider. Fake key and addresses.

const KEY = "re_fake_key_0123456789";
type Seen = { url: string; headers: IncomingHttpHeaders; body: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any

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
  answer = reply(200, { id: "fake-id" });
  vi.spyOn(Logger.prototype, "warn").mockImplementation((line) => void log.push(String(line)));
});
afterEach(() => vi.restoreAllMocks());

const asked: string[] = [];
const local: typeof fetch = (url, init) => {
  asked.push(String(url));
  return fetch(`${base}${new URL(String(url)).pathname}`, init);
};
let clock = Date.parse("2027-01-05T10:00:00Z");
const sender = (
  transport = local,
  timeoutMs = 2000,
  from = { email: "envoi@example.tn", name: "Apex Express Delivery" },
) => new ResendEmailSender({ apiKey: KEY, from }, transport, timeoutMs, () => new Date(clock));
const email: Email = {
  to: "client@example.tn",
  subject: "Votre code",
  text: "Code : 123456\n\nhttps://app.example.tn/fr#secret-token",
  lang: "fr",
  kind: "code",
  ref: "row-1",
};
const failure = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: Error) => e,
  );
const keys = () => seen.map((s) => s.headers["idempotency-key"] as string);

describe("R904 CLX4: the request", () => {
  it("posts both parts to Resend's address, with the key as a bearer token, a user agent and the row's id as key", async () => {
    await sender().send(email);
    expect(asked.at(-1)).toBe("https://api.resend.com/emails");
    expect(seen[0]!.url).toBe("/emails");
    expect(seen[0]!.headers).toMatchObject({
      authorization: `Bearer ${KEY}`,
      "content-type": "application/json",
      "user-agent": "GOFAST-API/1",
      "idempotency-key": "row-1",
    });
    expect(seen[0]!.body).toEqual({
      from: '"Apex Express Delivery" <envoi@example.tn>',
      to: ["client@example.tn"],
      subject: "Votre code",
      text: email.text,
      html: expect.stringContaining("<p>Code : 123456</p>"),
    });
    expect(seen[0]!.body.html).not.toContain("<a");
  });

  it("the from name is a quoted string: a quote and a backslash are escaped", async () => {
    const from = { email: "envoi@example.tn", name: 'Apex "Express" \\ <x@example.tn>, TN' };
    await sender(local, 2000, from).send(email);
    expect(seen[0]!.body.from).toBe(
      '"Apex \\"Express\\" \\\\ <x@example.tn>, TN" <envoi@example.tn>',
    );
  });

  it("BO-18: a campaign carries the one-click headers; a notice carries none", async () => {
    const unsubscribeUrl = "https://app.example.tn/v1/offer-opt-outs/fake-token";
    await sender().send({ ...email, kind: "campaign", unsubscribeUrl });
    await sender().send({ ...email, kind: "notice" });
    expect(seen[0]!.body.headers).toEqual({
      "List-Unsubscribe": `<${unsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    expect(seen[1]!.body).not.toHaveProperty("headers");
  });

  it("asks fetch to follow no redirect and to give up", async () => {
    let init: RequestInit | undefined;
    await sender((_url, i) => {
      init = i;
      return Promise.resolve(new Response("{}", { status: 200 }));
    }).send(email);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("R904 CLX4: what an answer means", () => {
  it.each([200, 201, 202])("%s is sent", async (status) => {
    answer = reply(status);
    await expect(sender().send(email)).resolves.toBeUndefined();
  });

  it("409 invalid_idempotent_request: taken before with another text, so sent, with one log line", async () => {
    answer = reply(409, { name: "invalid_idempotent_request" });
    await expect(sender().send(email)).resolves.toBeUndefined();
    expect(log).toEqual([
      '{"event":"email_provider_error","status":409,"code":"invalid_idempotent_request"}',
    ]);
  });

  it.each([
    [429, "daily_quota_exceeded", "quota"],
    [429, "Monthly_Quota_Exceeded", "quota"],
    [429, "rate_limit_exceeded", "busy"],
    [429, undefined, "busy"],
    [401, "missing_api_key", "refused"],
    [401, undefined, "refused"],
    [403, "invalid_api_key", "refused"],
    [403, "validation_error", "refused"],
    [403, undefined, "refused"],
    [503, "service_unavailable", "busy"],
  ])("%s %s: the provider takes nothing (%s)", async (status, name, reason) => {
    answer = reply(status, { statusCode: status, name, message: "x" });
    const error = await failure(sender().send(email));
    expect(error).toBeInstanceOf(ProviderRefusal);
    expect(error).toBeInstanceOf(MailHeldError);
    expect(error).toMatchObject({ reason, name: "ProviderRefusal" });
  });

  it.each([
    [400, "validation_error", "envoi@example.tn"],
    [404, undefined, "envoi@example.tn"],
    [422, "invalid_parameter", "envoi@example.tn"],
    [403, "validation_error", "onboarding@resend.dev"],
    [403, "Validation_Error", "onboarding@Resend.DEV"],
  ])("%s %s from %s: this message is refused", async (status, name, address) => {
    answer = reply(status, { name });
    const from = { email: address, name: "Apex Express Delivery" };
    const error = await failure(sender(local, 2000, from).send(email));
    expect(error).toBeInstanceOf(NotSentError);
    expect(error).not.toBeInstanceOf(MailHeldError);
  });

  it("a 400 about the key stops every e-mail, one about a field only this message; the text is never logged", async () => {
    answer = reply(400, { name: "validation_error", message: "API key is invalid" });
    expect(await failure(sender().send(email))).toMatchObject({ reason: "refused" });
    answer = reply(400, { name: "validation_error", message: "Invalid `to` field" });
    const error = await failure(sender().send(email));
    expect(error).toBeInstanceOf(NotSentError);
    expect(error).not.toBeInstanceOf(MailHeldError);
    expect(log.join()).not.toMatch(/invalid/i);
  });

  it("another 403 from resend.dev still stops every e-mail", async () => {
    answer = reply(403, { name: "restricted_api_key" });
    const from = { email: "onboarding@resend.dev", name: "Apex Express Delivery" };
    const error = await failure(sender(local, 2000, from).send(email));
    expect(error).toMatchObject({ reason: "refused" });
  });

  it.each([
    [409, "concurrent_idempotent_requests"],
    [409, "resource_locked"],
    [500, "application_error"],
    [502, undefined],
    [503, undefined],
    [504, undefined],
  ])("%s %s: it may have left", async (status, name) => {
    answer = reply(status, name ? { name } : "<html>gateway</html>");
    const error = await failure(sender().send(email));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NotSentError);
  });

  it("a timeout and a reset may have left", async () => {
    answer = () => undefined;
    expect(await failure(sender(local, 100).send(email))).not.toBeInstanceOf(NotSentError);
    answer = (res) => res.socket!.destroy();
    expect(await failure(sender().send(email))).not.toBeInstanceOf(NotSentError);
  });

  it.each([
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "UND_ERR_CONNECT_TIMEOUT",
  ])("%s: busy", async (code) => {
    const down: typeof fetch = () =>
      Promise.reject(new TypeError("fetch failed", { cause: { code } }));
    expect(await failure(sender(down).send(email))).toMatchObject({ reason: "busy" });
  });
});

describe("R904 CLX4: never twice (idempotency)", () => {
  it("a new sender, as after a crash, uses the same first key for the same row", async () => {
    await sender().send(email);
    await sender().send(email);
    await sender().send({ ...email, ref: "row-2" });
    expect(keys()).toEqual(["row-1", "row-1", "row-2"]);
  });

  it("a definite refusal with no unknown outcome changes the key; busy does not; a success forgets", async () => {
    const s = sender();
    for (const [status, name] of [
      [429, "rate_limit_exceeded"],
      [429, "daily_quota_exceeded"],
      [401, "missing_api_key"],
      [422, "invalid_parameter"],
    ] as const) {
      answer = reply(status, { name });
      await failure(s.send(email));
    }
    answer = reply(200);
    await s.send(email);
    await s.send(email);
    expect(keys()).toEqual(["row-1", "row-1", "row-1/1", "row-1/2", "row-1/3", "row-1"]);
  });

  it("after an unknown outcome the key stays, whatever refusal follows", async () => {
    const s = sender();
    answer = reply(429, { name: "daily_quota_exceeded" });
    await failure(s.send(email));
    answer = reply(500);
    await failure(s.send(email));
    for (const [status, name] of [
      [429, "daily_quota_exceeded"],
      [401, "missing_api_key"],
      [422, "invalid_parameter"],
    ] as const) {
      answer = reply(status, { name });
      await failure(s.send(email));
    }
    answer = reply(200);
    await s.send(email);
    expect(keys()).toEqual(["row-1", "row-1/1", "row-1/1", "row-1/1", "row-1/1", "row-1/1"]);
  });

  it("what is remembered of a row is forgotten after 24 hours", async () => {
    const s = sender();
    answer = reply(401);
    await failure(s.send(email));
    clock += 24 * 60 * 60_000 - 1;
    answer = reply(500);
    await failure(s.send(email));
    clock += 24 * 60 * 60_000;
    await failure(s.send(email));
    expect(keys()).toEqual(["row-1", "row-1/1", "row-1"]);
  });
});

describe("R904 CLX4: the log", () => {
  it("one line with the status and a plain code; never the message, the address, the text or the key", async () => {
    answer = reply(422, { name: "invalid_parameter", message: `client@example.tn ${KEY}` });
    await failure(sender().send(email));
    expect(log).toEqual([
      '{"event":"email_provider_error","status":422,"code":"invalid_parameter"}',
    ]);
    log.length = 0;
    answer = reply(422, { name: "client@example.tn" });
    await failure(sender().send(email));
    expect(log).toEqual(['{"event":"email_provider_error","status":422}']);
    answer = reply(500, "not json");
    const error = await failure(sender().send(email));
    expect(`${log.join()} ${error!.message} ${error!.stack}`).not.toMatch(
      /client@|123456|secret-token|re_fake/,
    );
  });
});
