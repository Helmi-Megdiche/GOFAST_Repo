import { createHmac } from "node:crypto";
import dgram from "node:dgram";
import http from "node:http";
import type https from "node:https";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpsWebhookSender, resolveName, type WebhookSenderDeps } from "./sender.ts";
import { newWebhookSecret, secretText, webhookHeaders } from "./signature.ts";

describe("PRO-07 EX13 the Standard Webhooks signature", () => {
  // Computed apart: printf 'msg_1.1700000000.{"a":1}' | openssl dgst -sha256 -mac HMAC -macopt hexkey:0001..1f -binary | base64
  const VECTOR = "AMaOha7DUT/0J0JMycRuYOBSvbx3WtwLd2khXXbaVj4=";

  it("PRO-07: the fixed vector, the three headers", () => {
    const secret = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
    const at = new Date(1_700_000_000_999);
    expect(webhookHeaders(secret, "msg_1", at, '{"a":1}')).toEqual({
      "content-type": "application/json",
      "user-agent": "GOFAST-Webhooks/1",
      "webhook-id": "msg_1",
      "webhook-timestamp": "1700000000",
      "webhook-signature": `v1,${VECTOR}`,
    });
  });

  it("PRO-07: the secret is whsec_ and 32 random bytes, and signs with the bytes, not the text", () => {
    const a = newWebhookSecret();
    expect(a).toHaveLength(32);
    expect(newWebhookSecret().equals(a)).toBe(false);
    const text = secretText(a);
    expect(text).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    const expected = createHmac("sha256", Buffer.from(text.slice(6), "base64"))
      .update("i.5.b")
      .digest("base64");
    expect(webhookHeaders(a, "i", new Date(5_000), "b")["webhook-signature"]).toBe(
      `v1,${expected}`,
    );
  });
});

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };
let server: http.Server;
let port: number;
let connections = 0;
let seen: Seen[] = [];
let answer: (res: http.ServerResponse) => void;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method!, path: req.url!, headers: req.headers, body });
      answer(res);
    });
  });
  server.on("connection", () => connections++);
  // every local address, so that ::1 would reach it too
  await new Promise<void>((done) => server.listen(0, done));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});
beforeEach(() => {
  connections = 0;
  seen = [];
  answer = (res) => res.writeHead(204).end();
});

/** The request the sender made, sent in clear to the local server: the name is still resolved by the sender's own lookup. */
const local: NonNullable<WebhookSenderDeps["request"]> = (options, onResponse) =>
  http.request({ ...options, protocol: "http:", port }, onResponse);
const to = (...addresses: string[]) => {
  return async () =>
    addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
};
const sender = (deps: WebhookSenderDeps = {}) =>
  new HttpsWebhookSender({
    request: local,
    resolve: to("127.0.0.1"),
    isPublic: () => true,
    ...deps,
  });
const URL_ = "https://boutique.example/gofast?k=1";
const send = (s: HttpsWebhookSender, url = URL_) =>
  s.send(url, { "content-type": "application/json", "webhook-id": "w1" }, '{"é":1}');

describe("PRO-07 EX13 the webhook sender", () => {
  it("PRO-07: POSTs the body and the headers to the resolved address, and passes the status through", async () => {
    expect(await send(sender())).toEqual({ ok: true, status: 204 });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", path: "/gofast?k=1", body: '{"é":1}' });
    expect(seen[0]!.headers).toMatchObject({
      "webhook-id": "w1",
      "content-length": "8",
      host: expect.stringMatching(/^boutique\.example/),
    });
    for (const status of [200, 299, 400, 410, 500]) {
      answer = (res) => res.writeHead(status).end();
      expect(await send(sender())).toEqual({ ok: status < 300, status });
    }
  });

  it.each([["127.0.0.1"], ["::1"], ["10.1.2.3"], ["169.254.169.254"], ["::ffff:127.0.0.1"]])(
    "EX13: a name that leads to %s is never connected to",
    async (address) => {
      const s = new HttpsWebhookSender({ request: local, resolve: to(address) });
      expect(await send(s)).toEqual({ ok: false, status: null });
      expect(connections).toBe(0);
    },
  );

  it("EX13: one private address among public ones refuses the name; so does no address, or a DNS failure", async () => {
    for (const resolve of [
      to("93.184.216.34", "127.0.0.1"),
      to("127.0.0.1", "93.184.216.34"),
      to(),
      () => Promise.reject(new Error("ENOTFOUND")),
    ]) {
      const s = new HttpsWebhookSender({ request: local, resolve });
      expect(await send(s)).toEqual({ ok: false, status: null });
    }
    expect(connections).toBe(0);
  });

  it("EX13: the socket takes the checked addresses, with `all` and without", async () => {
    const asked: string[] = [];
    const resolve = async (host: string) => {
      asked.push(host);
      return [{ address: "127.0.0.1", family: 4 }];
    };
    for (const autoSelectFamily of [true, false]) {
      const s = sender({
        resolve,
        request: (options, onResponse) =>
          local({ ...options, autoSelectFamily } as typeof options, onResponse),
      });
      expect(await send(s)).toEqual({ ok: true, status: 204 });
    }
    expect(asked).toEqual(["boutique.example", "boutique.example"]);
  });

  it.each([
    "http://boutique.example/x",
    "https://127.0.0.1/x",
    "https://localhost/x",
    "https://boutique.example:8443/x",
    "not a url",
  ])("EX13: %s is refused at send time too", async (url) => {
    expect(await send(sender(), url)).toEqual({ ok: false, status: null });
    expect(connections).toBe(0);
  });

  it("EX13: a redirect is not followed", async () => {
    answer = (res) => res.writeHead(302, { location: "https://boutique.example/elsewhere" }).end();
    expect(await send(sender())).toEqual({ ok: false, status: 302 });
    expect(seen).toHaveLength(1);
  });

  it("PRO-07: an answer that does not come is cut at the timeout", async () => {
    answer = () => undefined;
    const started = Date.now();
    expect(await send(sender({ timeoutMs: 200 }))).toEqual({ ok: false, status: null });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("PRO-07: the timeout covers a DNS lookup that hangs", async () => {
    const s = sender({ resolve: () => new Promise(() => undefined), timeoutMs: 200 });
    expect(await send(s)).toEqual({ ok: false, status: null });
    expect(connections).toBe(0);
  });

  it("PRO-07: a dead name server holds up nobody else: names do not share the threads of the process", async () => {
    // answers A 127.0.0.1 for `ok.example`, no AAAA; the same for `v4.example` but silent on AAAA; and nothing at all for any other name
    const dns = dgram.createSocket("udp4");
    let asked = 0;
    let askedV6 = 0;
    dns.on("message", (query, from) => {
      asked++;
      const silent = query.includes("\x02v4\x07example");
      if (!silent && !query.includes("\x02ok\x07example")) return;
      const question = query.subarray(12, query.indexOf(0, 12) + 5);
      const isA = question.readUInt16BE(question.length - 4) === 1;
      if (silent && !isA) {
        askedV6++;
        return;
      }
      const head = Buffer.from(query.subarray(0, 12));
      head.writeUInt16BE(0x8180, 2);
      head.writeUInt16BE(isA ? 1 : 0, 6);
      head.writeUInt32BE(0, 8);
      const record = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 1, 0, 4, 127, 0, 0, 1]);
      dns.send(Buffer.concat([head, question, ...(isA ? [record] : [])]), from.port, from.address);
    });
    await new Promise<void>((done) => dns.bind(0, "127.0.0.1", done));
    const servers = [`127.0.0.1:${dns.address().port}`];
    try {
      const through = sender({ resolve: (h, signal) => resolveName(h, signal, servers) });
      // held until the test lets them go: the good name does not race with a short timeout of theirs
      const giveUp = new AbortController();
      let ended = 0;
      const dead = Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          send(
            sender({ resolve: (h) => resolveName(h, giveUp.signal, servers) }),
            `https://dead${i}.example/x`,
          ).finally(() => ended++),
        ),
      );
      await vi.waitFor(() => expect(asked).toBeGreaterThan(0));
      expect(await send(through, "https://ok.example/x")).toEqual({ ok: true, status: 204 });
      expect(ended).toBe(0);
      giveUp.abort();
      expect(new Set((await dead).map((r) => r.status))).toEqual(new Set([null]));
      const timed = sender({
        resolve: (h, signal) => resolveName(h, signal, servers),
        timeoutMs: 200,
      });
      expect(await send(timed, "https://dead.example/x")).toEqual({ ok: false, status: null });

      // a name server that never answers for IPv6 costs half a second, not the whole send: read from the delay asked, not from a
      // stopwatch, and the question is given up before the resolver asks it a second time
      const timers = vi.spyOn(globalThis, "setTimeout");
      expect(await resolveName("v4.example", new AbortController().signal, servers)).toEqual([
        { address: "127.0.0.1", family: 4 },
      ]);
      expect(timers.mock.calls.map(([, ms]) => ms)).toEqual([500]);
      timers.mockRestore();
      expect(askedV6).toBe(1);

      const over = new AbortController();
      const cut = resolveName("dead.example", over.signal, servers);
      over.abort();
      await expect(cut).rejects.toMatchObject({ code: "ECANCELLED" });
      const before = asked;
      await expect(resolveName("dead.example", over.signal, servers)).rejects.toThrow();
      expect(asked).toBe(before);
    } finally {
      dns.close();
    }
  });

  it("EX13: an endless body is not read: the status is enough and the connection is closed", async () => {
    let closed!: () => void;
    const gone = new Promise<void>((done) => (closed = done));
    answer = (res) => {
      res.writeHead(200);
      const timer = setInterval(() => res.write("x".repeat(65_536)), 1);
      res.on("close", () => {
        clearInterval(timer);
        closed();
      });
    };
    expect(await send(sender({ timeoutMs: 2_000 }))).toEqual({ ok: true, status: 200 });
    await gone;
  });

  it("PRO-07: by default it is HTTPS with no pooled connection and TLS verification left on", async () => {
    let options: https.RequestOptions | undefined;
    const s = new HttpsWebhookSender({
      resolve: to("127.0.0.1"),
      request: (o, onResponse) => {
        options = o;
        return local(o, onResponse);
      },
      isPublic: () => true,
    });
    await send(s);
    expect(options).toMatchObject({
      protocol: "https:",
      agent: false,
      method: "POST",
      // 250 ms by default: too short for a far shop with an IPv6 address too
      autoSelectFamilyAttemptTimeout: 2_000,
    });
    expect(options).not.toHaveProperty("rejectUnauthorized");
  });
});
