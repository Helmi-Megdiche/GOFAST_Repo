import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Logger } from "@nestjs/common";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BrevoEmailSender } from "./brevo.ts";
import { MailHeldError, NotSentError, ProviderRefusal } from "./not-sent.ts";
import type { Email } from "./sender.ts";

// CLX4 (R904): the Brevo sender against a local HTTP server that plays the provider. Fake key and addresses.

const KEY = "xkeysib-fake-key-0123456789";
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
  answer = reply(201, { messageId: "<fake@example.tn>" });
  vi.spyOn(Logger.prototype, "warn").mockImplementation((line) => void log.push(String(line)));
});
afterEach(() => vi.restoreAllMocks());

const asked: string[] = [];
const local: typeof fetch = (url, init) => {
  asked.push(String(url));
  return fetch(`${base}${new URL(String(url)).pathname}`, init);
};
let clock = Date.parse("2027-01-05T10:00:00Z");
const sender = (transport = local, timeoutMs = 2000) =>
  new BrevoEmailSender(
    { apiKey: KEY, from: { email: "envoi@example.tn", name: "Apex Express Delivery" } },
    transport,
    timeoutMs,
    () => new Date(clock),
  );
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
const keys = () => seen.map((s) => s.body.headers.idempotencyKey as string);

describe("R904 CLX4: the request", () => {
  it("posts both parts to Brevo's address, with the key in the api-key header and a fresh uuid per send", async () => {
    const s = sender();
    await s.send(email);
    await s.send(email);
    expect(asked.at(-1)).toBe("https://api.brevo.com/v3/smtp/email");
    expect(seen[0]!.url).toBe("/v3/smtp/email");
    expect(seen[0]!.headers["api-key"]).toBe(KEY);
    expect(seen[0]!.headers["content-type"]).toBe("application/json");
    expect(seen[0]!.body).toMatchObject({
      sender: { email: "envoi@example.tn", name: "Apex Express Delivery" },
      to: [{ email: "client@example.tn" }],
      subject: "Votre code",
      textContent: email.text,
    });
    expect(keys()[0]).toMatch(/^[0-9a-f-]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(keys()[1]).not.toBe(keys()[0]);
  });

  it("BO-18: a campaign carries the one-click headers with its key; a notice carries neither", async () => {
    const s = sender();
    const unsubscribeUrl = "https://app.example.tn/v1/offer-opt-outs/fake-token";
    await s.send({ ...email, kind: "campaign", unsubscribeUrl });
    await s.send({ ...email, kind: "notice" });
    expect(seen[0]!.body.headers).toEqual({
      idempotencyKey: keys()[0],
      "List-Unsubscribe": `<${unsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    expect(Object.keys(seen[1]!.body.headers)).toEqual(["idempotencyKey"]);
  });

  it("asks fetch to follow no redirect and to give up", async () => {
    let init: RequestInit | undefined;
    await sender((_url, i) => {
      init = i;
      return Promise.resolve(new Response("{}", { status: 201 }));
    }).send(email);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
  });

  it("escapes the HTML part, keeps the paragraphs, makes no anchor and sets rtl for Arabic", async () => {
    await sender().send({ ...email, text: `<a href="x">&'\nb\n\nhttps://example.tn/x#t` });
    expect(seen[0]!.body.htmlContent).toContain(
      `<p>&lt;a href=&quot;x&quot;&gt;&amp;&#39;<br>b</p><p>https://example.tn/x#t</p>`,
    );
    expect(seen[0]!.body.htmlContent).not.toContain("<a");
    expect(seen[0]!.body.htmlContent).toContain('<html lang="fr" dir="ltr">');
    await sender().send({ ...email, lang: "ar" });
    expect(seen[1]!.body.htmlContent).toContain('<html lang="ar" dir="rtl">');
    expect(seen[1]!.body.htmlContent).not.toMatch(/#[0-9a-f]{6}/i);
  });
});

describe("R904 CLX4: what an answer means", () => {
  it.each([201, 202, 200])("%s is sent", async (status) => {
    answer = reply(status);
    await expect(sender().send(email)).resolves.toBeUndefined();
  });

  it.each([
    [402, undefined, "quota"],
    [400, "not_enough_credits", "quota"],
    [400, "Insufficient credits", "quota"],
    [400, "insufficient CREDITS", "quota"],
    [401, "unauthorized", "refused"],
    [403, undefined, "refused"],
    [400, "account_under_validation", "refused"],
    [400, "permission_denied", "refused"],
    [400, "unauthorized", "refused"],
    [400, "Authentication failed", "refused"],
    [429, undefined, "busy"],
    [503, "service_unavailable", "busy"],
  ])("%s %s: the provider takes nothing (%s)", async (status, code, reason) => {
    answer = reply(status, { code, message: "x" });
    const error = await failure(sender().send(email));
    expect(error).toBeInstanceOf(ProviderRefusal);
    expect(error).toBeInstanceOf(MailHeldError);
    expect(error).toMatchObject({ reason, name: "ProviderRefusal" });
  });

  it.each([
    [400, "invalid_parameter"],
    [404, undefined],
    [422, "anything"],
  ])("%s %s: this message is refused", async (status, code) => {
    answer = reply(status, { code });
    const error = await failure(sender().send(email));
    expect(error).toBeInstanceOf(NotSentError);
    expect(error).not.toBeInstanceOf(MailHeldError);
  });

  it.each([500, 502, 503, 504])("%s: it may have left", async (status) => {
    answer = reply(status, "<html>gateway</html>");
    const error = await failure(sender().send(email));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NotSentError);
  });

  it("a timeout and a reset may have left", async () => {
    answer = () => undefined;
    expect(await failure(sender(local, 100).send(email))).not.toBeInstanceOf(NotSentError);
    answer = (res) => res.socket!.destroy();
    expect(await failure(sender().send(email))).not.toBeInstanceOf(NotSentError);
    server.closeAllConnections();
  });

  it("an address that answers nothing: the request never left (busy)", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise((resolve) => closed.close(resolve));
    const error = await failure(
      sender((_url, init) => fetch(`http://127.0.0.1:${port}/`, init)).send(email),
    );
    expect(error).toMatchObject({ reason: "busy" });
  });

  it.each(["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"])(
    "%s: busy",
    async (code) => {
      const down: typeof fetch = () =>
        Promise.reject(new TypeError("fetch failed", { cause: { code } }));
      expect(await failure(sender(down).send(email))).toMatchObject({ reason: "busy" });
    },
  );
});

describe("R904 CLX4: never twice (idempotency)", () => {
  const DUPLICATE = { code: "duplicate_request", message: "Request already processed" };

  it.each([DUPLICATE, { code: "Request already processed" }])(
    "after an unknown outcome the same key goes again, and a duplicate answer ($code) is a success",
    async (duplicate) => {
      const s = sender();
      answer = reply(500);
      await failure(s.send(email));
      clock += 14 * 60_000;
      answer = reply(400, duplicate);
      await expect(s.send(email)).resolves.toBeUndefined();
      expect(keys()[1]).toBe(keys()[0]);
      answer = reply(201);
      await s.send(email);
      expect(keys()[2]).not.toBe(keys()[0]);
    },
  );

  it("another message has its own key, and the key is forgotten after 15 minutes", async () => {
    const s = sender();
    answer = reply(500);
    await failure(s.send(email));
    await failure(s.send({ ...email, ref: "row-2" }));
    expect(keys()[1]).not.toBe(keys()[0]);
    clock += 15 * 60_000;
    await failure(s.send(email));
    expect(keys()[2]).not.toBe(keys()[0]);
  });

  it("a try that never connected keeps the key of the one before, which may have left", async () => {
    let down = false;
    const flaky: typeof fetch = (url, init) =>
      down
        ? Promise.reject(
            Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }),
          )
        : local(url, init);
    const s = sender(flaky);
    answer = reply(500);
    await expect(s.send(email)).rejects.toThrow("unknown");
    down = true;
    await expect(s.send(email)).rejects.toBeInstanceOf(ProviderRefusal);
    down = false;
    answer = reply(400, { code: "duplicate_request", message: "x" });
    await s.send(email);
    expect(keys()[1]).toBe(keys()[0]);
  });

  it.each([400, 401, 402])("a definite refusal (%s) forgets the key", async (status) => {
    const s = sender();
    answer = reply(500);
    await failure(s.send(email));
    answer = reply(status);
    await failure(s.send(email));
    answer = reply(400, DUPLICATE);
    const error = await failure(s.send(email));
    expect(keys()[1]).toBe(keys()[0]);
    expect(keys()[2]).not.toBe(keys()[0]);
    // a duplicate with a fresh key proves nothing
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NotSentError);
  });
});

describe("R904 CLX4: the log", () => {
  it("one line with the status and a plain code; never the message, the address, the text or the key", async () => {
    answer = reply(400, { code: "invalid_parameter", message: `client@example.tn ${KEY}` });
    await failure(sender().send(email));
    expect(log).toEqual([
      '{"event":"email_provider_error","status":400,"code":"invalid_parameter"}',
    ]);
    log.length = 0;
    answer = reply(400, { code: "client@example.tn" });
    await failure(sender().send(email));
    expect(log).toEqual(['{"event":"email_provider_error","status":400}']);
    answer = reply(500, "not json");
    const error = await failure(sender().send(email));
    expect(`${log.join()} ${error!.message} ${error!.stack}`).not.toMatch(
      /client@|123456|secret-token|xkeysib/,
    );
  });
});
